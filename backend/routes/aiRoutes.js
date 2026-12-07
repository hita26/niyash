const express = require('express');
const router = express.Router();
const { optionalProtect, protect, adminOnly } = require('../middleware/authMiddleware');
const ChatSession = require('../models/ChatSession');
const SiteSetting = require('../models/SiteSetting');
const AiQueryLog = require('../models/AiQueryLog');
const Product = require('../models/Product');
const {
  detectLanguage,
  isPharmaDomainQuery,
  detectIntent,
  searchCatalogAndContext,
  sanitizeProductForAI,
  buildSystemInstruction,
  trySafeMathExpression,
  lookupPublicKnowledge,
  generateSmartFallbackReply,
  getLiveSettings,
  clearEngineCaches,
} = require('../utils/aiCatalogEngine');
const { detectPromptInjection } = require('../utils/pharmaKnowledgeBase');
const {
  GEMINI_FUNCTION_DECLARATIONS,
  detectAccountOrCartQuery,
  executeAgentTool,
  parseCartRequestText,
  formatDeterministicToolReply,
} = require('../utils/aiAgentTools');

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_IMAGE_BASE64_LEN = 6 * 1024 * 1024; // ~4.5MB binary
const MAX_MESSAGE_LEN = 4000;
const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];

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

function buildGeminiContents({ history, userQuery, hasImage, cleanMime, cleanImageBase64 }) {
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
    contents[contents.length - 1].parts = [
      { text: `${prevText}\n${userQuery}`.trim() },
      ...currentParts.slice(1),
    ];
  } else {
    contents.push({ role: 'user', parts: currentParts });
  }

  return contents;
}

/**
 * Call Google Gemini REST API (non-streaming) with optional tools or Google Search grounding.
 */
async function callGemini({
  contents,
  systemInstruction,
  maxOutputTokens = 2048,
  temperature = 0.5,
  enableWebSearch = false,
  functionDeclarations = null,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { text: null, functionCalls: [], rawParts: [], usedWebSearch: false };

  const searchAttempts = enableWebSearch && !functionDeclarations ? [true, false] : [false];

  for (const useSearch of searchAttempts) {
    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const payload = {
          contents,
          generationConfig: { temperature, maxOutputTokens },
        };

        if (systemInstruction) {
          payload.systemInstruction = { parts: [{ text: systemInstruction }] };
        }

        if (functionDeclarations && functionDeclarations.length > 0) {
          payload.tools = [{ functionDeclarations }];
        } else if (useSearch) {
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
          const rawParts = candidate?.content?.parts || [];
          const functionCalls = rawParts
            .filter((p) => p?.functionCall)
            .map((p) => p.functionCall);
          const text = rawParts.map((p) => p?.text || '').join('').trim();

          if (functionCalls.length > 0 || text) {
            const sources = useSearch ? formatGroundingSources(candidate) : '';
            return {
              text: text ? `${text}${sources}`.trim() : null,
              functionCalls,
              rawParts,
              usedWebSearch: useSearch,
            };
          }
        } else {
          const errorText = await res.text();
          console.warn(`Gemini API (${model}, search=${useSearch}) status ${res.status}:`, errorText);
        }
      } catch (err) {
        console.warn(`Gemini call error on ${model} (search=${useSearch}):`, err.message);
      }
    }
  }

  return { text: null, functionCalls: [], rawParts: [], usedWebSearch: false };
}

/**
 * Stream Google Gemini tokens via SSE (`streamGenerateContent?alt=sse`).
 */
async function streamGemini({
  contents,
  systemInstruction,
  maxOutputTokens = 2048,
  temperature = 0.5,
  enableWebSearch = false,
  onDelta,
  abortSignal,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { text: null, usedWebSearch: false };

  const searchAttempts = enableWebSearch ? [true, false] : [false];

  for (const useSearch of searchAttempts) {
    for (const model of GEMINI_MODELS) {
      if (abortSignal?.aborted) return { text: null, usedWebSearch: false, aborted: true };
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
        const payload = {
          contents,
          generationConfig: { temperature, maxOutputTokens },
        };

        if (systemInstruction) {
          payload.systemInstruction = { parts: [{ text: systemInstruction }] };
        }
        if (useSearch) {
          payload.tools = [{ google_search: {} }];
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 28000);
        const onParentAbort = () => controller.abort();
        if (abortSignal) abortSignal.addEventListener('abort', onParentAbort, { once: true });

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        if (!res.ok || !res.body) {
          if (abortSignal) abortSignal.removeEventListener('abort', onParentAbort);
          const errText = await res.text().catch(() => '');
          console.warn(`Gemini stream (${model}, search=${useSearch}) status ${res.status}:`, errText);
          continue;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let fullText = '';
        let lastCandidate = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === '[DONE]') continue;

            try {
              const parsed = JSON.parse(jsonStr);
              const candidate = parsed?.candidates?.[0];
              if (candidate) lastCandidate = candidate;
              const chunkText = (candidate?.content?.parts || [])
                .map((p) => p?.text || '')
                .join('');
              if (chunkText) {
                fullText += chunkText;
                if (onDelta) onDelta(chunkText);
              }
            } catch (_) {
              // Ignore partial JSON frames
            }
          }
        }

        if (abortSignal) abortSignal.removeEventListener('abort', onParentAbort);

        const trimmed = fullText.trim();
        if (trimmed) {
          const sources = useSearch ? formatGroundingSources(lastCandidate) : '';
          if (sources && onDelta) onDelta(sources);
          return { text: `${trimmed}${sources}`.trim(), usedWebSearch: useSearch };
        }
      } catch (err) {
        if (abortSignal?.aborted) return { text: null, usedWebSearch: false, aborted: true };
        console.warn(`Gemini stream error on ${model} (search=${useSearch}):`, err.message);
      }
    }
  }

  return { text: null, usedWebSearch: false };
}

/**
 * Extract structured medicine items [{ name, quantity }] and search terms from a medicine photo or handwritten/printed order slip.
 */
async function extractMedicineItemsFromImage(imageBase64, imageMimeType) {
  const { text } = await callGemini({
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: 'Inspect this image (either a single medicine strip/bottle OR a handwritten/printed pharmacy order list). Return ONLY valid JSON (no markdown fences) in this exact format: {"terms":"space separated medicine brand names and generic salts","items":[{"name":"Medicine Name Strength","quantity":1}]}. Include every medicine line visible with its numeric box/strip quantity (default 1).',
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
    maxOutputTokens: 350,
    temperature: 0.1,
    enableWebSearch: false,
  });

  if (!text) return { terms: '', items: [] };

  try {
    const cleaned = text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    const items = Array.isArray(parsed?.items)
      ? parsed.items
          .filter((it) => it && typeof it.name === 'string' && it.name.trim())
          .slice(0, 15)
          .map((it) => ({
            name: it.name.trim().slice(0, 120),
            quantity: Math.min(Math.max(parseInt(it.quantity, 10) || 1, 1), 500),
          }))
      : [];
    const terms = String(parsed?.terms || items.map((i) => i.name).join(' ')).replace(/[\r\n]+/g, ' ').trim();
    return { terms, items };
  } catch (_) {
    return { terms: text.replace(/[\r\n]+/g, ' ').trim(), items: [] };
  }
}

/**
 * Resolve extracted slip items against live MongoDB catalog.
 */
async function resolveSlipItemsFromCatalog(items, isAuthorised) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const resolved = [];
  for (const item of items) {
    const esc = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const firstWord = item.name.split(/\s+/)[0] || item.name;
    const escFirst = firstWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      const found = await Product.findOne({
        isActive: { $ne: false },
        $or: [
          { name: { $regex: esc, $options: 'i' } },
          { brand: { $regex: esc, $options: 'i' } },
          { name: { $regex: `^${escFirst}`, $options: 'i' } },
          { composition: { $regex: esc, $options: 'i' } },
        ],
      })
        .sort({ inStock: -1, featured: -1 })
        .select('name brand company manufacturer category form packing composition price mrp inStock stockQuantity scheme imageUrl images')
        .lean();

      resolved.push({
        requestedName: item.name,
        quantity: item.quantity,
        matchedProduct: found ? sanitizeProductForAI(found, isAuthorised) : null,
      });
    } catch (_) {
      resolved.push({ requestedName: item.name, quantity: item.quantity, matchedProduct: null });
    }
  }
  return resolved;
}

/**
 * Semantic query expansion via Gemini when multilingual/dialect symptom queries find < 2 catalog products.
 */
async function expandPharmaSearchTermsWithGemini(query) {
  if (!query || query.length < 3 || !process.env.GEMINI_API_KEY) return '';
  const { text } = await callGemini({
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: `Translate and map this customer pharmacy query into 3 to 5 concise English generic drug salts, therapeutic terms, or common Indian medicine brand keywords (space-separated only, no punctuation, no explanation). Query: "${query.slice(0, 300)}"`,
          },
        ],
      },
    ],
    maxOutputTokens: 45,
    temperature: 0.1,
    enableWebSearch: false,
  });
  return text ? text.replace(/[,;\r\n]+/g, ' ').trim() : '';
}

/**
 * Log AI query telemetry asynchronously for Admin Analytics.
 */
function logAiQueryAnalytics({ query, detectedLanguage, isPharma, matchedCount, usedFallback, userId }) {
  try {
    AiQueryLog.create({
      query: String(query || '').slice(0, 500),
      detectedLanguage: String(detectedLanguage || 'en').slice(0, 16),
      isPharma: Boolean(isPharma),
      matchedCount: Number(matchedCount || 0),
      usedFallback: Boolean(usedFallback),
      userId: userId || null,
    }).catch(() => {});
  } catch (_) {}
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

/**
 * Validate and normalize incoming AI chat request body.
 */
function parseAndValidateChatRequest(req) {
  if (!checkRateLimit(req)) {
    return {
      errorStatus: 429,
      errorPayload: {
        success: false,
        message: 'Too many requests. Please wait a moment before sending another message.',
        reply: 'You are sending messages too quickly. Please wait a few seconds and try again.',
        suggestedProducts: [],
        followUpSuggestions: [],
      },
    };
  }

  const {
    message = '',
    history = [],
    language = 'auto',
    imageBase64 = '',
    imageMimeType = '',
    sessionId = '',
    pageContext = null,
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
      return {
        errorStatus: 400,
        errorPayload: {
          success: false,
          message: 'Unsupported image format. Please upload JPG, PNG, or WEBP.',
        },
      };
    }
    if (cleanImageBase64.length > MAX_IMAGE_BASE64_LEN) {
      return {
        errorStatus: 400,
        errorPayload: {
          success: false,
          message: 'Image size is too large. Please upload a photo under 4 MB.',
        },
      };
    }
  }

  const rawMessage = typeof message === 'string' ? message.trim() : '';
  if (!rawMessage && !hasImage) {
    return {
      errorStatus: 400,
      errorPayload: { success: false, message: 'Message or image is required' },
    };
  }
  if (rawMessage.length > MAX_MESSAGE_LEN) {
    return {
      errorStatus: 400,
      errorPayload: {
        success: false,
        message: `Message is too long. Please keep messages under ${MAX_MESSAGE_LEN} characters.`,
      },
    };
  }

  const safePageContext =
    pageContext && typeof pageContext === 'object'
      ? {
          pathname: typeof pageContext.pathname === 'string' ? pageContext.pathname.slice(0, 150) : '/',
          productId: typeof pageContext.productId === 'string' ? pageContext.productId.slice(0, 40) : '',
        }
      : null;

  return {
    params: {
      rawMessage,
      userQuery: rawMessage || 'Identify this photograph and provide relevant information.',
      history,
      language,
      cleanImageBase64,
      cleanMime,
      hasImage,
      sessionId,
      pageContext: safePageContext,
    },
  };
}

/**
 * Merge tool side-effects cleanly without duplicates.
 */
function mergeSideEffects(target, next) {
  if (!next) return;
  if (Array.isArray(next.suggestedProducts) && next.suggestedProducts.length > 0) {
    const seen = new Set(target.suggestedProducts.map((p) => String(p._id || p.name)));
    for (const p of next.suggestedProducts) {
      const key = String(p._id || p.name);
      if (!seen.has(key)) {
        seen.add(key);
        target.suggestedProducts.push(p);
      }
    }
  }
  if (Array.isArray(next.cartActions) && next.cartActions.length > 0) {
    target.cartActions.push(...next.cartActions);
  }
  if (Array.isArray(next.orderSummaries) && next.orderSummaries.length > 0) {
    target.orderSummaries = next.orderSummaries;
  }
  if (next.ledgerSummary) {
    target.ledgerSummary = next.ledgerSummary;
  }
}

/**
 * Core AI orchestrator shared by both /api/ai/chat and /api/ai/chat-stream.
 */
async function runAgentOrchestrator({ req, params, onStatus = null, onDelta = null, abortSignal = null }) {
  const { rawMessage, userQuery, history, cleanImageBase64, cleanMime, hasImage, sessionId, pageContext } = params;
  const isAuthorised = isUserAuthorisedForWholesale(req.user);
  const detectedLang = detectLanguage(userQuery, params.language);
  const intent = detectIntent(userQuery);
  const accountIntent = detectAccountOrCartQuery(userQuery);
  const isCallbackIntent = /\b(call\s*back|callback|request quote|contact me|call me)\b/i.test(userQuery);
  const needsAgentTools = accountIntent.isAny || isCallbackIntent;
  const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
  const isPromptInjection = detectPromptInjection(userQuery);
  const isPharma = hasImage || needsAgentTools || isPharmaDomainQuery(userQuery, history) || Boolean(pageContext?.productId);

  if (onStatus) {
    if (accountIntent.isOrderQuery) onStatus('checking_orders', 'Checking your live orders...');
    else if (accountIntent.isLedgerQuery) onStatus('checking_ledger', 'Checking your ledger balance...');
    else if (accountIntent.isCartAction) onStatus('updating_cart', 'Finding product for your cart...');
    else if (hasImage) onStatus('scanning_image', 'Scanning medicine photo / order list...');
    else if (isPharma) onStatus('searching', 'Searching live pharma catalog...');
    else onStatus('thinking', 'Thinking...');
  }

  let catalogData = {
    products: [],
    viewingProduct: null,
    companies: [],
    bulletins: [],
    catalogStats: { totalProducts: 0, inStockProducts: 0, schemeProducts: 0, totalCompanies: 0, forms: [], categories: [] },
    searchNotes: [],
    usedHistoryContext: false,
    keywords: [],
    matchedIllnesses: [],
    knowledgeDocs: [],
    liveContact: null,
    responseLanguage: 'auto',
    customInstructions: '',
  };

  let slipItems = [];

  if (!isPromptInjection && (isPharma || intent.isGreeting || intent.isSimpleExplainQuery || intent.isFollowUpMore)) {
    let effectiveSearchQuery = userQuery;
    if (hasImage && hasApiKey) {
      const extracted = await extractMedicineItemsFromImage(cleanImageBase64, cleanMime);
      if (extracted.terms) {
        effectiveSearchQuery = `${rawMessage} ${extracted.terms}`.trim();
      }
      if (extracted.items.length > 0) {
        slipItems = await resolveSlipItemsFromCatalog(extracted.items, isAuthorised);
      }
    }

    catalogData = await searchCatalogAndContext({
      query: effectiveSearchQuery,
      history,
      isAuthorised,
      pageContext,
    });

    // Semantic multilingual fallback expansion if keyword/regex search finds < 2 items on non-business pharma queries
    const isPureBusiness =
      (intent.isCompanyInfoQuery ||
        intent.isSupplierQuery ||
        intent.isPartnerQuery ||
        intent.isCareerQuery ||
        intent.isContactQuery ||
        intent.isHoursQuery ||
        intent.isManufacturingQuery) &&
      !intent.isCatalogueQuery &&
      !intent.isIllnessQuery;

    if (
      hasApiKey &&
      !hasImage &&
      !isPureBusiness &&
      !intent.isGreeting &&
      !intent.isSmallTalk &&
      !needsAgentTools &&
      catalogData.products.length < 2
    ) {
      const expandedTerms = await expandPharmaSearchTermsWithGemini(userQuery);
      if (expandedTerms) {
        const semanticData = await searchCatalogAndContext({
          query: expandedTerms,
          history,
          isAuthorised,
          pageContext,
        });
        if (semanticData.products.length > 0) {
          catalogData.products = semanticData.products;
          catalogData.searchNotes = [
            ...(catalogData.searchNotes || []),
            `Semantic match: ${expandedTerms}`,
          ];
        }
      }
    }
  } else {
    const liveSettings = await getLiveSettings();
    catalogData.liveContact = liveSettings.contact;
    catalogData.responseLanguage = liveSettings.responseLanguage;
    catalogData.customInstructions = liveSettings.customInstructions;
  }

  const matchedSlipProducts = slipItems
    .map((s) => s.matchedProduct)
    .filter(Boolean);

  const sideEffects = {
    suggestedProducts:
      isPharma && !isPromptInjection
        ? (matchedSlipProducts.length > 0 ? matchedSlipProducts : catalogData.products).slice(0, 6)
        : [],
    cartActions: [],
    orderSummaries: [],
    ledgerSummary: null,
    slipItems: !isPromptInjection ? slipItems : [],
  };

  let aiReply = null;
  let usedWebSearch = false;

  if (hasApiKey && !isPromptInjection && !intent.isUnverifiedCredentialQuery) {
    let systemInstruction = buildSystemInstruction({
      isAuthorised,
      user: req.user,
      catalogData,
      hasImage,
      isPharma,
      webSearchEnabled: !isPharma,
      responseLanguage: catalogData.responseLanguage || 'auto',
      detectedLanguage: detectedLang,
      pageContext,
    });

    if (slipItems.length > 0) {
      systemInstruction += `\n\n## UPLOADED SLIP / IMAGE MATCHED ITEMS\n${JSON.stringify(
        slipItems.map((s) => ({
          requestedName: s.requestedName,
          requestedQty: s.quantity,
          matched: s.matchedProduct
            ? { name: s.matchedProduct.name, inStock: s.matchedProduct.inStock, mrp: s.matchedProduct.mrp, price: s.matchedProduct.price }
            : null,
        }))
      )}`;
    }

    if (needsAgentTools) {
      systemInstruction += `\n\n## 5. LIVE ACCOUNT & CART TOOLS\nYou have access to live Niyansh Pharma tools: \`get_my_orders\`, \`get_my_ledger\`, \`add_to_cart_intent\`, \`search_catalog\`, and \`create_callback_enquiry\`. Always call the appropriate tool when the user asks about their orders, dispatch/tracking, ledger/balance, adding items to cart, or requesting a callback. Never invent order numbers, ledger balances, or cart confirmations without tool output.`;
    }

    const contents = buildGeminiContents({
      history,
      userQuery,
      hasImage,
      cleanMime,
      cleanImageBase64,
    });

    if (needsAgentTools) {
      if (onStatus) onStatus('running_tools', 'Accessing live account & catalog tools...');
      let workingContents = [...contents];

      for (let round = 0; round < 2; round++) {
        const toolTurn = await callGemini({
          contents: workingContents,
          systemInstruction,
          maxOutputTokens: 1024,
          temperature: 0.2,
          enableWebSearch: false,
          functionDeclarations: GEMINI_FUNCTION_DECLARATIONS,
        });

        if (toolTurn.functionCalls && toolTurn.functionCalls.length > 0) {
          workingContents.push({ role: 'model', parts: toolTurn.rawParts });
          const responseParts = [];

          for (const fc of toolTurn.functionCalls) {
            const executed = await executeAgentTool({
              name: fc.name,
              args: fc.args || {},
              user: req.user || null,
              isAuthorised,
              history,
            });
            mergeSideEffects(sideEffects, executed.sideEffects);
            responseParts.push({
              functionResponse: {
                name: fc.name,
                response: executed.result,
              },
            });
          }
          workingContents.push({ role: 'user', parts: responseParts });
        } else {
          if (toolTurn.text) {
            aiReply = toolTurn.text;
          }
          break;
        }
      }

      if (!aiReply && workingContents.length > contents.length) {
        if (onStatus) onStatus('streaming', 'Writing response...');
        if (onDelta) {
          const streamed = await streamGemini({
            contents: workingContents,
            systemInstruction,
            maxOutputTokens: 2048,
            temperature: 0.25,
            enableWebSearch: false,
            onDelta,
            abortSignal,
          });
          aiReply = streamed.text;
        } else {
          const finalTurn = await callGemini({
            contents: workingContents,
            systemInstruction,
            maxOutputTokens: 2048,
            temperature: 0.25,
            enableWebSearch: false,
          });
          aiReply = finalTurn.text;
        }
      } else if (aiReply && onDelta) {
        await streamTextInChunks(aiReply, onDelta, abortSignal);
      }
    } else if (onDelta) {
      if (onStatus) onStatus('streaming', 'Writing response...');
      const streamed = await streamGemini({
        contents,
        systemInstruction,
        maxOutputTokens: 2048,
        temperature: isPharma ? 0.25 : 0.5,
        enableWebSearch: !isPharma && !hasImage,
        onDelta,
        abortSignal,
      });
      aiReply = streamed.text;
      usedWebSearch = streamed.usedWebSearch;
    } else {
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
  }

  // Fallback deterministic tool execution when Gemini is unconfigured/unreachable
  if (!aiReply && !isPromptInjection && accountIntent.isAny) {
    let toolOutput = null;
    if (accountIntent.isOrderQuery) {
      toolOutput = await executeAgentTool({ name: 'get_my_orders', args: {}, user: req.user || null, isAuthorised, history });
    } else if (accountIntent.isLedgerQuery) {
      toolOutput = await executeAgentTool({ name: 'get_my_ledger', args: {}, user: req.user || null, isAuthorised, history });
    } else if (accountIntent.isCartAction) {
      const parsedCart = parseCartRequestText(userQuery);
      toolOutput = await executeAgentTool({ name: 'add_to_cart_intent', args: parsedCart, user: req.user || null, isAuthorised, history });
    }
    if (toolOutput) {
      mergeSideEffects(sideEffects, toolOutput.sideEffects);
      aiReply = formatDeterministicToolReply({ accountIntent, toolOutput, isAuthorised, detectedLang });
      if (aiReply && onDelta) {
        await streamTextInChunks(aiReply, onDelta, abortSignal);
      }
    }
  }

  // Smart RAG Fallback when Gemini is unconfigured or unreachable
  const fallbackResult = await generateSmartFallbackReply({
    query: userQuery,
    intent,
    isAuthorised,
    catalogData,
    fuzzyNotes: catalogData.searchNotes,
    hasImage,
    history,
    detectedLang,
  });

  let usedFallback = false;
  if (!aiReply) {
    usedFallback = true;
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
    if (aiReply && onDelta) {
      await streamTextInChunks(aiReply, onDelta, abortSignal);
    }
  }

  persistChatSession({
    sessionId,
    userId: req.user?._id || null,
    userQuery,
    aiReply,
    detectedLang,
  });

  if (!isPromptInjection && !intent.isGreeting && !intent.isSmallTalk) {
    logAiQueryAnalytics({
      query: userQuery,
      detectedLanguage: detectedLang,
      isPharma,
      matchedCount: sideEffects.suggestedProducts.length,
      usedFallback,
      userId: req.user?._id || null,
    });
  }

  return {
    success: true,
    assistantName: 'Niyanshu',
    reply: aiReply,
    suggestedProducts: isPharma && !isPromptInjection ? sideEffects.suggestedProducts.slice(0, 6) : [],
    cartActions: !isPromptInjection ? sideEffects.cartActions : [],
    orderSummaries: !isPromptInjection ? sideEffects.orderSummaries : [],
    ledgerSummary: !isPromptInjection ? sideEffects.ledgerSummary : null,
    slipItems: !isPromptInjection ? sideEffects.slipItems : [],
    followUpSuggestions: fallbackResult.followUpSuggestions || [],
    isAuthorised,
    isPharma,
    usedWebSearch,
    detectedLanguage: detectedLang,
    responseLanguage: catalogData.responseLanguage || 'auto',
    hasApiKey,
  };
}

/**
 * Smoothly stream non-streamed/fallback text in natural word chunks so SSE UX stays uniform.
 */
async function streamTextInChunks(text, onDelta, abortSignal) {
  if (!text || !onDelta) return;
  const words = text.split(/(\s+)/);
  const chunkSize = 4;
  for (let i = 0; i < words.length; i += chunkSize) {
    if (abortSignal?.aborted) break;
    onDelta(words.slice(i, i + chunkSize).join(''));
    await new Promise((r) => setTimeout(r, 14));
  }
}

function writeSSE(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// @desc    Chat with Niyanshu (Standard JSON response + Agent Tools)
// @route   POST /api/ai/chat
// @access  Public (Wholesale PTR, orders & ledger unlocked for authorised users)
router.post('/chat', optionalProtect, async (req, res) => {
  try {
    const parsed = parseAndValidateChatRequest(req);
    if (parsed.errorStatus) {
      return res.status(parsed.errorStatus).json(parsed.errorPayload);
    }

    const result = await runAgentOrchestrator({ req, params: parsed.params });
    return res.json(result);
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

// @desc    Streaming SSE Chat with Niyanshu (Real-time tokens + Agent Tools)
// @route   POST /api/ai/chat-stream
// @access  Public (Wholesale PTR, orders & ledger unlocked for authorised users)
router.post('/chat-stream', optionalProtect, async (req, res) => {
  const parsed = parseAndValidateChatRequest(req);
  if (parsed.errorStatus) {
    return res.status(parsed.errorStatus).json(parsed.errorPayload);
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  try {
    const result = await runAgentOrchestrator({
      req,
      params: parsed.params,
      abortSignal: abortController.signal,
      onStatus: (step, label) => writeSSE(res, 'status', { step, label }),
      onDelta: (chunk) => writeSSE(res, 'delta', { text: chunk }),
    });

    if (!abortController.signal.aborted) {
      writeSSE(res, 'done', result);
    }
  } catch (error) {
    console.error('AI chat-stream error:', error);
    if (!abortController.signal.aborted) {
      writeSSE(res, 'error', {
        message: 'I encountered a temporary error while processing your request. Please try again.',
      });
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// @desc    Retrieve saved conversation sessions for logged-in user across devices
// @route   GET /api/ai/history/my-sessions
// @access  Public (returns empty list if guest)
router.get('/history/my-sessions', optionalProtect, async (req, res) => {
  try {
    if (!req.user?._id) {
      return res.json({ success: true, sessions: [] });
    }
    const sessions = await ChatSession.find({ userId: req.user._id })
      .sort({ lastActiveAt: -1 })
      .limit(15)
      .lean();

    const formatted = sessions.map((s) => ({
      id: s.sessionId,
      title: s.title || 'Conversation',
      updatedAt: s.lastActiveAt || s.updatedAt,
      messages: (s.messages || []).map((m, idx) => ({
        id: `${s.sessionId}_${idx}`,
        sender: m.role === 'user' ? 'user' : 'assistant',
        text: m.text,
        timestamp: m.timestamp || s.lastActiveAt || s.updatedAt,
        suggestedProducts: [],
        followUpSuggestions: [],
      })),
    }));

    return res.json({ success: true, sessions: formatted });
  } catch (err) {
    return res.json({ success: true, sessions: [] });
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

// @desc    Get AI Studio configuration (Admin only)
// @route   GET /api/ai/admin/config
// @access  Private/Admin
router.get('/admin/config', protect, adminOnly, async (req, res) => {
  try {
    const liveSettings = await getLiveSettings();
    return res.json({
      success: true,
      geminiEnabled: Boolean(process.env.GEMINI_API_KEY),
      config: {
        responseLanguage: liveSettings.responseLanguage || 'auto',
        customInstructions: liveSettings.customInstructions || '',
        customKnowledgeDocs: liveSettings.customKnowledgeDocs || [],
        whatsappNumber: liveSettings.whatsappNumber || '919909923130',
        enableVoice: liveSettings.enableVoice !== false,
        enableSlipScanner: liveSettings.enableSlipScanner !== false,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load AI Studio settings' });
  }
});

// @desc    Update AI Studio configuration (Admin only)
// @route   PUT /api/ai/admin/config
// @access  Private/Admin
router.put('/admin/config', protect, adminOnly, async (req, res) => {
  try {
    const body = req.body || {};
    const allowedLangs = ['auto', 'en', 'gu', 'hi'];
    const responseLanguage = allowedLangs.includes(body.responseLanguage) ? body.responseLanguage : 'auto';
    const customInstructions =
      typeof body.customInstructions === 'string' ? body.customInstructions.trim().slice(0, 2000) : '';
    const whatsappNumber =
      String(body.whatsappNumber || '919909923130')
        .replace(/\D/g, '')
        .slice(0, 15) || '919909923130';

    const customKnowledgeDocs = Array.isArray(body.customKnowledgeDocs)
      ? body.customKnowledgeDocs
          .filter((d) => d && typeof d.title === 'string' && d.title.trim() && typeof d.content === 'string' && d.content.trim())
          .slice(0, 30)
          .map((d, idx) => ({
            id: String(d.id || `custom_${Date.now()}_${idx}`),
            title: d.title.trim().slice(0, 120),
            keywords: Array.isArray(d.keywords)
              ? d.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 20)
              : String(d.keywords || '')
                  .split(',')
                  .map((k) => k.trim())
                  .filter(Boolean)
                  .slice(0, 20),
            content: d.content.trim().slice(0, 3000),
            enabled: d.enabled !== false,
          }))
      : [];

    const updatedValue = {
      responseLanguage,
      customInstructions,
      customKnowledgeDocs,
      whatsappNumber,
      enableVoice: body.enableVoice !== false,
      enableSlipScanner: body.enableSlipScanner !== false,
    };

    await SiteSetting.findOneAndUpdate(
      { key: 'aiSettings' },
      { value: updatedValue },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    clearEngineCaches();

    return res.json({
      success: true,
      message: 'AI Studio configuration saved successfully',
      config: updatedValue,
    });
  } catch (err) {
    console.error('Error updating AI Studio config:', err);
    return res.status(500).json({ success: false, message: 'Failed to save AI Studio settings' });
  }
});

// @desc    Get AI Chat Analytics & Unmatched Medicine Demands (Admin only)
// @route   GET /api/ai/admin/analytics
// @access  Private/Admin
router.get('/admin/analytics', protect, adminOnly, async (req, res) => {
  try {
    const [totalSessions, totalQueries, langBreakdown, topQueries, unmatchedQueries] = await Promise.all([
      ChatSession.countDocuments(),
      AiQueryLog.countDocuments(),
      AiQueryLog.aggregate([
        { $group: { _id: '$detectedLanguage', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ]),
      AiQueryLog.aggregate([
        { $match: { isPharma: true } },
        { $group: { _id: { $toLower: '$query' }, count: { $sum: 1 }, avgMatched: { $avg: '$matchedCount' } } },
        { $sort: { count: -1 } },
        { $limit: 12 },
      ]),
      AiQueryLog.aggregate([
        { $match: { isPharma: true, matchedCount: 0 } },
        { $group: { _id: { $toLower: '$query' }, count: { $sum: 1 }, lastAsked: { $max: '$createdAt' } } },
        { $sort: { count: -1, lastAsked: -1 } },
        { $limit: 15 },
      ]),
    ]);

    return res.json({
      success: true,
      analytics: {
        totalSessions,
        totalQueries,
        languageBreakdown: langBreakdown.map((l) => ({ language: l._id || 'en', count: l.count })),
        topQueries: topQueries.map((q) => ({ query: q._id, count: q.count, avgMatched: Math.round(q.avgMatched || 0) })),
        unmatchedQueries: unmatchedQueries.map((q) => ({ query: q._id, count: q.count, lastAsked: q.lastAsked })),
      },
    });
  } catch (err) {
    console.error('Error fetching AI analytics:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch AI analytics' });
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
    streamingSupported: true,
    agentToolsSupported: true,
    slipScannerSupported: geminiEnabled && liveSettings.enableSlipScanner !== false,
    voiceSupported: liveSettings.enableVoice !== false,
    whatsappNumber: liveSettings.whatsappNumber || '919909923130',
    webSearchGrounding: geminiEnabled,
    mode: geminiEnabled ? 'niyanshu-gemini-agentic-rag' : 'niyanshu-smart-rag',
    provider: geminiEnabled
      ? 'Niyanshu (Gemini Streaming Agent + Multilingual Mirror RAG)'
      : 'Niyanshu (Live Catalog & Account RAG Engine)',
    service: 'Niyanshu — Niyansh Pharma AI Assistant',
    responseLanguage: liveSettings.responseLanguage || 'auto',
    supportedInputLanguages: ['en', 'gu', 'hi', 'mr', 'bn', 'ta', 'te', 'pa', 'ar', 'fr', 'es'],
  });
});

module.exports = router;
