const express = require('express');
const router = express.Router();
const { optionalProtect } = require('../middleware/authMiddleware');
const ChatSession = require('../models/ChatSession');
const {
  detectLanguage,
  isPharmaDomainQuery,
  detectIntent,
  searchCatalogAndContext,
  buildSystemInstruction,
  trySafeMathExpression,
  lookupPublicKnowledge,
  generateSmartFallbackReply,
  getLiveSettings,
} = require('../utils/aiCatalogEngine');
const { detectPromptInjection } = require('../utils/pharmaKnowledgeBase');

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_IMAGE_BASE64_LEN = 6 * 1024 * 1024; // ~4.5MB binary
const MAX_MESSAGE_LEN = 4000;

// In-memory sliding-window rate limiter (per IP) to protect AI & DB endpoints
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 40;
const rateLimitStore = new Map();

function checkRateLimit(req) {
  const ip =
    (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
    req.ip ||
    req.socket?.remoteAddress ||
    'unknown';
  const now = Date.now();
  const timestamps = (rateLimitStore.get(ip) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimitStore.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  rateLimitStore.set(ip, timestamps);
  // Periodic pruning so Map never grows unbounded
  if (rateLimitStore.size > 2000) {
    for (const [key, list] of rateLimitStore.entries()) {
      if (list.every((ts) => now - ts >= RATE_LIMIT_WINDOW_MS)) {
        rateLimitStore.delete(key);
      }
    }
  }
  return true;
}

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

/**
 * Persist conversation turn to MongoDB ChatSession asynchronously (non-blocking).
 */
async function persistChatSession({ sessionId, userId, userQuery, aiReply, detectedLang }) {
  if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 100) return;
  try {
    const cleanSid = sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    if (!cleanSid) return;

    const existing = await ChatSession.findOne({ sessionId: cleanSid });
    const newTurns = [
      { role: 'user', text: userQuery.slice(0, 4000), detectedLanguage: detectedLang, timestamp: new Date() },
      { role: 'model', text: aiReply.slice(0, 8000), detectedLanguage: 'en', timestamp: new Date() },
    ];

    if (!existing) {
      await ChatSession.create({
        sessionId: cleanSid,
        userId: userId || null,
        title: userQuery.slice(0, 80),
        messages: newTurns,
        lastActiveAt: new Date(),
      });
    } else {
      existing.messages = [...existing.messages, ...newTurns].slice(-40);
      if (userId && !existing.userId) existing.userId = userId;
      existing.lastActiveAt = new Date();
      await existing.save();
    }
  } catch (err) {
    console.warn('ChatSession persistence notice:', err.message);
  }
}

// @desc    Chat with Niyanshu (Multilingual AI + Niyansh Pharma Specialist)
// @route   POST /api/ai/chat
// @access  Public (Wholesale PTR, stock quantities & batch details unlocked for approved users)
router.post('/chat', optionalProtect, async (req, res) => {
  try {
    if (!checkRateLimit(req)) {
      return res.status(429).json({
        success: false,
        message: 'Too many requests. Please wait a moment before sending another message.',
        reply: 'You are sending messages too quickly. Please wait a few seconds and try again.',
        suggestedProducts: [],
        followUpSuggestions: [],
      });
    }

    const {
      message = '',
      history = [],
      language = 'en',
      imageBase64 = '',
      imageMimeType = '',
      sessionId = '',
    } = req.body || {};

    const cleanImageBase64 =
      typeof imageBase64 === 'string'
        ? imageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, '').trim()
        : '';
    const cleanMime =
      (imageMimeType || 'image/jpeg').toLowerCase() === 'image/jpg'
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
    if (rawMessage.length > MAX_MESSAGE_LEN) {
      return res.status(400).json({
        success: false,
        message: `Message is too long. Please keep messages under ${MAX_MESSAGE_LEN} characters.`,
      });
    }

    const userQuery = rawMessage || 'Identify this photograph and provide relevant information.';
    const isAuthorised = isUserAuthorisedForWholesale(req.user);
    const detectedLang = detectLanguage(userQuery, language);
    const intent = detectIntent(userQuery);
    const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
    const isPromptInjection = detectPromptInjection(userQuery);
    const isPharma = hasImage || isPharmaDomainQuery(userQuery, history);

    // 1. Live catalog + verified knowledge base retrieval
    let catalogData = {
      products: [],
      companies: [],
      bulletins: [],
      catalogStats: { totalProducts: 0, inStockProducts: 0, schemeProducts: 0, totalCompanies: 0, forms: [], categories: [] },
      searchNotes: [],
      usedHistoryContext: false,
      keywords: [],
      matchedIllnesses: [],
      knowledgeDocs: [],
      liveContact: null,
      responseLanguage: 'en',
    };

    if (!isPromptInjection && (isPharma || intent.isGreeting || intent.isSimpleExplainQuery || intent.isFollowUpMore)) {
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
    } else {
      const liveSettings = await getLiveSettings();
      catalogData.liveContact = liveSettings.contact;
      catalogData.responseLanguage = liveSettings.responseLanguage;
    }

    // 2. Call Gemini with 16-turn conversation memory when configured and safe
    let aiReply = null;
    let usedWebSearch = false;

    if (hasApiKey && !isPromptInjection && !intent.isUnverifiedCredentialQuery) {
      const systemInstruction = buildSystemInstruction({
        isAuthorised,
        user: req.user,
        catalogData,
        hasImage,
        isPharma,
        webSearchEnabled: !isPharma,
        responseLanguage: catalogData.responseLanguage || 'en',
      });

      const contents = [];
      if (Array.isArray(history)) {
        for (const turn of history.slice(-16)) {
          if (!turn || !turn.text || typeof turn.text !== 'string' || !turn.text.trim()) continue;
          const role = turn.role === 'model' ? 'model' : 'user';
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
        temperature: isPharma ? 0.25 : 0.5,
        enableWebSearch: !isPharma && !hasImage,
      });

      aiReply = geminiResult.text;
      usedWebSearch = geminiResult.usedWebSearch;
    }

    // 3. Smart RAG Fallback when Gemini is unconfigured or unreachable
    const fallbackResult = await generateSmartFallbackReply({
      query: userQuery,
      intent,
      isAuthorised,
      catalogData,
      fuzzyNotes: catalogData.searchNotes,
      hasImage,
      history,
    });

    if (!aiReply) {
      if (
        !isPromptInjection &&
        !isPharma &&
        !hasImage &&
        !intent.isGreeting &&
        !intent.isSmallTalk &&
        !intent.isPrescribingAdvice &&
        !intent.isUnverifiedCredentialQuery &&
        !trySafeMathExpression(userQuery)
      ) {
        const wiki = await lookupPublicKnowledge(userQuery);
        if (wiki && wiki.extract) {
          aiReply = `### ${wiki.title}\n${wiki.extract}\n\n**Source:** ${wiki.url}`;
          usedWebSearch = true;
        }
      }
      if (!aiReply) {
        aiReply = fallbackResult.reply;
      }
    }

    // Persist conversation session asynchronously
    persistChatSession({
      sessionId,
      userId: req.user?._id || null,
      userQuery,
      aiReply,
      detectedLang,
    });

    return res.json({
      success: true,
      assistantName: 'Niyanshu',
      reply: aiReply,
      suggestedProducts: isPharma && !isPromptInjection ? catalogData.products.slice(0, 6) : [],
      followUpSuggestions: fallbackResult.followUpSuggestions || [],
      isAuthorised,
      isPharma,
      usedWebSearch,
      detectedLanguage: detectedLang,
      responseLanguage: catalogData.responseLanguage || 'en',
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

// @desc    Retrieve saved conversation history for a session
// @route   GET /api/ai/history/:sessionId
// @access  Public (scoped by opaque client sessionId)
router.get('/history/:sessionId', async (req, res) => {
  try {
    const cleanSid = String(req.params.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    if (!cleanSid) return res.json({ success: true, messages: [] });
    const session = await ChatSession.findOne({ sessionId: cleanSid }).lean();
    return res.json({
      success: true,
      messages: session?.messages || [],
      title: session?.title || 'Conversation',
    });
  } catch (err) {
    return res.json({ success: true, messages: [] });
  }
});

// @desc    Clear saved conversation history for a session
// @route   DELETE /api/ai/history/:sessionId
// @access  Public
router.delete('/history/:sessionId', async (req, res) => {
  try {
    const cleanSid = String(req.params.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    if (cleanSid) {
      await ChatSession.deleteOne({ sessionId: cleanSid });
    }
    return res.json({ success: true });
  } catch (err) {
    return res.json({ success: false });
  }
});

// @desc    Check AI service status
// @route   GET /api/ai/status
// @access  Public
router.get('/status', async (req, res) => {
  const geminiEnabled = Boolean(process.env.GEMINI_API_KEY);
  const liveSettings = await getLiveSettings();
  res.json({
    active: true,
    assistantName: 'Niyanshu',
    geminiEnabled,
    visionSupported: geminiEnabled,
    webSearchGrounding: geminiEnabled,
    mode: geminiEnabled ? 'niyanshu-gemini-rag' : 'niyanshu-smart-rag',
    provider: geminiEnabled ? 'Niyanshu (Gemini AI + Live MongoDB RAG)' : 'Niyanshu (Live Catalog & Multilingual RAG Engine)',
    service: 'Niyanshu — Niyansh Pharma AI Assistant',
    responseLanguage: liveSettings.responseLanguage || 'en',
    supportedInputLanguages: ['en', 'gu', 'hi', 'mr', 'bn', 'ta', 'te', 'pa', 'ar', 'fr', 'es'],
  });
});

module.exports = router;
