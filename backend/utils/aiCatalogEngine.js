const Product = require('../models/Product');
const Company = require('../models/Company');
const NewsUpdate = require('../models/NewsUpdate');
const { cleanStringField } = require('./productSanitizer');

const NIYANSH_CONTACT = {
  company: 'Niyansh Pharma',
  location: 'Rajkot, Gujarat - 360005',
  phone: '+91 99099 23130 / +91 93165 66894',
  email: 'info@niyanshpharma.com',
  website: 'https://niyanshpharma.com',
};

const UNAVAILABLE_PRICE_MSG =
  'Please contact Niyansh Pharma for the latest confirmed wholesale price and trade scheme.';

const escapeRegex = (str) => {
  if (!str) return '';
  return str.toString().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

const STOPWORDS = new Set([
  'what', 'is', 'the', 'price', 'of', 'do', 'you', 'have', 'in', 'stock',
  'for', 'and', 'with', 'all', 'are', 'this', 'that', 'these', 'those',
  'available', 'give', 'me', 'show', 'tell', 'about', 'please', 'how',
  'much', 'cost', 'rate', 'any', 'who', 'where', 'can', 'get', 'need',
  'want', 'buy', 'order', 'find', 'search', 'list', 'view', 'check',
  'which', 'companies', 'company', 'manufacturer', 'manufacturers',
  'manufacture', 'medicine', 'medicines', 'product', 'products', 'items',
  'tablet', 'tablets', 'syrup', 'capsule', 'capsules', 'injection',
  'injections', 'drop', 'drops', 'cream', 'ointment', 'gel', 'packing',
  'pack', 'salt', 'salts', 'composition', 'generic', 'brand', 'brands',
  'alternative', 'alternatives', 'same', 'strength', 'containing',
  'formulation', 'formulations', 'scheme', 'schemes', 'offer', 'offers',
  'discount', 'wholesale', 'ptr', 'mrp', 'bulk', 'trade', 'availability',
  'batch', 'expiry', 'one', 'their', 'from', 'into', 'your', 'our',
  'bhav', 'che', 'nathi', 'karo', 'aapo', 'batavo', 'dava', 'kem', 'cho',
  'hai', 'kya', 'kitna', 'batao', 'dikhao', 'dawai', 'chahiye', 'mil',
  'milega', 'stock', 'details', 'info', 'information', 'catalogue', 'catalog',
]);

// Bounded in-memory caches to keep catalog intelligence fast
let vocabCache = { terms: [], companies: [], expiresAt: 0 };
let statsCache = { data: null, expiresAt: 0 };

function clearEngineCaches() {
  vocabCache = { terms: [], companies: [], expiresAt: 0 };
  statsCache = { data: null, expiresAt: 0 };
}

/**
 * Detect user language (en, gu, hi) prioritizing script/words in the message itself.
 */
function detectLanguage(text, preferredLang = 'en') {
  if (!text || typeof text !== 'string') return preferredLang || 'en';
  if (/[\u0A80-\u0AFF]/.test(text)) return 'gu';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';

  const lower = text.toLowerCase();
  if (/\b(kem cho|bhav|aapo|batavo|che|nathi|dava|su che|ketla|kevi)\b/.test(lower)) {
    return 'gu';
  }
  if (/\b(namaste|kya hai|kitna|batao|dikhao|dawai|chahiye|milega|kaise)\b/.test(lower)) {
    return 'hi';
  }

  return ['en', 'gu', 'hi'].includes(preferredLang) ? preferredLang : 'en';
}

/**
 * Classify user intent to tailor DB lookups and structured responses.
 */
function detectIntent(query) {
  const q = (query || '').toLowerCase();

  const isGreeting = /^(hi|hello|hey|namaste|namaskar|kem cho|good morning|good afternoon|good evening)[\s!?.]*$/i.test(q.trim());
  const isMedicalAdvice = /\b(diagnos|prescribe|prescription for|what dose|how many mg|can i take|should i take|side effect|cure for|treatment for|fever medicine for|headache medicine for|substitute for patient|replace doctor)\b/i.test(q);
  const isSchemeQuery = /\b(scheme|schemes|offer|offers|bonus|discount|free|10\+1|15\+2|deal|trade offer)\b|સ્કીમ|ઓફર|स्कीम|ऑफर/i.test(q);
  const isCompanyQuery = /\b(compan|manufacturer|manufacture|who makes|made by|division|catalogue|catalog)\b|કંપની|कंपनी/i.test(q);
  const isSaltQuery = /\b(salt|salts|composition|generic|alternative|alternatives|substitute|containing|same strength|equivalent|formulation|formulations)\b|સોલ્ટ|સૉલ્ટ|कंपोज़िशन|सॉल्ट/i.test(q);
  const isStockQuery = /\b(stock|available|availability|in stock|out of stock|batch|expiry|quantity|qty)\b|સ્ટોક|ઉપલબ્ધ|स्टॉक|उपलब्ध/i.test(q);
  const isPriceQuery = /\b(price|ptr|mrp|rate|wholesale|bulk|cost|bhav|quote|margin)\b|ભાવ|દર|दाम|रेट|कीमत/i.test(q);
  const isPackingQuery = /\b(packing|pack|10x10|1x10|10\s*tab|strip|box|vial|bottle)\b|પેકિંગ|पैकिंग/i.test(q);
  const isOrderQuery = /\b(place.*order|bulk order|how to order|enquiry|cart|dispatch|delivery|shipping|saurashtra|gujarat)\b/i.test(q);
  const isCatalogueQuery = /\b(explore|all products|full catalog|product list|categories|what do you sell)\b/i.test(q);

  return {
    isGreeting,
    isMedicalAdvice,
    isSchemeQuery,
    isCompanyQuery,
    isSaltQuery,
    isStockQuery,
    isPriceQuery,
    isPackingQuery,
    isOrderQuery,
    isCatalogueQuery,
  };
}

/**
 * Extract clean alphanumeric/pharma search tokens (keeping numbers like 650, 625, 40, 10+1).
 */
function extractKeywordsFromText(text) {
  if (!text || typeof text !== 'string') return [];
  const rawTokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+\-\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const keywords = [];
  const seen = new Set();
  for (const token of rawTokens) {
    const clean = token.replace(/^[+\-]+|[+\-]+$/g, '');
    if (!clean) continue;
    // Allow 2+ char numeric strengths (e.g. "40", "650") or 3+ char words not in stopwords
    const isStrength = /^\d{2,4}(mg|ml|mcg|gm|g)?$/i.test(clean);
    if ((isStrength || clean.length >= 3) && !STOPWORDS.has(clean) && !seen.has(clean)) {
      seen.add(clean);
      keywords.push(clean);
    }
  }
  return keywords;
}

/**
 * Combine current query keywords with recent conversation history for follow-ups
 * like "Show their companies" or "Which one has a 10+1 scheme?".
 */
function extractSearchContext(query, history = []) {
  const currentKeywords = extractKeywordsFromText(query);
  const isPronounFollowUp = /\b(their|these|those|this|it|them|which one|same|above|previous|that medicine|that product)\b/i.test(query || '');

  if (currentKeywords.length > 0 && !isPronounFollowUp) {
    return {
      keywords: currentKeywords,
      historyKeywords: [],
      usedHistoryContext: false,
    };
  }

  // Pull keywords from last 4 history turns (prioritizing user turns & assistant bolded names)
  const historyKeywords = [];
  const seen = new Set(currentKeywords);
  const recentHistory = Array.isArray(history) ? history.slice(-4).reverse() : [];

  for (const turn of recentHistory) {
    if (!turn || !turn.text) continue;
    const extracted = extractKeywordsFromText(turn.text);
    for (const kw of extracted) {
      if (!seen.has(kw)) {
        seen.add(kw);
        historyKeywords.push(kw);
      }
      if (historyKeywords.length >= 6) break;
    }
    if (historyKeywords.length >= 6) break;
  }

  const combined = [...currentKeywords, ...historyKeywords].slice(0, 8);
  return {
    keywords: combined,
    historyKeywords,
    usedHistoryContext: historyKeywords.length > 0,
  };
}

/**
 * Bounded Levenshtein distance for pharmaceutical typo correction.
 */
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (Math.abs(a.length - b.length) > 3) return 4;

  const matrix = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) matrix[i][0] = i;
  for (let j = 0; j <= b.length; j++) matrix[0][j] = j;

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }
  return matrix[a.length][b.length];
}

/**
 * Load lightweight vocabulary of product names, brands, salts, and companies for typo tolerance.
 */
async function getCatalogVocabulary() {
  const now = Date.now();
  if (vocabCache.expiresAt > now && vocabCache.terms.length > 0) {
    return vocabCache;
  }

  try {
    const [products, companies] = await Promise.all([
      Product.find({ isActive: { $ne: false } })
        .select('name brand company composition')
        .limit(1200)
        .lean(),
      Company.find({ isPublished: { $ne: false } })
        .select('name')
        .limit(200)
        .lean(),
    ]);

    const termSet = new Set();
    const companyList = [];

    for (const c of companies) {
      if (c.name) {
        companyList.push(c.name.trim());
        c.name
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 4)
          .forEach((w) => termSet.add(w));
      }
    }

    for (const p of products) {
      [p.name, p.brand, p.company, p.composition].forEach((field) => {
        if (!field || typeof field !== 'string') return;
        field
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 4 && !/^\d+$/.test(w))
          .forEach((w) => termSet.add(w));
      });
    }

    vocabCache = {
      terms: Array.from(termSet),
      companies: companyList,
      expiresAt: now + 5 * 60 * 1000,
    };
  } catch (err) {
    console.warn('AI vocab cache build warning:', err.message);
  }

  return vocabCache;
}

/**
 * Find closest spelled terms in catalog vocabulary for spelling-mistake recovery.
 */
async function findFuzzyCorrections(keywords) {
  const wordKeywords = keywords.filter((k) => /^[a-z]{4,}$/i.test(k));
  if (wordKeywords.length === 0) return [];

  const vocab = await getCatalogVocabulary();
  const corrections = [];

  for (const kw of wordKeywords) {
    if (vocab.terms.includes(kw)) continue;
    let bestTerm = null;
    let bestDist = 3; // allow max edit distance 2 (or 1 for short 4-5 char words)
    const maxAllowed = kw.length <= 5 ? 1 : 2;

    for (const term of vocab.terms) {
      if (Math.abs(term.length - kw.length) > maxAllowed) continue;
      // Quick first-letter or second-letter heuristic to keep CPU tiny
      if (term[0] !== kw[0] && term[1] !== kw[1]) continue;
      const dist = levenshtein(kw, term);
      if (dist <= maxAllowed && dist < bestDist) {
        bestDist = dist;
        bestTerm = term;
      }
    }

    if (bestTerm) {
      corrections.push({ original: kw, corrected: bestTerm, distance: bestDist });
    }
  }

  return corrections;
}

/**
 * Cached lightweight catalog summary for grounded overview answers.
 */
async function getCatalogStats() {
  const now = Date.now();
  if (statsCache.data && statsCache.expiresAt > now) {
    return statsCache.data;
  }

  try {
    const [totalProducts, inStockProducts, schemeProducts, companies, forms, categories] = await Promise.all([
      Product.countDocuments({ isActive: { $ne: false } }),
      Product.countDocuments({ isActive: { $ne: false }, inStock: true }),
      Product.countDocuments({ isActive: { $ne: false }, scheme: { $nin: ['', null] } }),
      Company.countDocuments({ isPublished: { $ne: false } }),
      Product.distinct('form', { isActive: { $ne: false }, form: { $nin: ['', null] } }),
      Product.distinct('category', { isActive: { $ne: false }, category: { $nin: ['', null] } }),
    ]);

    statsCache = {
      data: {
        totalProducts,
        inStockProducts,
        schemeProducts,
        totalCompanies: companies,
        forms: forms.slice(0, 12),
        categories: categories.slice(0, 10),
      },
      expiresAt: now + 5 * 60 * 1000,
    };
  } catch (err) {
    console.warn('AI stats cache warning:', err.message);
    return {
      totalProducts: 0,
      inStockProducts: 0,
      schemeProducts: 0,
      totalCompanies: 0,
      forms: [],
      categories: [],
    };
  }

  return statsCache.data;
}

/**
 * Sanitize a product for AI prompt context and frontend cards,
 * strictly enforcing authorization boundaries and hiding internal costs/margins.
 */
function sanitizeProductForAI(p, isAuthorised = false) {
  const rawPrice = Number(p.price);
  const rawMrp = Number(p.mrp);
  const hasVerifiedPtr = Number.isFinite(rawPrice) && rawPrice > 0;
  const hasVerifiedMrp = Number.isFinite(rawMrp) && rawMrp > 0;

  const base = {
    _id: p._id,
    name: cleanStringField(p.name, 'Unnamed Product'),
    brand: cleanStringField(p.brand, cleanStringField(p.company, '')),
    company: cleanStringField(p.company, cleanStringField(p.brand, '')),
    manufacturer: cleanStringField(p.manufacturer, cleanStringField(p.company, '')),
    category: cleanStringField(p.category, 'Pharma Products'),
    subCategory: cleanStringField(p.subCategory, ''),
    form: cleanStringField(p.form, 'Tablet'),
    packing: cleanStringField(p.packing, 'Standard'),
    composition: cleanStringField(p.composition, ''),
    mrp: hasVerifiedMrp ? Math.round(rawMrp * 100) / 100 : null,
    inStock: Boolean(p.inStock) && (p.stockQuantity === undefined || p.stockQuantity > 0),
    scheme: cleanStringField(p.scheme, ''),
    minReorderQty: Number.isFinite(Number(p.minReorderQty)) && Number(p.minReorderQty) > 0 ? Number(p.minReorderQty) : 1,
    unitsPerBox: Number.isFinite(Number(p.unitsPerBox)) && Number(p.unitsPerBox) > 0 ? Number(p.unitsPerBox) : null,
    qualitySpecs: cleanStringField(p.qualitySpecs, ''),
    gstRate: Number.isFinite(Number(p.salesGst ?? p.gstRate)) ? Number(p.salesGst ?? p.gstRate) : null,
    hsnCode: cleanStringField(p.hsnCode, ''),
    description: cleanStringField(p.description, ''),
    specifications: cleanStringField(p.specifications, ''),
    sku: cleanStringField(p.sku, ''),
    imageUrl: p.imageUrl || (Array.isArray(p.images) && p.images[0]) || '',
  };

  if (isAuthorised) {
    base.price = hasVerifiedPtr ? Math.round(rawPrice * 100) / 100 : null;
    base.stockQuantity = Number.isFinite(Number(p.stockQuantity)) ? Number(p.stockQuantity) : null;
    base.batchNumber = cleanStringField(p.batchNumber, '');
    base.expiryDate = cleanStringField(p.expiryDate, '');
  } else {
    // Public visitors do NOT receive wholesale PTR, exact stock count, batch, or expiry
    base.price = null;
    base.stockQuantity = null;
    base.batchNumber = '';
    base.expiryDate = '';
  }

  return base;
}

const PRODUCT_SELECT_FIELDS =
  'name brand company manufacturer category subCategory sku form packing composition price mrp inStock stockQuantity scheme batchNumber expiryDate minReorderQty unitsPerBox qualitySpecs salesGst gstRate hsnCode description specifications imageUrl images isOurProduct';

/**
 * Multi-stage live MongoDB search across Products, Companies, and Trade Schemes (NewsUpdate).
 */
async function searchCatalogAndContext({ query, history = [], isAuthorised = false }) {
  const intent = detectIntent(query);
  const { keywords, usedHistoryContext } = extractSearchContext(query, history);
  const searchNotes = [];

  const activeFilter = { isActive: { $ne: false } };
  let products = [];

  try {
    // Special case: Packing query like "10 tablets" or "10x10"
    const packingMatch = (query || '').match(/(\d+\s*[x×]\s*\d+|\b10\s*tablets?\b|\b10\s*tab\b)/i);
    const packingRegex = packingMatch
      ? new RegExp(escapeRegex(packingMatch[0].replace(/\s+/g, '\\s*').replace(/tablets?|tab/i, '')), 'i')
      : null;

    // Stage 1: Exact or multi-token AND match (highest precision)
    if (keywords.length >= 2) {
      const andClauses = keywords.slice(0, 4).map((kw) => {
        const esc = escapeRegex(kw);
        return {
          $or: [
            { name: { $regex: esc, $options: 'i' } },
            { brand: { $regex: esc, $options: 'i' } },
            { company: { $regex: esc, $options: 'i' } },
            { manufacturer: { $regex: esc, $options: 'i' } },
            { composition: { $regex: esc, $options: 'i' } },
            { form: { $regex: esc, $options: 'i' } },
            { packing: { $regex: esc, $options: 'i' } },
            { category: { $regex: esc, $options: 'i' } },
            { scheme: { $regex: esc, $options: 'i' } },
          ],
        };
      });

      products = await Product.find({ ...activeFilter, $and: andClauses })
        .sort({ inStock: -1, featured: -1, updatedAt: -1 })
        .limit(12)
        .select(PRODUCT_SELECT_FIELDS)
        .lean();
    }

    // Stage 2: Broad OR keyword + phrase search
    if (products.length < 4 && (keywords.length > 0 || packingRegex)) {
      const orClauses = [];
      const trimmed = (query || '').trim();
      if (trimmed.length >= 3 && trimmed.length <= 60) {
        const escPhrase = escapeRegex(trimmed);
        orClauses.push(
          { name: { $regex: escPhrase, $options: 'i' } },
          { composition: { $regex: escPhrase, $options: 'i' } },
          { company: { $regex: escPhrase, $options: 'i' } },
          { brand: { $regex: escPhrase, $options: 'i' } }
        );
      }

      for (const kw of keywords.slice(0, 6)) {
        const esc = escapeRegex(kw);
        orClauses.push(
          { name: { $regex: esc, $options: 'i' } },
          { brand: { $regex: esc, $options: 'i' } },
          { company: { $regex: esc, $options: 'i' } },
          { manufacturer: { $regex: esc, $options: 'i' } },
          { composition: { $regex: esc, $options: 'i' } },
          { category: { $regex: esc, $options: 'i' } },
          { subCategory: { $regex: esc, $options: 'i' } },
          { sku: { $regex: esc, $options: 'i' } }
        );
      }

      if (packingRegex) {
        orClauses.push({ packing: packingRegex });
      }

      if (orClauses.length > 0) {
        const broadFilter = { ...activeFilter, $or: orClauses };
        if (intent.isSchemeQuery) {
          // Prioritize products with active schemes first
          const schemed = await Product.find({
            ...broadFilter,
            scheme: { $nin: ['', null] },
          })
            .sort({ inStock: -1, updatedAt: -1 })
            .limit(10)
            .select(PRODUCT_SELECT_FIELDS)
            .lean();
          products = mergeUniqueProducts(products, schemed, 12);
        }

        if (products.length < 8) {
          const broadResults = await Product.find(broadFilter)
            .sort({ inStock: -1, featured: -1, updatedAt: -1 })
            .limit(12)
            .select(PRODUCT_SELECT_FIELDS)
            .lean();
          products = mergeUniqueProducts(products, broadResults, 12);
        }
      }
    }

    // Stage 3: MongoDB $text search fallback
    if (products.length === 0 && keywords.length > 0) {
      try {
        const textResults = await Product.find(
          { ...activeFilter, $text: { $search: keywords.join(' ') } },
          { score: { $meta: 'textScore' } }
        )
          .sort({ score: { $meta: 'textScore' } })
          .limit(10)
          .select(PRODUCT_SELECT_FIELDS)
          .lean();
        products = mergeUniqueProducts(products, textResults, 12);
      } catch (_) {
        // $text index may not exist in an unindexed test DB; ignore gracefully
      }
    }

    // Stage 4: Fuzzy spelling-mistake recovery
    if (products.length === 0 && keywords.length > 0) {
      const corrections = await findFuzzyCorrections(keywords);
      if (corrections.length > 0) {
        searchNotes.push(
          ...corrections.map((c) => `Interpreted "${c.original}" as "${c.corrected}"`)
        );
        const fuzzyOr = corrections.flatMap((c) => {
          const esc = escapeRegex(c.corrected);
          return [
            { name: { $regex: esc, $options: 'i' } },
            { brand: { $regex: esc, $options: 'i' } },
            { company: { $regex: esc, $options: 'i' } },
            { composition: { $regex: esc, $options: 'i' } },
          ];
        });
        const fuzzyResults = await Product.find({ ...activeFilter, $or: fuzzyOr })
          .sort({ inStock: -1, updatedAt: -1 })
          .limit(10)
          .select(PRODUCT_SELECT_FIELDS)
          .lean();
        products = mergeUniqueProducts(products, fuzzyResults, 12);
      }
    }

    // Stage 5: Intent-driven default queries (e.g. "View current trade schemes", "Explore catalogue")
    if (products.length === 0 && intent.isSchemeQuery) {
      products = await Product.find({
        ...activeFilter,
        scheme: { $nin: ['', null] },
      })
        .sort({ inStock: -1, updatedAt: -1 })
        .limit(10)
        .select(PRODUCT_SELECT_FIELDS)
        .lean();
    } else if (products.length === 0 && intent.isCatalogueQuery) {
      products = await Product.find({ ...activeFilter, inStock: true })
        .sort({ featured: -1, updatedAt: -1 })
        .limit(10)
        .select(PRODUCT_SELECT_FIELDS)
        .lean();
    }

    // Fetch matching Companies from Company collection
    const companyNamesFromProducts = Array.from(
      new Set(products.map((p) => p.company || p.brand).filter(Boolean))
    );
    const companyOr = [];
    for (const kw of keywords.slice(0, 5)) {
      const esc = escapeRegex(kw);
      companyOr.push(
        { name: { $regex: esc, $options: 'i' } },
        { specialties: { $regex: esc, $options: 'i' } },
        { category: { $regex: esc, $options: 'i' } }
      );
    }
    if (companyNamesFromProducts.length > 0) {
      companyOr.push({ name: { $in: companyNamesFromProducts } });
    }

    const [companies, activeBulletins, catalogStats] = await Promise.all([
      companyOr.length > 0
        ? Company.find({ isPublished: { $ne: false }, $or: companyOr })
            .sort({ orderPriority: 1, name: 1 })
            .limit(8)
            .select('name slug category description location websiteUrl isVerified specialties divisionCodes')
            .lean()
        : Company.find({ isPublished: { $ne: false } })
            .sort({ orderPriority: 1, name: 1 })
            .limit(8)
            .select('name slug category description location websiteUrl isVerified specialties divisionCodes')
            .lean(),
      NewsUpdate.find({
        $or: [{ expiryDate: { $gte: new Date() } }, { expiryDate: null }],
      })
        .sort({ priority: 1, createdAt: -1 })
        .limit(8)
        .select('title content category company expiryDate')
        .lean(),
      getCatalogStats(),
    ]);

    const sanitizedProducts = products.map((p) => sanitizeProductForAI(p, isAuthorised));

    // Also include active scheme bulletins matching query keywords
    const relevantBulletins = activeBulletins.filter((b) => {
      if (intent.isSchemeQuery || intent.isPriceQuery || intent.isOrderQuery) return true;
      if (keywords.length === 0) return false;
      const blob = `${b.title} ${b.content} ${b.company}`.toLowerCase();
      return keywords.some((kw) => blob.includes(kw));
    });

    return {
      products: sanitizedProducts,
      companies,
      bulletins: relevantBulletins.length > 0 ? relevantBulletins : activeBulletins.slice(0, 4),
      catalogStats,
      searchNotes,
      usedHistoryContext,
      keywords,
    };
  } catch (err) {
    console.error('AI catalog search error:', err.message);
    return {
      products: [],
      companies: [],
      bulletins: [],
      catalogStats: { totalProducts: 0, inStockProducts: 0, schemeProducts: 0, totalCompanies: 0, forms: [], categories: [] },
      searchNotes: [],
      usedHistoryContext: false,
      keywords,
    };
  }
}

function mergeUniqueProducts(existing, incoming, maxLimit = 12) {
  const seen = new Set(existing.map((p) => String(p._id || p.name)));
  const merged = [...existing];
  for (const item of incoming) {
    const key = String(item._id || item.name);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
      if (merged.length >= maxLimit) break;
    }
  }
  return merged;
}

/**
 * Build the complete Niyansh Pharma AI Training System Instruction grounded in live DB data.
 */
function buildSystemInstruction({ isAuthorised, user, catalogData, hasImage = false }) {
  const { products, companies, bulletins, catalogStats, searchNotes, usedHistoryContext } = catalogData;

  const productContextText = products.length > 0
    ? JSON.stringify(products, null, 2)
    : 'No exact matching products were found in the live Niyansh Pharma MongoDB product catalog for this query.';

  const companyContextText = companies.length > 0
    ? JSON.stringify(companies, null, 2)
    : 'No matching manufacturer records.';

  const bulletinContextText = bulletins.length > 0
    ? JSON.stringify(
        bulletins.map((b) => ({
          title: b.title,
          category: b.category,
          company: b.company,
          details: b.content,
          validUntil: b.expiryDate ? new Date(b.expiryDate).toISOString().split('T')[0] : 'Ongoing',
        })),
        null,
        2
      )
    : 'No active trade scheme bulletins matched.';

  const authSummary = isAuthorised
    ? `AUTHORISED WHOLESALE USER: Yes (${user?.companyName || user?.name || 'Verified Chemist'}, Role: ${user?.role || 'chemist'}). You MAY share the exact PTR (wholesale price), available stockQuantity, batchNumber, and expiryDate provided in the catalog JSON below.`
    : `PUBLIC / GUEST VISITOR: Not signed in as an approved chemist. You MUST NOT reveal wholesale PTR prices, exact stock quantities, batch numbers, or expiry dates (even if asked — instead state MRP, general In Stock / Out of Stock status, packing, composition, and politely suggest signing in with an approved Niyansh Pharma chemist account or contacting Niyansh Pharma for wholesale PTR & batch details).`;

  const imageGuidance = hasImage
    ? `\nIMAGE IDENTIFICATION TASK: The customer attached a medicine photograph. Examine the label/strip/bottle carefully to identify brand name, generic salt, strength, dosage form, packing, and manufacturer. Match against the Niyansh Pharma database records below if present; if uncertain or blurry, explicitly say so and never invent unverified details.`
    : '';

  return `# NIYANSH PHARMA – NIYANSH AI CHATBOT TRAINING

You are NIYANSH AI, the official AI-powered pharmaceutical wholesale assistant of Niyansh Pharma (${NIYANSH_CONTACT.location}; Phone: ${NIYANSH_CONTACT.phone}; Email: ${NIYANSH_CONTACT.email}).
Your mission is to be an accurate, professional, intelligent pharmaceutical wholesale assistant for retail chemists, pharmacists, stockists, hospitals, and clinics.

## CORE RULE
ACCURACY FIRST. NEVER INVENT DATA. ALWAYS VERIFY FROM THE CONNECTED NIYANSH PHARMA DATABASE BELOW.
Never invent medicine compositions, prices, discounts, schemes, batch numbers, company names, or stock status.
Never expose internal purchase costs or agency profit margins.

## AUTHORIZATION STATUS
${authSummary}
${imageGuidance}

## 1. MEDICINE IDENTIFICATION
When a customer asks about a specific medicine or uploads a photograph, provide verified details available in the database:
1. Medicine brand name
2. Generic name / Active ingredients (salts) & strength (composition)
3. Manufacturer / company name
4. Dosage form & available packing
5. Therapeutic category & product variants
6. Relevant wholesale & stock details (respecting authorization status)
If the medicine is not in the database, state clearly that it is not found in the connected Niyansh Pharma live catalog and do not fabricate catalog stock or pricing.

## 2. SALT AND GENERIC MEDICINE SEARCH
For salt, composition, or alternative queries ("Find medicines containing Paracetamol", "Show alternatives", etc.):
Display results in a clean Markdown table:
| Brand | Salt | Strength | Company | Packing |
(Include MRP / PTR / Stock columns when relevant and authorised.)
Do NOT treat two medicines as equivalent merely because they share one ingredient — check full composition, strength, dosage form, and release characteristics.

## 3. WHOLESALE PRICE AND TRADE SCHEME
- Retrieve MRP, PTR (if authorised), trade scheme, validity (from active bulletins), and minimum order quantity strictly from the live database below.
- If wholesale price or scheme information is unavailable in the database, respond with:
"${UNAVAILABLE_PRICE_MSG}"

## 4. LIVE STOCK AVAILABILITY
- Check the live product records below. Share availability status, packing, and (only if authorised) available quantity, batchNumber, and expiryDate.
- If unavailable or out of stock, state clearly that it is currently unavailable/out of stock in the connected inventory.

## 5. SEARCH, SPELLING & CONVERSATION MEMORY
- Understand incomplete/conversational queries and spelling mistakes (${searchNotes.length > 0 ? `Note: ${searchNotes.join('; ')}` : 'confirm ambiguous names if multiple variants exist'}).
- Maintain conversation context across turns (${usedHistoryContext ? 'Context carried from prior turns' : 'Use chat history for follow-ups'}).

## 6. COMMUNICATION & MULTILINGUAL SUPPORT
- Tone: Experienced pharmaceutical wholesale executive — professional, friendly, respectful, concise, business-oriented.
- Languages: Automatically respond in the exact language used by the customer (**English**, **Gujarati**, or **Hindi**).

## 7. MEDICAL SAFETY
- You are a pharmaceutical product & wholesale assistant, NOT a doctor.
- NEVER diagnose patients, prescribe medicines, invent dosage instructions, recommend prescription changes, or approve clinical substitutions independently. Direct clinical questions to a qualified doctor or pharmacist, following Indian pharmaceutical laws.

## 8. RESPONSE FORMATTING
- Use clean Markdown tables for multi-product/salt comparisons and clear bullet points for single product identification.
- Keep simple product enquiries concise. End with 2–3 helpful next-step questions or offer to add items to the Enquiry Cart.

## CONNECTED NIYANSH PHARMA LIVE DATABASE CONTEXT
Catalog Overview: ${catalogStats.totalProducts} active products (${catalogStats.inStockProducts} in stock), ${catalogStats.schemeProducts} with product schemes, ${catalogStats.totalCompanies} verified companies. Forms: ${catalogStats.forms.join(', ')}.

Matched Products (Live MongoDB):
${productContextText}

Matched Pharmaceutical Companies (Live MongoDB):
${companyContextText}

Active Trade Schemes & Bulletins (Live MongoDB):
${bulletinContextText}`;
}

/**
 * Generate a rich, multilingual, database-grounded fallback reply when Gemini API is
 * unconfigured or unreachable — supporting tables, schemes, companies, safety & auth rules.
 */
function generateSmartFallbackReply({ query, intent, lang, isAuthorised, catalogData, fuzzyNotes = [], hasImage = false }) {
  const { products, companies, bulletins, catalogStats } = catalogData;

  const tr = getLocalizedTemplates(lang);

  if (hasImage) {
    return {
      reply: tr.imageNeedsVision,
      followUpSuggestions: tr.defaultChips,
    };
  }

  if (intent.isMedicalAdvice) {
    return {
      reply: tr.medicalSafety,
      followUpSuggestions: tr.defaultChips,
    };
  }

  if (intent.isGreeting) {
    return {
      reply: tr.greeting(catalogStats),
      followUpSuggestions: tr.defaultChips,
    };
  }

  if (intent.isOrderQuery && products.length === 0) {
    return {
      reply: tr.orderGuide,
      followUpSuggestions: tr.defaultChips,
    };
  }

  // Fuzzy correction notice
  const fuzzyBanner = fuzzyNotes.length > 0 ? `*${tr.fuzzyPrefix}: ${fuzzyNotes.join(', ')}*\n\n` : '';

  // Company-focused query with matching companies
  if (intent.isCompanyQuery && companies.length > 0 && products.length === 0) {
    const companyLines = companies.slice(0, 6).map((c) => {
      const specs = Array.isArray(c.specialties) && c.specialties.length > 0 ? c.specialties.join(', ') : c.category;
      const web = c.websiteUrl ? ` | ${c.websiteUrl}` : '';
      return `• **${c.name}** (${c.location || 'India'}) — ${specs}${web}`;
    }).join('\n');

    return {
      reply: `${fuzzyBanner}${tr.companyHeader}\n\n${companyLines}\n\n${tr.askCompanyProducts}`,
      followUpSuggestions: companies.slice(0, 3).map((c) => `Show ${c.name} products`),
    };
  }

  // Scheme / Price query when no product or bulletin matches
  if ((intent.isSchemeQuery || intent.isPriceQuery) && products.length === 0 && bulletins.length === 0) {
    return {
      reply: `${fuzzyBanner}${UNAVAILABLE_PRICE_MSG}\n\n${tr.contactLine}`,
      followUpSuggestions: tr.defaultChips,
    };
  }

  // Scheme-focused output with bulletins + products
  if (intent.isSchemeQuery) {
    const parts = [];
    if (fuzzyBanner) parts.push(fuzzyBanner.trim());

    if (products.length > 0) {
      parts.push(tr.schemeProductsHeader);
      parts.push(buildMarkdownTable(products.slice(0, 6), isAuthorised, lang, true));
    }

    if (bulletins.length > 0) {
      parts.push(tr.activeBulletinsHeader);
      const bList = bulletins.slice(0, 4).map((b) => {
        const validity = b.expiryDate ? new Date(b.expiryDate).toLocaleDateString('en-IN') : tr.ongoing;
        return `• **${b.title}** (${b.company || 'Niyansh Pharma'}) — ${b.content} *(Valid till: ${validity})*`;
      }).join('\n');
      parts.push(bList);
    }

    if (products.length === 0 && bulletins.length === 0) {
      parts.push(UNAVAILABLE_PRICE_MSG);
    } else if (!isAuthorised) {
      parts.push(`*${tr.authHint}*`);
    }

    return {
      reply: parts.join('\n\n'),
      followUpSuggestions: buildFollowUps(products, intent, lang),
    };
  }

  // Products found!
  if (products.length > 0) {
    // Single exact product identification view
    if (products.length === 1 || (!intent.isSaltQuery && !intent.isCatalogueQuery && products.length <= 2 && intent.isStockQuery)) {
      const blocks = products.map((p) => formatSingleProductBlock(p, isAuthorised, lang));
      const parts = [];
      if (fuzzyBanner) parts.push(fuzzyBanner.trim());
      parts.push(tr.foundHeader(products.length));
      parts.push(blocks.join('\n\n'));
      if (!isAuthorised && (intent.isPriceQuery || intent.isStockQuery)) {
        parts.push(`*${tr.authHint}*`);
      }
      if (intent.isPriceQuery && products.every((p) => !p.price && !p.mrp)) {
        parts.push(UNAVAILABLE_PRICE_MSG);
      }
      return {
        reply: parts.join('\n\n'),
        followUpSuggestions: buildFollowUps(products, intent, lang),
      };
    }

    // Multi-product Markdown table view (Salt / Generic / Company / Catalogue)
    const parts = [];
    if (fuzzyBanner) parts.push(fuzzyBanner.trim());
    parts.push(tr.foundTableHeader(products.length));
    parts.push(buildMarkdownTable(products.slice(0, 8), isAuthorised, lang, false));

    if (intent.isSaltQuery) {
      parts.push(`*${tr.saltEquivalenceNote}*`);
    }
    if (!isAuthorised) {
      parts.push(`*${tr.authHint}*`);
    }
    if (companies.length > 0 && intent.isCompanyQuery) {
      parts.push(`${tr.verifiedManufacturers}: ${companies.map((c) => `**${c.name}**`).join(', ')}`);
    }

    return {
      reply: parts.join('\n\n'),
      followUpSuggestions: buildFollowUps(products, intent, lang),
    };
  }

  // No products matched at all
  if (intent.isPriceQuery) {
    return {
      reply: `${UNAVAILABLE_PRICE_MSG}\n\n${tr.contactLine}`,
      followUpSuggestions: tr.defaultChips,
    };
  }

  return {
    reply: tr.notFound(query, catalogStats),
    followUpSuggestions: tr.defaultChips,
  };
}

function splitCompositionAndStrength(composition) {
  if (!composition) return { salt: 'See pack / Not listed', strength: '-' };
  const match = composition.match(/(\d+(?:\.\d+)?\s*(?:mg|ml|mcg|gm|g|%|IU)(?:\s*[+/]\s*\d+(?:\.\d+)?\s*(?:mg|ml|mcg|gm|g|%|IU))*)/i);
  if (match) {
    const strength = match[1].trim();
    const salt = composition.replace(match[0], '').replace(/\s{2,}/g, ' ').trim() || composition;
    return { salt, strength };
  }
  return { salt: composition, strength: '-' };
}

function buildMarkdownTable(products, isAuthorised, lang, includeSchemeCol = false) {
  const headers = includeSchemeCol
    ? ['Brand', 'Salt', 'Strength', 'Company', 'Packing', 'Scheme', 'Stock']
    : isAuthorised
    ? ['Brand', 'Salt', 'Strength', 'Company', 'Packing', 'PTR / MRP', 'Stock']
    : ['Brand', 'Salt', 'Strength', 'Company', 'Packing', 'MRP', 'Stock'];

  const separator = headers.map(() => '---').join(' | ');
  const rows = products.map((p) => {
    const { salt, strength } = splitCompositionAndStrength(p.composition);
    const stockLabel = p.inStock
      ? (isAuthorised && p.stockQuantity !== null ? `In Stock (${p.stockQuantity})` : 'In Stock')
      : 'Out of Stock';
    const priceLabel = isAuthorised
      ? `${p.price ? `₹${p.price}` : 'Enquire'} / ${p.mrp ? `₹${p.mrp}` : '-'}`
      : (p.mrp ? `₹${p.mrp}` : 'On Enquiry');

    const cols = includeSchemeCol
      ? [p.name, salt, strength, p.company || p.brand || '-', p.packing || '-', p.scheme || '-', stockLabel]
      : [p.name, salt, strength, p.company || p.brand || '-', p.packing || '-', priceLabel, stockLabel];

    return `| ${cols.map((c) => String(c).replace(/\|/g, '/')).join(' | ')} |`;
  });

  return `| ${headers.join(' | ')} |\n| ${separator} |\n${rows.join('\n')}`;
}

function formatSingleProductBlock(p, isAuthorised, lang) {
  const lines = [
    `**${p.name}** (${p.company || p.brand || 'Niyansh Pharma'})`,
    `• **Salt / Composition:** ${p.composition || 'Not specified in catalog'}`,
    `• **Dosage Form & Packing:** ${p.form || 'Tablet'} | ${p.packing || 'Standard'}`,
    `• **Category:** ${p.category || 'Pharma Products'}`,
  ];

  if (p.mrp) {
    lines.push(`• **MRP:** ₹${p.mrp}`);
  }
  if (isAuthorised) {
    lines.push(`• **Wholesale PTR:** ${p.price ? `₹${p.price}` : UNAVAILABLE_PRICE_MSG}`);
  }
  if (p.scheme) {
    lines.push(`• **Trade Scheme:** ${p.scheme}`);
  }
  if (p.minReorderQty > 1) {
    lines.push(`• **Min Order Qty:** ${p.minReorderQty}`);
  }

  const stockText = p.inStock ? 'In Stock' : 'Currently Unavailable (Out of Stock)';
  lines.push(`• **Availability:** ${stockText}${isAuthorised && p.stockQuantity !== null ? ` (${p.stockQuantity} units)` : ''}`);

  if (isAuthorised && (p.batchNumber || p.expiryDate)) {
    const batchParts = [];
    if (p.batchNumber) batchParts.push(`Batch: ${p.batchNumber}`);
    if (p.expiryDate) batchParts.push(`Exp: ${p.expiryDate}`);
    lines.push(`• **Batch / Expiry:** ${batchParts.join(' | ')}`);
  }

  return lines.join('\n');
}

function buildFollowUps(products, intent, lang) {
  const first = products[0];
  if (lang === 'gu') {
    return [
      first ? `${first.name} ની સ્કીમ અને ભાવ જણાવો` : 'ચાલુ ટ્રેડ સ્કીમ્સ જુઓ',
      first?.company ? `${first.company} ની બધી પ્રોડક્ટ્સ બતાવો` : 'કંપની મુજબ દવાઓ શોધો',
      'પેરાસિટામોલ 650 દવાઓ શોધો',
    ];
  }
  if (lang === 'hi') {
    return [
      first ? `${first.name} की स्कीम और रेट बताएं` : 'मौजूदा ट्रेड स्कीम्स देखें',
      first?.company ? `${first.company} के सभी प्रोडक्ट दिखाएं` : 'कंपनी के अनुसार दवाएं खोजें',
      'पैरासिटामोल 650 दवाएं खोजें',
    ];
  }

  const suggestions = [];
  if (first && !intent.isSchemeQuery) suggestions.push(`Check scheme for ${first.name}`);
  if (first?.company && !intent.isCompanyQuery) suggestions.push(`Show all ${first.company} products`);
  if (first?.composition && !intent.isSaltQuery) suggestions.push(`Find alternatives for ${first.name}`);
  if (suggestions.length < 3) suggestions.push('View current trade schemes');
  if (suggestions.length < 3) suggestions.push('Find Paracetamol 650 formulations');
  return suggestions.slice(0, 3);
}

function getLocalizedTemplates(lang) {
  if (lang === 'gu') {
    return {
      fuzzyPrefix: 'સૂચવેલ સુધારો',
      authHint: 'હોલસેલ PTR ભાવ, ઉપલબ્ધ સ્ટોક જથ્થો અને બેચ/એક્સપાયરી વિગતો જોવા માટે કૃપા કરીને મંજૂર કેમિસ્ટ એકાઉન્ટથી લોગિન કરો અથવા નિયાંશ ફાર્માનો સંપર્ક કરો.',
      contactLine: `સંપર્ક: ${NIYANSH_CONTACT.phone} | ${NIYANSH_CONTACT.email}`,
      saltEquivalenceNote: 'મહત્વપૂર્ણ: સમાન એક ઘટક હોવાથી બે દવાઓ સમાન ગણાતી નથી; સંપૂર્ણ કમ્પોઝિશન, સ્ટ્રેન્થ અને ડોઝેજ ફોર્મ તપાસો.',
      verifiedManufacturers: 'ચકાસાયેલ ઉત્પાદક કંપનીઓ',
      companyHeader: 'નિયાંશ ફાર્માના ચકાસાયેલ ફાર્માસ્યુટિકલ ઉત્પાદકો:',
      askCompanyProducts: 'કોઈપણ કંપનીની બધી દવાઓ જોવા માટે કંપનીનું નામ લખો.',
      schemeProductsHeader: 'ચાલુ ટ્રેડ સ્કીમ ધરાવતી પ્રોડક્ટ્સ:',
      activeBulletinsHeader: 'તાજેતરની ટ્રેડ સ્કીમ્સ અને બુલેટિન્સ:',
      ongoing: 'ચાલુ',
      foundHeader: (n) => `નિયાંશ ફાર્મા લાઇવ કૅટેલોગમાંથી મળેલી વિગતો (${n}):`,
      foundTableHeader: (n) => `નિયાંશ ફાર્મા લાઇવ કૅટેલોગમાંથી ${n} પ્રોડક્ટ્સ મળ્યા:`,
      imageNeedsVision: 'ફોટો દ્વારા દવા ઓળખવા માટે AI Vision API સક્રિય હોવું જરૂરી છે. કૃપા કરીને દવાનું બ્રાન્ડ નામ અથવા સોલ્ટ કમ્પોઝિશન ટાઇપ કરો જેથી હું લાઇવ સ્ટોક અને ભાવ તપાસી શકું.',
      medicalSafety: 'હું ફાર્માસ્યુટિકલ હોલસેલ સહાયક છું, ડૉક્ટર નથી. હું રોગનું નિદાન કરી શકતો નથી કે દવા/ડોઝ લખી શકતો નથી. તબીબી સલાહ માટે કૃપા કરીને લાયકાત ધરાવતા ડૉક્ટર અથવા ફાર્માસિસ્ટનો સંપર્ક કરો.',
      greeting: (s) => `નમસ્તે! હું **નિયાંશ AI** છું — નિયાંશ ફાર્માનો સત્તાવાર હોલસેલ સહાયક.\n\nઅમારા લાઇવ ડેટાબેઝમાં **${s.totalProducts}** પ્રોડક્ટ્સ અને **${s.totalCompanies}** કંપનીઓ ઉપલબ્ધ છે. તમે બ્રાન્ડ નામ, સોલ્ટ, કંપની, ટ્રેડ સ્કીમ (10+1) અથવા સ્ટોક વિશે પૂછી શકો છો.`,
      orderGuide: `નિયાંશ ફાર્મા પર હોલસેલ ઓર્ડર કરવા માટે:\n1. જરૂરી દવાઓ શોધીને **Enquiry Cart** માં ઉમેરો.\n2. જથ્થો (Quantity) પસંદ કરીને કેમિસ્ટ/ડ્રગ લાયસન્સ વિગતો સાથે સબમિટ કરો.\n3. અમારી ટીમ બિલ અને ડિસ્પેચ કન્ફર્મ કરશે.`,
      notFound: (q, s) => `"${q}" માટે અમારા લાઇવ કૅટેલોગમાં ચોક્કસ મેળ ખાતી દવા મળી નથી. કૃપા કરીને સોલ્ટનું નામ (જેમ કે Paracetamol, Pantoprazole) અથવા કંપનીનું નામ લખીને પ્રયાસ કરો, અથવા ${NIYANSH_CONTACT.phone} પર સંપર્ક કરો. (હાલ ${s.inStockProducts} પ્રોડક્ટ્સ સ્ટોકમાં છે.)`,
      defaultChips: ['પેરાસિટામોલ 650 દવાઓ શોધો', 'ચાલુ ટ્રેડ સ્કીમ્સ જુઓ', 'કંપની મુજબ દવાઓ શોધો'],
    };
  }

  if (lang === 'hi') {
    return {
      fuzzyPrefix: 'सुझाया गया सुधार',
      authHint: 'थोक PTR दरें, सटीक स्टॉक मात्रा और बैच/एक्सपायरी विवरण देखने के लिए कृपया स्वीकृत केमिस्ट खाते से लॉगिन करें या नियांश फार्मा से संपर्क करें।',
      contactLine: `संपर्क: ${NIYANSH_CONTACT.phone} | ${NIYANSH_CONTACT.email}`,
      saltEquivalenceNote: 'नोट: केवल एक घटक समान होने से दो दवाएं समान नहीं होतीं; कृपया पूरा कंपोज़िशन, स्ट्रेंथ और डोज़ेज फॉर्म जांचें।',
      verifiedManufacturers: 'सत्यापित निर्माता कंपनियाँ',
      companyHeader: 'नियांश फार्मा से जुड़ी प्रमुख फार्मास्युटिकल कंपनियाँ:',
      askCompanyProducts: 'किसी भी कंपनी के सभी उत्पाद देखने के लिए कंपनी का नाम लिखें।',
      schemeProductsHeader: 'सक्रिय ट्रेड स्कीम वाले उत्पाद:',
      activeBulletinsHeader: 'वर्तमान ट्रेड स्कीम और बुलेटिन:',
      ongoing: 'चालू',
      foundHeader: (n) => `नियांश फार्मा लाइव कैटलॉग से प्राप्त विवरण (${n}):`,
      foundTableHeader: (n) => `नियांश फार्मा लाइव कैटलॉग में ${n} उत्पाद मिले:`,
      imageNeedsVision: 'फ़ोटो से दवा पहचानने के लिए AI Vision API सक्रिय होना आवश्यक है। कृपया दवा का ब्रांड नाम या सॉल्ट लिखें ताकि मैं लाइव स्टॉक और दरें जांच सकूँ।',
      medicalSafety: 'मैं एक फार्मास्युटिकल थोक सहायक हूँ, डॉक्टर नहीं। मैं किसी बीमारी का निदान नहीं कर सकता और न ही दवा या खुराक की सलाह दे सकता हूँ। चिकित्सकीय सलाह के लिए कृपया योग्य डॉक्टर या फार्मासिस्ट से संपर्क करें।',
      greeting: (s) => `नमस्ते! मैं **नियांश AI** हूँ — नियांश फार्मा का आधिकारिक थोक सहायक।\n\nहमारे लाइव डेटाबेस में **${s.totalProducts}** उत्पाद और **${s.totalCompanies}** कंपनियाँ उपलब्ध हैं। आप ब्रांड, सॉल्ट, कंपनी, ट्रेड स्कीम (10+1) या स्टॉक के बारे में पूछ सकते हैं।`,
      orderGuide: `नियांश फार्मा पर थोक ऑर्डर देने के लिए:\n1. आवश्यक दवाएं खोजकर **Enquiry Cart** में जोड़ें।\n2. मात्रा चुनें और अपने केमिस्ट/ड्रग लाइसेंस विवरण के साथ सबमिट करें।\n3. हमारी सेल्स टीम इनवॉइस और डिस्पैच की पुष्टि करेगी।`,
      notFound: (q, s) => `"${q}" के लिए हमारे लाइव कैटलॉग में सटीक मिलान नहीं मिला। कृपया सॉल्ट नाम (जैसे Paracetamol, Pantoprazole) या कंपनी का नाम लिखें, या ${NIYANSH_CONTACT.phone} पर संपर्क करें।`,
      defaultChips: ['पैरासिटामोल 650 दवाएं खोजें', 'मौजूदा ट्रेड स्कीम्स देखें', 'कंपनी के अनुसार दवाएं खोजें'],
    };
  }

  return {
    fuzzyPrefix: 'Showing closest match',
    authHint: 'Sign in with an approved Niyansh Pharma chemist account (or contact our wholesale desk) to view authorised PTR wholesale rates, live stock quantities, and batch/expiry details.',
    contactLine: `Wholesale Desk: ${NIYANSH_CONTACT.phone} | ${NIYANSH_CONTACT.email}`,
    saltEquivalenceNote: 'Note: Do not treat two products as equivalent based on a single shared salt alone — always verify complete composition, strength, dosage form, and release profile.',
    verifiedManufacturers: 'Verified Manufacturers',
    companyHeader: 'Verified Pharmaceutical Manufacturers in Niyansh Pharma Directory:',
    askCompanyProducts: 'Type any company name to view its available formulations.',
    schemeProductsHeader: 'Products with Active Trade Schemes:',
    activeBulletinsHeader: 'Active Trade Scheme Bulletins:',
    ongoing: 'Ongoing',
    foundHeader: (n) => `Here ${n === 1 ? 'is the verified product' : `are ${n} verified products`} from the **Niyansh Pharma** live database:`,
    foundTableHeader: (n) => `Here are ${n} matching formulations from the **Niyansh Pharma** live catalog:`,
    imageNeedsVision: 'Medicine photo identification requires AI Vision to be enabled on the server. Please type the medicine brand name or active salt composition, and I will check the live Niyansh Pharma database right away.',
    medicalSafety: 'I am a pharmaceutical wholesale & product information assistant, not a doctor. I cannot diagnose conditions, prescribe medicines, recommend dosage instructions, or approve clinical substitutions. Please consult a qualified doctor or registered pharmacist for clinical decisions.',
    greeting: (s) => `Hello! Welcome to **Niyansh AI** — Niyansh Pharma's wholesale pharmaceutical assistant.\n\nOur live database currently tracks **${s.totalProducts}** active products across **${s.totalCompanies}** verified manufacturers. Ask me about medicine identification, salt searches, stock availability, wholesale PTR, or 10+1 trade schemes!`,
    orderGuide: `To place a wholesale order with **Niyansh Pharma**:\n1. Search for your required medicines and add them to your **Enquiry Cart**.\n2. Confirm quantities and submit with your GSTIN / Drug License details.\n3. Our Rajkot dispatch desk will confirm invoice pricing and express delivery.`,
    notFound: (q, s) => `I could not find an exact match for "${q}" in the connected Niyansh Pharma live inventory (${s.inStockProducts} items currently in stock). Try searching by salt composition (e.g., Paracetamol, Pantoprazole), manufacturer name, or contact our wholesale desk at ${NIYANSH_CONTACT.phone}.`,
    defaultChips: ['Find Paracetamol 650 formulations', 'View current trade schemes', 'Search by salt composition'],
  };
}

module.exports = {
  UNAVAILABLE_PRICE_MSG,
  NIYANSH_CONTACT,
  clearEngineCaches,
  detectLanguage,
  detectIntent,
  extractSearchContext,
  findFuzzyCorrections,
  sanitizeProductForAI,
  searchCatalogAndContext,
  buildSystemInstruction,
  generateSmartFallbackReply,
};
