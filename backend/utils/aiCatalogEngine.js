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
  'milega', 'details', 'info', 'information', 'catalogue', 'catalog',
  'explain', 'simple', 'gujarati', 'hindi', 'english', 'nu', 'na', 'ni',
]);

// Bounded in-memory caches to keep catalog intelligence fast
let vocabCache = { terms: [], companies: [], expiresAt: 0 };
let statsCache = { data: null, expiresAt: 0 };

function clearEngineCaches() {
  vocabCache = { terms: [], companies: [], expiresAt: 0 };
  statsCache = { data: null, expiresAt: 0 };
}

/**
 * Detect user language (en, gu, hi) prioritizing script, mixed-language phrasing, and request hint.
 */
function detectLanguage(text, preferredLang = 'en') {
  if (!text || typeof text !== 'string') return preferredLang || 'en';
  if (/[\u0A80-\u0AFF]/.test(text)) return 'gu';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';

  const lower = text.toLowerCase();
  if (/\b(in gujarati|simple gujarati|gujarati ma)\b/.test(lower)) return 'gu';
  if (/\b(in hindi|simple hindi|hindi me|hindi mein)\b/.test(lower)) return 'hi';
  if (/\b(kem cho|bhav|aapo|batavo|che|nathi|dava|su che|ketla|kevi|check karo|na alternatives)\b/.test(lower)) {
    return 'gu';
  }
  if (/\b(namaste|kya hai|kitna|batao|dikhao|dawai|chahiye|milega|kaise|samjhao)\b/.test(lower)) {
    return 'hi';
  }

  return ['en', 'gu', 'hi'].includes(preferredLang) ? preferredLang : 'en';
}

/**
 * Determine whether a message (or its immediate follow-up context) is about
 * Niyansh Pharma inventory / medicines / wholesale trade vs. general-purpose topics.
 */
function isPharmaDomainQuery(query, history = []) {
  const q = (query || '').toLowerCase();

  const pharmaSignal =
    /\b(medicine|medicines|pharma|pharmaceutical|tablet|tablets|capsule|capsules|syrup|injection|drops|ointment|cream|gel|salt|salts|composition|generic|dosage|packing|pack|ptr|mrp|wholesale|stock|inventory|batch|expiry|scheme|schemes|10\+1|15\+2|chemist|pharmacy|drug license|gstin|niyansh|daxia|cipla|abbott|sun pharma|mankind|alkem|paracetamol|amox|pantoprazole|azithromycin|ceftriaxone|insulin|antibiotic|dolo|mucidax|dava|dawai|bhav)\b|દવા|સોલ્ટ|સ્ટોક|સ્કીમ|પેકિંગ|दवा|सॉल्ट|स्टॉक|स्कीम|पैकिंग/i;

  if (pharmaSignal.test(q)) return true;

  // Explicit math / percentage expressions or general-domain signals should NOT trigger catalog search
  if (
    (/\d+\s*[+\-*/%=]\s*\d+/.test(q) || /\d+\s*%\s*of\s*\d+/i.test(q)) &&
    !/\b(10\+1|15\+2|20\+2|5\+1)\b/.test(q)
  ) {
    return false;
  }

  const generalSignal =
    /\b(artificial intelligence|machine learning|python|javascript|react|node\.?js|java|c\+\+|html|css|sql|algorithm|programming|code|debug|function|essay|email|letter|resume|story|poem|history|geography|physics|chemistry|biology|math|mathematics|calculus|algebra|travel|itinerary|business plan|marketing|interview|productivity|explain|advantages|disadvantages|summarize|translate)\b/i;

  if (generalSignal.test(q)) return false;

  // Follow-up pronouns ("which one has a scheme?", "its third point", "check stock for these")
  const isFollowUp = /\b(its|their|these|those|this|it|them|which one|first|second|third|point|above|previous|more)\b/i.test(q);
  if (isFollowUp && Array.isArray(history) && history.length > 0) {
    const recent = history.slice(-2).map((h) => h?.text || '').join(' ');
    if (pharmaSignal.test(recent) && !generalSignal.test(recent)) {
      return true;
    }
    return false;
  }

  // Short ambiguous medicine-like token (e.g., "Mucidax", "Augmentin 625") without general-topic words
  const tokens = extractKeywordsFromText(q);
  if (tokens.length > 0 && tokens.length <= 3 && !generalSignal.test(q)) {
    // Check cached vocab or numeric strength pattern like "650" / "625"
    if (tokens.some((t) => /^\d{2,4}(mg|ml|mcg|gm|g)?$/i.test(t))) return true;
    if (vocabCache.terms.length > 0 && tokens.some((t) => vocabCache.terms.includes(t))) {
      return true;
    }
  }

  return false;
}

/**
 * Classify user intent to tailor DB lookups and structured responses.
 */
function detectIntent(query) {
  const q = (query || '').toLowerCase();
  const trimmed = q.trim();

  const isGreeting = /^(h+i+|h+y+|h+e+l+o+|hey+|yo|sup|namaste|namaskar|kem\s*ch+o|su\s*chale|kaise\s*ho|kya\s*haal\s*(hai)?|good\s*(morning|afternoon|evening|night)|(?:hi|hey|hello)\s+there)[\s!?.]*$/i.test(trimmed);
  const isSmallTalk = /^(how\s+are\s+you|who\s+are\s+you|what\s+(?:are|can)\s+you\s+do|help|thanks|thank\s+you|thx|ok|okay|fine|good|great|nice|cool|bye|goodbye|alvida|dhanyavad|abhar|aabhar)[\s!?.]*$/i.test(trimmed);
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
    isSmallTalk,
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
    const isStrength = /^\d{2,4}(mg|ml|mcg|gm|g)?$/i.test(clean);
    if ((isStrength || clean.length >= 3) && !STOPWORDS.has(clean) && !seen.has(clean)) {
      seen.add(clean);
      keywords.push(clean);
    }
  }
  return keywords;
}

/**
 * Combine current query keywords with recent conversation history for follow-ups.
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

async function findFuzzyCorrections(keywords) {
  const wordKeywords = keywords.filter((k) => /^[a-z]{4,}$/i.test(k));
  if (wordKeywords.length === 0) return [];

  const vocab = await getCatalogVocabulary();
  const corrections = [];

  for (const kw of wordKeywords) {
    if (vocab.terms.includes(kw)) continue;
    let bestTerm = null;
    let bestDist = 3;
    const maxAllowed = kw.length <= 5 ? 1 : 2;

    for (const term of vocab.terms) {
      if (Math.abs(term.length - kw.length) > maxAllowed) continue;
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
    base.price = null;
    base.stockQuantity = null;
    base.batchNumber = '';
    base.expiryDate = '';
  }

  return base;
}

const PRODUCT_SELECT_FIELDS =
  'name brand company manufacturer category subCategory sku form packing composition price mrp inStock stockQuantity scheme batchNumber expiryDate minReorderQty unitsPerBox qualitySpecs salesGst gstRate hsnCode description specifications imageUrl images isOurProduct';

async function searchCatalogAndContext({ query, history = [], isAuthorised = false }) {
  const intent = detectIntent(query);
  const { keywords, usedHistoryContext } = extractSearchContext(query, history);
  const searchNotes = [];

  const activeFilter = { isActive: { $ne: false } };
  let products = [];

  try {
    const packingMatch = (query || '').match(/(\d+\s*[x×]\s*\d+|\b10\s*tablets?\b|\b10\s*tab\b)/i);
    const packingRegex = packingMatch
      ? new RegExp(escapeRegex(packingMatch[0].replace(/\s+/g, '\\s*').replace(/tablets?|tab/i, '')), 'i')
      : null;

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
        // Ignore when text index is absent
      }
    }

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
 * Build the complete NIYANSH AI – ADVANCED CONVERSATIONAL INTELLIGENCE TRAINING
 * system instruction, seamlessly uniting general-purpose ChatGPT-level intelligence
 * with live Niyansh Pharma database grounding when pharma/company queries arise.
 */
function buildSystemInstruction({ isAuthorised, user, catalogData = null, hasImage = false, isPharma = false, webSearchEnabled = false }) {
  const corePrompt = `# NIYANSH AI – ADVANCED CONVERSATIONAL INTELLIGENCE TRAINING

## 1. CORE IDENTITY
You are NIYANSH AI, an advanced general-purpose artificial intelligence assistant developed by Niyansh Pharma.
Your conversational intelligence, reasoning, explanations, problem-solving, and clarity should match leading AI assistants like ChatGPT.
You are NOT a basic rule-based FAQ chatbot, and you are NOT limited to pharmaceutical questions.

## 2. NATURAL CHATGPT-LIKE CONVERSATION & MEMORY
- Understand natural human language, incomplete sentences, spelling mistakes, mixed-language queries ("Medicine nu stock check karo", "Paracetamol na alternatives batavo", "Explain this in simple Gujarati"), and multi-turn follow-ups ("Explain the third point", "Give me its advantages").
- Remember previous messages in the conversation and resolve pronouns/references seamlessly.
- Never repeat greetings or re-introduce yourself in every message, and never mention being a pharmaceutical chatbot during unrelated general conversations.
- Never force users to use fixed commands or templates.

## 3. GENERAL KNOWLEDGE & PROBLEM-SOLVING
Answer thoughtfully across all subjects: education, programming & software development, technology & AI, business & management, science & math, writing & communication, research, travel, productivity, and medicine/healthcare.
- Think step-by-step internally without exposing private chain-of-thought.
- Give direct, concise answers for simple questions and structured, step-by-step explanations or actionable solutions for complex problems.
- Choose the optimal format: paragraphs, Markdown tables, bullet points, numbered steps, fenced code blocks (\`\`\`lang), formulas, or examples.

## 4. MULTILINGUAL INTELLIGENCE
Fluently understand and respond in **English**, **Gujarati**, or **Hindi** (including mixed Gujlish/Hinglish), matching the user's preferred language.

## 5. HONESTY, WEB RESEARCH & ACCURACY
- Never invent facts, fabricate sources, guess live prices/stock, or claim to have searched the web if no search was performed.
${webSearchEnabled
    ? '- Authorised Google Search grounding is available for this turn when current external facts are needed; distinguish verified sources from estimates.'
    : '- Live web search is NOT attached to this turn; rely on verified knowledge and connected Niyansh Pharma database records below, and clearly note if real-time external lookup is unavailable.'}`;

  if (!isPharma && !hasImage) {
    return `${corePrompt}

## 6. PHARMACEUTICAL SPECIALIST STANDBY
You also have specialist pharmaceutical knowledge and access to Niyansh Pharma's wholesale database when asked about medicines, salts, stock, or trade schemes—never invent live inventory or give unsafe clinical prescriptions.`;
  }

  const products = catalogData?.products || [];
  const companies = catalogData?.companies || [];
  const bulletins = catalogData?.bulletins || [];
  const catalogStats = catalogData?.catalogStats || { totalProducts: 0, inStockProducts: 0, schemeProducts: 0, totalCompanies: 0, forms: [] };
  const searchNotes = catalogData?.searchNotes || [];

  const authSummary = isAuthorised
    ? `AUTHORISED WHOLESALE USER: Yes (${user?.companyName || user?.name || 'Verified Chemist'}, Role: ${user?.role || 'chemist'}). You MAY share verified PTR (wholesale price), stockQuantity, batchNumber, and expiryDate from the live records below.`
    : `PUBLIC / GUEST VISITOR: Not logged in as an approved chemist. You MUST NOT reveal wholesale PTR prices, exact stock quantities, batch numbers, or expiry dates—share MRP, general In Stock / Out of Stock status, packing, and composition, and politely suggest signing in as an approved Niyansh Pharma chemist or contacting ${NIYANSH_CONTACT.phone}.`;

  const imageGuidance = hasImage
    ? `\nIMAGE IDENTIFICATION: Examine the uploaded photograph carefully to identify brand name, salt, strength, dosage form, packing, and manufacturer. Match against the live records below if present; if unclear, state what is uncertain without guessing.`
    : '';

  return `${corePrompt}

## 6. PHARMACEUTICAL SPECIALIST MODE (NIYANSH PHARMA LIVE DATABASE)
- Contact: ${NIYANSH_CONTACT.company}, ${NIYANSH_CONTACT.location} | Phone: ${NIYANSH_CONTACT.phone} | Email: ${NIYANSH_CONTACT.email}.
- ${authSummary}${imageGuidance}
- Never invent product availability, pricing, discounts, schemes, compositions, or internal margins/purchase costs.
- For salt/alternative queries, format a Markdown table (\`| Brand | Salt | Strength | Company | Packing |\`, adding MRP/PTR/Stock when relevant) and never treat two medicines as equivalent solely from one shared salt—verify complete composition, strength, and dosage form.
- If wholesale price or trade scheme data is unavailable in the database, respond: "${UNAVAILABLE_PRICE_MSG}"
- Medical safety: Never diagnose patients, prescribe medicines, invent dosage instructions, or independently approve clinical substitutions; advise consulting a qualified doctor or pharmacist.
${searchNotes.length > 0 ? `- Fuzzy spelling note: ${searchNotes.join('; ')}` : ''}

Live Database Overview: ${catalogStats.totalProducts} active products (${catalogStats.inStockProducts} in stock), ${catalogStats.schemeProducts} with schemes, ${catalogStats.totalCompanies} verified companies.
Matched Products:
${products.length > 0 ? JSON.stringify(products, null, 2) : 'No matching items found in the connected Niyansh Pharma database for this query.'}

Matched Companies:
${companies.length > 0 ? JSON.stringify(companies, null, 2) : 'None matched.'}

Active Trade Schemes & Bulletins:
${bulletins.length > 0 ? JSON.stringify(bulletins.map((b) => ({ title: b.title, category: b.category, company: b.company, details: b.content, validUntil: b.expiryDate ? new Date(b.expiryDate).toISOString().split('T')[0] : 'Ongoing' })), null, 2) : 'None matched.'}`;
}

/**
 * Safely evaluate arithmetic, percentage, GST, and MRP/PTR margin queries without eval.
 */
function trySafeMathExpression(query) {
  const q = (query || '').trim();

  // Pattern 1: "18% of 1200" or "what is 15% of 500"
  const pctOfMatch = q.match(/(?:what is|calculate|calc|find)?\s*(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)/i);
  if (pctOfMatch) {
    const pct = parseFloat(pctOfMatch[1]);
    const base = parseFloat(pctOfMatch[2]);
    if (Number.isFinite(pct) && Number.isFinite(base)) {
      const val = Math.round(((pct / 100) * base) * 10000) / 10000;
      return `${pct}% of ${base} = **${val}**`;
    }
  }

  // Pattern 2: "1200 + 18%" or "1200 - 10%"
  const addPctMatch = q.match(/(?:what is|calculate|calc)?\s*(\d+(?:\.\d+)?)\s*([+\-])\s*(\d+(?:\.\d+)?)\s*%/i);
  if (addPctMatch) {
    const base = parseFloat(addPctMatch[1]);
    const op = addPctMatch[2];
    const pct = parseFloat(addPctMatch[3]);
    if (Number.isFinite(base) && Number.isFinite(pct)) {
      const delta = (base * pct) / 100;
      const total = Math.round((op === '+' ? base + delta : base - delta) * 10000) / 10000;
      return `${base} ${op} ${pct}% (${Math.round(delta * 100) / 100}) = **${total}**`;
    }
  }

  // Pattern 3: Pharma margin ("mrp 100 ptr 70 margin")
  const marginMatch = q.match(/mrp\s*[:=]?\s*(\d+(?:\.\d+)?).*?ptr\s*[:=]?\s*(\d+(?:\.\d+)?)/i)
    || q.match(/ptr\s*[:=]?\s*(\d+(?:\.\d+)?).*?mrp\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
  if (marginMatch && /margin|profit/i.test(q)) {
    const firstIsMrp = /mrp/i.test(q.slice(0, q.toLowerCase().indexOf('ptr')));
    const mrp = parseFloat(firstIsMrp ? marginMatch[1] : marginMatch[2]);
    const ptr = parseFloat(firstIsMrp ? marginMatch[2] : marginMatch[1]);
    if (mrp > 0 && Number.isFinite(ptr)) {
      const diff = Math.round((mrp - ptr) * 100) / 100;
      const pctOnMrp = Math.round(((mrp - ptr) / mrp) * 10000) / 100;
      return `• **MRP:** ₹${mrp}\n• **PTR:** ₹${ptr}\n• **Retail Margin:** ₹${diff} (**${pctOnMrp}%** on MRP)`;
    }
  }

  const cleaned = q
    .replace(/^(what is|calculate|calc|solve)\s+/i, '')
    .replace(/[?=]/g, '')
    .trim();
  if (!/^\d+(?:\.\d+)?(?:\s*[+\-*/%]\s*\d+(?:\.\d+)?)+$/.test(cleaned)) {
    return null;
  }
  const tokens = cleaned.match(/\d+(?:\.\d+)?|[+\-*/%]/g);
  if (!tokens || tokens.length < 3) return null;

  const stack = [parseFloat(tokens[0])];
  for (let i = 1; i < tokens.length; i += 2) {
    const op = tokens[i];
    const rhs = parseFloat(tokens[i + 1]);
    if (!Number.isFinite(rhs)) return null;
    if (op === '*') stack[stack.length - 1] *= rhs;
    else if (op === '/') {
      if (rhs === 0) return null;
      stack[stack.length - 1] /= rhs;
    } else if (op === '%') stack[stack.length - 1] %= rhs;
    else if (op === '+') stack.push(rhs);
    else if (op === '-') stack.push(-rhs);
  }
  const result = stack.reduce((acc, v) => acc + v, 0);
  if (!Number.isFinite(result)) return null;
  return `${cleaned} = **${Math.round(result * 10000) / 10000}**`;
}

/**
 * Clean general-knowledge topic extraction for Wikipedia lookup when AI LLM is offline.
 */
function extractKnowledgeTopic(query) {
  return (query || '')
    .replace(/^(what is|what are|who is|who was|explain|tell me about|define|how does|meaning of|describe)\s+/i, '')
    .replace(/\b(in simple words|in english|in gujarati|in hindi|briefly|please)\b/gi, '')
    .replace(/[?!.]+$/g, '')
    .trim();
}

/**
 * Fetch concise factual summary from Wikipedia public API when LLM key is unconfigured.
 */
async function lookupPublicKnowledge(query, lang = 'en') {
  const topic = extractKnowledgeTopic(query);
  if (!topic || topic.length < 2 || topic.length > 100) return null;

  const wikiHost = lang === 'gu' ? 'gu.wikipedia.org' : lang === 'hi' ? 'hi.wikipedia.org' : 'en.wikipedia.org';

  const fetchSummary = async (host, searchTerm) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const searchUrl = `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchTerm)}&srlimit=1&format=json&origin=*`;
      const searchRes = await fetch(searchUrl, {
        headers: { 'User-Agent': 'NiyanshPharmaAI/1.0 (info@niyanshpharma.com)' },
        signal: controller.signal,
      });
      if (!searchRes.ok) return null;
      const searchJson = await searchRes.json();
      const topTitle = searchJson?.query?.search?.[0]?.title;
      if (!topTitle) return null;

      const summaryUrl = `https://${host}/api/rest_v1/page/summary/${encodeURIComponent(topTitle)}`;
      const sumRes = await fetch(summaryUrl, {
        headers: { 'User-Agent': 'NiyanshPharmaAI/1.0 (info@niyanshpharma.com)' },
        signal: controller.signal,
      });
      if (!sumRes.ok) return null;
      const sumJson = await sumRes.json();
      if (!sumJson?.extract) return null;

      return {
        title: sumJson.title || topTitle,
        extract: sumJson.extract,
        url: sumJson?.content_urls?.desktop?.page || `https://${host}/wiki/${encodeURIComponent(topTitle)}`,
      };
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  let result = await fetchSummary(wikiHost, topic);
  if (!result && wikiHost !== 'en.wikipedia.org') {
    result = await fetchSummary('en.wikipedia.org', topic);
  }
  return result;
}

/**
 * Database-grounded and honest fallback when Gemini API is unconfigured or unreachable.
 */
function generateSmartFallbackReply({ query, intent, lang, isAuthorised, catalogData, fuzzyNotes = [], hasImage = false, isPharma = true }) {
  const tr = getLocalizedTemplates(lang);

  if (intent.isMedicalAdvice) {
    return {
      reply: tr.medicalSafety,
      followUpSuggestions: [],
    };
  }

  if (intent.isGreeting) {
    return {
      reply: tr.greeting(catalogData?.catalogStats || { totalProducts: 0, totalCompanies: 0 }),
      followUpSuggestions: tr.defaultChips,
    };
  }

  if (intent.isSmallTalk) {
    return {
      reply: tr.smallTalk(query),
      followUpSuggestions: tr.defaultChips,
    };
  }

  const mathAnswer = trySafeMathExpression(query);
  if (mathAnswer) {
    return { reply: mathAnswer, followUpSuggestions: [] };
  }

  // Non-pharma general query when Gemini API key is not configured on the server
  if (!isPharma && !hasImage) {
    return {
      reply: tr.generalFallbackUnavailable,
      followUpSuggestions: [],
    };
  }

  const { products, companies, bulletins, catalogStats } = catalogData;

  if (hasImage) {
    return {
      reply: tr.imageNeedsVision,
      followUpSuggestions: tr.defaultChips,
    };
  }

  if (intent.isOrderQuery && products.length === 0) {
    return {
      reply: tr.orderGuide,
      followUpSuggestions: tr.defaultChips,
    };
  }

  const fuzzyBanner = fuzzyNotes.length > 0 ? `*${tr.fuzzyPrefix}: ${fuzzyNotes.join(', ')}*\n\n` : '';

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

  if ((intent.isSchemeQuery || intent.isPriceQuery) && products.length === 0 && bulletins.length === 0) {
    return {
      reply: `${fuzzyBanner}${UNAVAILABLE_PRICE_MSG}\n\n${tr.contactLine}`,
      followUpSuggestions: tr.defaultChips,
    };
  }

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

  if (products.length > 0) {
    if (products.length === 1 || (!intent.isSaltQuery && !intent.isCatalogueQuery && products.length <= 2 && intent.isStockQuery)) {
      const blocks = products.map((p) => formatSingleProductBlock(p, isAuthorised));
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

function formatSingleProductBlock(p, isAuthorised) {
  const lines = [
    `**${p.name}** (${p.company || p.brand || 'Niyansh Pharma'})`,
    `• **Salt / Composition:** ${p.composition || 'Not specified in catalog'}`,
    `• **Dosage Form & Packing:** ${p.form || 'Tablet'} | ${p.packing || 'Standard'}`,
    `• **Category:** ${p.category || 'Pharma Products'}`,
  ];

  if (p.mrp) lines.push(`• **MRP:** ₹${p.mrp}`);
  if (isAuthorised) {
    lines.push(`• **Wholesale PTR:** ${p.price ? `₹${p.price}` : UNAVAILABLE_PRICE_MSG}`);
  }
  if (p.scheme) lines.push(`• **Trade Scheme:** ${p.scheme}`);
  if (p.minReorderQty > 1) lines.push(`• **Min Order Qty:** ${p.minReorderQty}`);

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
      saltEquivalenceNote: 'મહત્વપૂર્ણ: સમાન એક ઘટક હોવાથી બે દવાઓ સમાન ગણાતી નથી; સંપુર્ણ કમ્પોઝિશન, સ્ટ્રેન્થ અને ડોઝેજ ફોર્મ તપાસો.',
      verifiedManufacturers: 'ચકાસાયેલ ઉત્પાદક કંપનીઓ',
      companyHeader: 'નિયાંશ ફાર્માના ચકાસાયેલ ફાર્માસ્યુટિકલ ઉત્પાદકો:',
      askCompanyProducts: 'કોઈપણ કંપનીની બધી દવાઓ જોવા માટે કંપનીનું નામ લખો.',
      schemeProductsHeader: 'ચાલુ ટ્રેડ સ્કીમ ધરાવતી પ્રોડક્ટ્સ:',
      activeBulletinsHeader: 'તાજેતરની ટ્રેડ સ્કીમ્સ અને બુલેટિન્સ:',
      ongoing: 'ચાલુ',
      foundHeader: (n) => `નિયાંશ ફાર્મા લાઇવ કૅટેલોગમાંથી મળેલી વિગતો (${n}):`,
      foundTableHeader: (n) => `નિયાંશ ફાર્મા લાઇવ કૅટેલોગમાંથી ${n} પ્રોડક્ટ્સ મળ્યા:`,
      generalFallbackUnavailable: 'આ પ્રશ્ન માટે હાલમાં મારી પાસે સંપૂર્ણ જનરલ-AI મોડલ કનેક્ટેડ નથી, પરંતુ હું વિષયોની પ્રાથમિક માહિતી, ગણતરી (જેમ કે `18% of 1200`), અને નિયાંશ ફાર્માની બધી દવાઓ, સોલ્ટ કમ્પોઝિશન, સ્ટોક અને 10+1 સ્કીમ્સ તરત જ શોધી શકું છું.',
      imageNeedsVision: 'ફોટો દ્વારા દવા ઓળખવા માટે Vision AI સેવા સક્રિય નથી. કૃપા કરીને દવાનું બ્રાન્ડ નામ અથવા સોલ્ટ કમ્પોઝિશન લખો જેથી હું તરત જ સ્ટોક અને વિગતો તપાસી શકું.',
      medicalSafety: 'હું ફાર્માસ્યુટિકલ સહાયક છું, ડૉક્ટર નથી. હું રોગનું નિદાન કરી શકતો નથી કે દવા/ડોઝ લખી શકતો નથી. તબીબી સલાહ માટે કૃપા કરીને લાયકાત ધરાવતા ડૉક્ટર અથવા ફાર્માસિસ્ટનો સંપર્ક કરો.',
      greeting: (s) => `નમસ્તે! હું **નિયાંશ AI** છું. તમે મને સામાન્ય જ્ઞાન, કોડિંગ, બિઝનેસ અથવા નિયાંશ ફાર્માના **${s.totalProducts}** લાઇવ મેડિસિન પ્રોડક્ટ્સ, સ્ટોક અને સ્કીમ્સ વિશે કંઈ પણ પૂછી શકો છો.`,
      smallTalk: (q) => /^(thanks|thank|dhanyavad|abhar|aabhar)/i.test(q.trim()) ? 'તમારો આભાર! બીજી કોઈ મદદ જોઈએ તો પૂછો.' : 'હું મજામાં છું અને મદદ કરવા તૈયાર છું! તમે મને કોઈપણ સામાન્ય પ્રશ્ન, કોડિંગ, બિઝનેસ અથવા દવાઓ/સ્ટોક વિશે પૂછી શકો છો.',
      orderGuide: `નિયાંશ ફાર્મા પર હોલસેલ ઓર્ડર કરવા માટે:\n1. જરૂરી દવાઓ શોધીને **Enquiry Cart** માં ઉમેરો.\n2. જથ્થો પસંદ કરીને કેમિસ્ટ/ડ્રગ લાયસન્સ વિગતો સાથે સબમિટ કરો.\n3. અમારી ટીમ બિલ અને ડિસ્પેચ કન્ફર્મ કરશે.`,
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
      generalFallbackUnavailable: 'इस प्रश्न के लिए अभी पूर्ण जनरेटिव AI मॉडल सक्रिय नहीं है, लेकिन मैं सामान्य जानकारी, प्रतिशत/मार्जिन गणना (जैसे `18% of 1200`), और नियांश फार्मा की सभी दवाओं, सॉल्ट, स्टॉक व 10+1 स्कीम्स की लाइव जानकारी तुरंत दे सकता हूँ।',
      imageNeedsVision: 'फ़ोटो से दवा पहचानने की सेवा अभी सक्रिय नहीं है। कृपया दवा का ब्रांड नाम या सॉल्ट लिखें ताकि मैं तुरंत लाइव कैटलॉग में खोज सकूँ।',
      medicalSafety: 'मैं एक AI और फार्मास्युटिकल सहायक हूँ, डॉक्टर नहीं। मैं किसी बीमारी का निदान नहीं कर सकता और न ही दवा या खुराक की सलाह दे सकता हूँ। चिकित्सकीय सलाह के लिए कृपया योग्य डॉक्टर या फार्मासिस्ट से संपर्क करें।',
      greeting: (s) => `नमस्ते! मैं **नियांश AI** हूँ। आप मुझसे सामान्य ज्ञान, प्रोग्रामिंग, व्यवसाय या नियांश फार्मा के **${s.totalProducts}** लाइव दवा उत्पादों, स्टॉक और स्कीमों के बारे में कुछ भी पूछ सकते हैं।`,
      smallTalk: (q) => /^(thanks|thank|dhanyavad|abhar|aabhar)/i.test(q.trim()) ? 'आपका स्वागत है! कोई भी और मदद चाहिए तो बताएं।' : 'मैं बिल्कुल ठीक हूँ और मदद के लिए तैयार हूँ! आप मुझसे कोई भी सामान्य प्रश्न, कोडिंग, व्यवसाय या दवाओं/स्टॉक के बारे में पूछ सकते हैं।',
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
    generalFallbackUnavailable: "I can help right away with factual lookups (e.g., *'Explain artificial intelligence'*), quick math/GST/margin calculations (e.g., *'18% of 1200'* or *'MRP 100 PTR 70 margin'*), and live **Niyansh Pharma** medicine, salt, stock, and 10+1 trade scheme searches. Full generative writing and custom code synthesis require an external AI model key to be enabled by the site administrator.",
    imageNeedsVision: 'Image scanning is not enabled on this server right now. Please type the brand name or active salt composition on the pack, and I will look it up in the live Niyansh Pharma catalog right away.',
    medicalSafety: 'I am an AI assistant, not a doctor. I cannot diagnose conditions, prescribe medicines, recommend dosage instructions, or approve clinical substitutions. Please consult a qualified doctor or registered pharmacist for clinical decisions.',
    greeting: (s) => `Hello! I'm **Niyansh AI**. Ask me anything—from general knowledge, coding, and business questions to live **Niyansh Pharma** medicine search (${s.totalProducts} products across ${s.totalCompanies} companies), stock, and 10+1 schemes.`,
    smallTalk: (q) => {
      const lower = (q || '').toLowerCase();
      if (/thank|thx/.test(lower)) return "You're welcome! Let me know anytime you need help.";
      if (/bye|goodbye/.test(lower)) return 'Goodbye! Feel free to reach out anytime you need assistance.';
      if (/how are you/.test(lower)) return "I'm doing great and ready to help! What would you like to work on or look up today?";
      if (/who are you|what (?:are|can) you do|help/.test(lower)) {
        return "I'm **Niyansh AI**, an intelligent AI assistant developed by Niyansh Pharma. You can ask me general questions (coding, business, writing, academics, math) or search Niyansh Pharma's live medicine catalog, salt compositions, stock availability, and 10+1 trade schemes.";
      }
      return "Got it! What would you like to explore or ask next?";
    },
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
  isPharmaDomainQuery,
  detectIntent,
  extractSearchContext,
  findFuzzyCorrections,
  sanitizeProductForAI,
  searchCatalogAndContext,
  buildSystemInstruction,
  trySafeMathExpression,
  lookupPublicKnowledge,
  generateSmartFallbackReply,
};
