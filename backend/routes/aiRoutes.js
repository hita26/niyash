const express = require('express');
const router = express.Router();
const { optionalProtect } = require('../middleware/authMiddleware');
const {
  detectLanguage,
  isPharmaDomainQuery,
  detectIntent,
  searchCatalogAndContext,
  buildSystemInstruction,
  trySafeMathExpression,
  lookupPublicKnowledge,
  generateSmartFallbackReply,
} = require('../utils/aiCatalogEngine');

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_IMAGE_BASE64_LEN = 6 * 1024 * 1024; // ~4.5MB binary

function isUserAuthorisedForWholesale(user) {
  if (!user || user.isActive === false) return false;
  if (user.role === 'admin' || user.role === 'superadmin') return true;
  return Boolean(user.isApproved === true || user.status === 'approved');
}

/**
 * Format verified Gemini grounding source citations if Google Search tool returned metadata.
 */
function formatGroundingSources(candidate) {
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks) || chunks.length === 0) return '';

  const links = [];
  const seen = new Set();
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    const title = chunk?.web?.title || uri;
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      links.push(`• ${title}: ${uri}`);
      if (links.length >= 4) break;
    }
  }

  return links.length > 0 ? `\n\n**Sources:**\n${links.join('\n')}` : '';
}

/**
 * Call Google Gemini REST API with multi-turn contents, optional inline image, and optional Google Search grounding.
 */
async function callGemini({
  contents,
  systemInstruction,
  maxOutputTokens = 2048,
  temperature = 0.5,
  enableWebSearch = false,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { text: null, usedWebSearch: false };

  const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];
  const searchAttempts = enableWebSearch ? [true, false] : [false];

  for (const useSearch of searchAttempts) {
    for (const model of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const payload = {
          contents,
          generationConfig: {
            temperature,
            maxOutputTokens,
          },
        };

        if (systemInstruction) {
          payload.systemInstruction = {
            parts: [{ text: systemInstruction }],
          };
        }

        if (useSearch) {
          payload.tools = [{ google_search: {} }];
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 18000);

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (res.ok) {
          const data = await res.json();
          const candidate = data?.candidates?.[0];
          const text = candidate?.content?.parts?.map((p) => p?.text || '').join('').trim();
          if (text) {
            const sources = useSearch ? formatGroundingSources(candidate) : '';
            return { text: `${text}${sources}`.trim(), usedWebSearch: useSearch };
          }
        } else {
          const errorText = await res.text();
          console.warn(`Gemini API (${model}, search=${useSearch}) returned status ${res.status}:`, errorText);
        }
      } catch (err) {
        console.warn(`Gemini call error on ${model} (search=${useSearch}):`, err.message);
      }
    }
  }

  return { text: null, usedWebSearch: false };
}

/**
 * Extract brand/salt keywords from an uploaded medicine photo before DB lookup.
 */
async function extractMedicineTermsFromImage(imageBase64, imageMimeType) {
  const { text } = await callGemini({
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: 'Read this medicine package/strip/bottle image and return ONLY a short space-separated list of the brand name, generic salt names, strength (e.g. 650mg), and manufacturer visible on the label. Do not add explanation.',
          },
          {
            inlineData: {
              mimeType: imageMimeType,
              data: imageBase64,
            },
          },
        ],
      },
    ],
    maxOutputTokens: 100,
    temperature: 0.1,
    enableWebSearch: false,
  });

  return text ? text.replace(/[\r\n]+/g, ' ').trim() : '';
}

// @desc    Chat with Niyansh AI (General-purpose ChatGPT-level + Pharmaceutical Specialist)
// @route   POST /api/ai/chat
// @access  Public (Wholesale PTR, stock quantities & batch details unlocked for approved users)
router.post('/chat', optionalProtect, async (req, res) => {
  try {
    const {
      message = '',
      history = [],
      language = 'en',
      imageBase64 = '',
      imageMimeType = '',
    } = req.body || {};

    const cleanImageBase64 =
      typeof imageBase64 === 'string'
        ? imageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, '').trim()
        : '';
    const cleanMime = (imageMimeType || 'image/jpeg').toLowerCase() === 'image/jpg'
      ? 'image/jpeg'
      : (imageMimeType || '').toLowerCase();

    const hasImage = Boolean(cleanImageBase64);
    if (hasImage) {
      if (!ALLOWED_IMAGE_MIMES.has(cleanMime)) {
        return res.status(400).json({
          success: false,
          message: 'Unsupported image format. Please upload JPG, PNG, or WEBP.',
        });
      }
      if (cleanImageBase64.length > MAX_IMAGE_BASE64_LEN) {
        return res.status(400).json({
          success: false,
          message: 'Image size is too large. Please upload a photo under 4 MB.',
        });
      }
    }

    const rawMessage = typeof message === 'string' ? message.trim() : '';
    if (!rawMessage && !hasImage) {
      return res.status(400).json({ success: false, message: 'Message or image is required' });
    }

    const userQuery = rawMessage || 'Identify this photograph and provide relevant information.';
    const isAuthorised = isUserAuthorisedForWholesale(req.user);
    const detectedLang = detectLanguage(userQuery, language);
    const intent = detectIntent(userQuery);
    const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
    const isPharma = hasImage || isPharmaDomainQuery(userQuery, history);

    // 1. Only run live MongoDB catalog lookup when query is pharma/inventory-related (or greeting stats)
    let catalogData = {
      products: [],
      companies: [],
      bulletins: [],
      catalogStats: { totalProducts: 0, inStockProducts: 0, schemeProducts: 0, totalCompanies: 0, forms: [], categories: [] },
      searchNotes: [],
      usedHistoryContext: false,
      keywords: [],
    };

    if (isPharma || intent.isGreeting) {
      let effectiveSearchQuery = userQuery;
      if (hasImage && hasApiKey) {
        const extractedTerms = await extractMedicineTermsFromImage(cleanImageBase64, cleanMime);
        if (extractedTerms) {
          effectiveSearchQuery = `${rawMessage} ${extractedTerms}`.trim();
        }
      }

      catalogData = await searchCatalogAndContext({
        query: effectiveSearchQuery,
        history,
        isAuthorised,
      });
    }

    // 2. Call Gemini with 16-turn conversation memory and adaptive general/pharma mode
    let aiReply = null;
    let usedWebSearch = false;

    if (hasApiKey) {
      const systemInstruction = buildSystemInstruction({
        isAuthorised,
        user: req.user,
        catalogData,
        hasImage,
        isPharma,
        webSearchEnabled: !isPharma,
      });

      const contents = [];
      if (Array.isArray(history)) {
        for (const turn of history.slice(-16)) {
          if (!turn || !turn.text || typeof turn.text !== 'string' || !turn.text.trim()) continue;
          const role = turn.role === 'model' ? 'model' : 'user';
          // Gemini requires the conversation to begin with a 'user' turn
          if (contents.length === 0 && role === 'model') continue;
          const last = contents[contents.length - 1];
          if (last && last.role === role) {
            last.parts[0].text = `${last.parts[0].text}\n${turn.text.slice(0, 2000)}`.trim();
          } else {
            contents.push({
              role,
              parts: [{ text: turn.text.slice(0, 4000) }],
            });
          }
        }
      }

      const currentParts = [{ text: userQuery }];
      if (hasImage) {
        currentParts.push({
          inlineData: {
            mimeType: cleanMime,
            data: cleanImageBase64,
          },
        });
      }

      if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
        const prevText = contents[contents.length - 1].parts[0]?.text || '';
        contents[contents.length - 1].parts = [{ text: `${prevText}\n${userQuery}`.trim() }, ...currentParts.slice(1)];
      } else {
        contents.push({ role: 'user', parts: currentParts });
      }

      const geminiResult = await callGemini({
        contents,
        systemInstruction,
        maxOutputTokens: 2048,
        temperature: isPharma ? 0.3 : 0.55,
        enableWebSearch: !isPharma && !hasImage,
      });

      aiReply = geminiResult.text;
      usedWebSearch = geminiResult.usedWebSearch;
    }

    // 3. Fallback when Gemini is unconfigured or unreachable
    const fallbackResult = generateSmartFallbackReply({
      query: userQuery,
      intent,
      lang: detectedLang,
      isAuthorised,
      catalogData,
      fuzzyNotes: catalogData.searchNotes,
      hasImage,
      isPharma,
    });

    if (!aiReply) {
      if (
        !isPharma &&
        !hasImage &&
        !intent.isGreeting &&
        !intent.isSmallTalk &&
        !intent.isMedicalAdvice &&
        !trySafeMathExpression(userQuery)
      ) {
        const wiki = await lookupPublicKnowledge(userQuery, detectedLang);
        if (wiki && wiki.extract) {
          aiReply = `**${wiki.title}**\n\n${wiki.extract}\n\n**Source:** ${wiki.url}`;
          usedWebSearch = true;
        }
      }
      if (!aiReply) {
        aiReply = fallbackResult.reply;
      }
    }

    return res.json({
      success: true,
      reply: aiReply,
      suggestedProducts: isPharma ? catalogData.products.slice(0, 6) : [],
      followUpSuggestions: isPharma ? fallbackResult.followUpSuggestions : [],
      isAuthorised,
      isPharma,
      usedWebSearch,
      detectedLanguage: detectedLang,
      hasApiKey,
    });
  } catch (error) {
    console.error('AI chat endpoint error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to process AI chat request',
      reply: 'Sorry, I encountered a temporary error while processing your request. Please try again in a moment.',
      suggestedProducts: [],
      followUpSuggestions: [],
    });
  }
});

// @desc    Check AI service status
// @route   GET /api/ai/status
// @access  Public
router.get('/status', (req, res) => {
  const geminiEnabled = Boolean(process.env.GEMINI_API_KEY);
  res.json({
    active: true,
    geminiEnabled,
    visionSupported: geminiEnabled,
    webSearchGrounding: geminiEnabled,
    mode: geminiEnabled ? 'general-and-pharma' : 'catalog-specialist-fallback',
    provider: geminiEnabled ? 'Google Gemini AI + Live MongoDB Catalog' : 'Niyansh Live Catalog Engine',
    service: 'Niyansh Pharma AI Engine',
    supportedLanguages: ['en', 'gu', 'hi'],
  });
});

module.exports = router;
