const express = require('express');
const router = express.Router();
const { optionalProtect } = require('../middleware/authMiddleware');
const {
  detectLanguage,
  detectIntent,
  searchCatalogAndContext,
  buildSystemInstruction,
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
 * Call Google Gemini REST API with multi-turn contents and optional inline image.
 */
async function callGemini({ contents, systemInstruction, maxOutputTokens = 1200, temperature = 0.3 }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const models = ['gemini-2.5-flash', 'gemini-1.5-flash'];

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

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 16000);

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return text.trim();
      } else {
        const errorText = await res.text();
        console.warn(`Gemini API (${model}) returned status ${res.status}:`, errorText);
      }
    } catch (err) {
      console.warn(`Gemini call error on ${model}:`, err.message);
    }
  }

  return null;
}

/**
 * Extract brand/salt keywords from an uploaded medicine photo before DB lookup.
 */
async function extractMedicineTermsFromImage(imageBase64, imageMimeType) {
  const visionReply = await callGemini({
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
  });

  return visionReply ? visionReply.replace(/[\r\n]+/g, ' ').trim() : '';
}

// @desc    Chat with Niyansh AI Pharmaceutical Wholesale Assistant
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
      return res.status(400).json({ success: false, message: 'Message or medicine image is required' });
    }

    const userQuery = rawMessage || 'Identify this medicine photograph and check Niyansh Pharma catalog availability.';
    const isAuthorised = isUserAuthorisedForWholesale(req.user);
    const detectedLang = detectLanguage(userQuery, language);
    const intent = detectIntent(userQuery);
    const hasApiKey = Boolean(process.env.GEMINI_API_KEY);

    // 1. If an image was uploaded and Gemini is configured, extract visible label terms for live DB lookup
    let effectiveSearchQuery = userQuery;
    if (hasImage && hasApiKey) {
      const extractedTerms = await extractMedicineTermsFromImage(cleanImageBase64, cleanMime);
      if (extractedTerms) {
        effectiveSearchQuery = `${rawMessage} ${extractedTerms}`.trim();
      }
    }

    // 2. Query live MongoDB Products, Companies, and Trade Scheme Bulletins
    const catalogData = await searchCatalogAndContext({
      query: effectiveSearchQuery,
      history,
      isAuthorised,
    });

    // 3. Build multi-turn Gemini contents + grounded system instruction
    let aiReply = null;
    if (hasApiKey) {
      const systemInstruction = buildSystemInstruction({
        isAuthorised,
        user: req.user,
        catalogData,
        hasImage,
      });

      const contents = [];
      if (Array.isArray(history)) {
        for (const turn of history.slice(-8)) {
          if (!turn || !turn.text || typeof turn.text !== 'string') continue;
          const role = turn.role === 'model' ? 'model' : 'user';
          contents.push({
            role,
            parts: [{ text: turn.text.slice(0, 2000) }],
          });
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

      // Gemini requires alternating or valid user turn at the end
      if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
        contents.pop();
      }
      contents.push({ role: 'user', parts: currentParts });

      aiReply = await callGemini({
        contents,
        systemInstruction,
        maxOutputTokens: 1200,
        temperature: 0.3,
      });
    }

    // 4. Smart Catalog Fallback if Gemini is unconfigured or unavailable
    const fallbackResult = generateSmartFallbackReply({
      query: userQuery,
      intent,
      lang: detectedLang,
      isAuthorised,
      catalogData,
      fuzzyNotes: catalogData.searchNotes,
      hasImage,
    });

    if (!aiReply) {
      aiReply = fallbackResult.reply;
    }

    return res.json({
      success: true,
      reply: aiReply,
      suggestedProducts: catalogData.products.slice(0, 6),
      followUpSuggestions: fallbackResult.followUpSuggestions,
      isAuthorised,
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
    provider: geminiEnabled ? 'Google Gemini AI + Live MongoDB Catalog' : 'Niyansh Live Catalog Engine',
    service: 'Niyansh Pharma AI Engine',
    supportedLanguages: ['en', 'gu', 'hi'],
  });
});

module.exports = router;
