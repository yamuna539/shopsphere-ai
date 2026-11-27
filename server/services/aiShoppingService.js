
const Product = require("../models/Product");
const Category = require("../models/Category");

const { generateText } = require("./geminiService");

const MAX_CANDIDATES = 100;
const MAX_RECOMMENDATIONS = 20;

// Common words that should not be searched as product keywords.
const STOP_WORDS = new Set([
  "i", "me", "my", "we", "our", "you", "your",
  "need", "want", "looking", "search", "find",
  "show", "give", "get", "buy", "recommend",
  "suggest", "please", "some", "any", "the",
  "a", "an", "for", "to", "with", "and", "or",
  "is", "are", "was", "were", "what", "which",
  "who", "how", "can", "could", "would",
  "should", "do", "does", "did", "have", "has",
  "me", "it", "this", "that", "these", "those",
  "in", "on", "at", "from", "of", "by",
  "above", "over", "below", "under", "between",
  "greater", "less", "more", "than", "minimum",
  "maximum", "least", "most", "price", "priced",
  "cost", "costing", "rupees", "rupee", "rs",
  "inr", "products", "product", "items", "item",
  "catalog", "available", "best", "good", "cheap",
  "expensive", "suitable", "perfect", "related",
  "category", "categories"
]);

// Normalize common singular/plural variations.
const normalizeWord = (word) => {
  const aliases = {
    watches: "watch",
    headphones: "headphone",
    shoes: "shoe",
    laptops: "laptop",
    phones: "phone",
    cameras: "camera",
    speakers: "speaker",
    tablets: "tablet",
    bags: "bag",
    dresses: "dress",
    shirts: "shirt",
    tops: "top",
    sunglasses: "sunglass",
    fragrances: "fragrance",
    groceries: "grocery",
    accessories: "accessory",
    smartphones: "smartphone"
  };

  return aliases[word] || word;
};

const normalizeText = (text) => {
  return String(text || "")
    .toLowerCase()
    .replace(/₹|rs\.?|inr/gi, " ")
    .replace(/[^\w\s.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

const escapeRegex = (value) => {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

/**
 * Extract actual numeric price conditions.
 */
const extractPriceFilter = (query) => {
  const text = normalizeText(query);
  const numbers = text.match(/\d+(?:\.\d+)?/g);

  if (!numbers) return null;

  const values = numbers.map(Number);

  if (
    /\bbetween\b/.test(text) &&
    /\band\b/.test(text) &&
    values.length >= 2
  ) {
    return {
      $gte: Math.min(values[0], values[1]),
      $lte: Math.max(values[0], values[1])
    };
  }

  const amount = values[0];

  if (/\b(above|over|greater than|more than)\b/.test(text)) {
    return { $gt: amount };
  }

  if (/\b(below|under|less than)\b/.test(text)) {
    return { $lt: amount };
  }

  if (/\b(at least|minimum|min)\b/.test(text)) {
    return { $gte: amount };
  }

  if (/\b(at most|maximum|max)\b/.test(text)) {
    return { $lte: amount };
  }

  return null;
};

/**
 * Find category names dynamically from MongoDB.
 *
 * Examples:
 * watches -> Mens Watches, Womens Watches, Smart Watches
 * smart watches -> Smart Watches
 * laptops -> Laptops
 */

const findMatchingCategories = async (query) => {
  const categories = await Category.find({})
    .select("_id name slug")
    .lean();

  const queryWords = normalizeText(query)
    .split(/\s+/)
    .map(normalizeWord);

  const matches = categories.filter((category) => {
    const categoryWords = normalizeText(category.name)
      .split(/\s+/)
      .map(normalizeWord);

    // Exact category phrase match.
    const exactMatch = categoryWords.every((word) =>
      queryWords.includes(word)
    );

    // Broad category match:
    // "watches" -> Mens Watches, Womens Watches, Smart Watches.
    const broadMatch =
      queryWords.length === 1 &&
      categoryWords.includes(queryWords[0]);

    return exactMatch || broadMatch;
  });

  matches.sort(
    (a, b) => b.name.length - a.name.length
  );

  return { categories, matches };
};


/**
 * Extract product keywords after removing matched category names.
 */

const extractProductTerms = (query, matchedCategories) => {
  const categoryWords = new Set();

  matchedCategories.forEach((category) => {
    normalizeText(category.name)
      .split(/\s+/)
      .map(normalizeWord)
      .forEach((word) => categoryWords.add(word));
  });

  return normalizeText(query)
    .split(/\s+/)
    .filter((word) => {
      const normalized = normalizeWord(word);

      return (
        normalized.length >= 2 &&
        !STOP_WORDS.has(normalized) &&
        !/^\d+(\.\d+)?$/.test(normalized) &&
        !categoryWords.has(normalized)
      );
    })
    .map(normalizeWord)
    .filter((word, index, array) =>
      array.indexOf(word) === index
    )
    .slice(0, 10);
};


/**
 * Build a MongoDB product query.
 */

const buildProductSearchQuery = ({
  terms,
  categoryIds,
  priceFilter
}) => {
  const conditions = [];

  if (terms.length > 0) {
    conditions.push({
      $or: terms.flatMap((term) => {
        const regex = new RegExp(
          escapeRegex(term),
          "i"
        );

        return [
          { name: regex },
          { description: regex },
          { brand: regex },
          { features: regex }
        ];
      })
    });
  } else if (categoryIds.length > 0) {
    conditions.push({
      category: { $in: categoryIds }
    });
  } else if (!priceFilter) {
    return null;
  }

  if (priceFilter) {
    conditions.push({
      price: priceFilter
    });
  }

  if (!conditions.length) return null;

  return conditions.length === 1
    ? conditions[0]
    : { $and: conditions };
};


/**
 * Score products using actual product information.
 */
const scoreProduct = (product, terms) => {
  const searchableText = [
    product.name,
    product.description,
    product.brand,
    product.category?.name,
    ...(product.features || []),
    ...Object.entries(
      product.specifications || {}
    ).flatMap(([key, value]) => [key, value])
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  let score = 0;

  for (const term of terms) {
    if (product.name?.toLowerCase().includes(term)) {
      score += 5;
    } else if (
      product.brand?.toLowerCase().includes(term)
    ) {
      score += 3;
    } else if (searchableText.includes(term)) {
      score += 1;
    }
  }

  return score;
};

/**
 * Search real products in MongoDB.
 */
const getCandidateProducts = async (userQuery) => {
  const { matches } =
    await findMatchingCategories(userQuery);

  const priceFilter =
    extractPriceFilter(userQuery);

  const terms = extractProductTerms(
    userQuery,
    matches
  );

  // Avoid treating contextual words like "gaming" as
  // a category filter when a specific product is requested.
  const categoryIds =
    terms.length === 0
      ? matches.map((category) => category._id)
      : [];

  const searchQuery = buildProductSearchQuery({
    terms,
    categoryIds,
    priceFilter
  });

  if (!searchQuery) {
    return {
      products: [],
      terms,
      matches,
      priceFilter,
      isProductSearch: false
    };
  }

  const products = await Product.find(searchQuery)
    .populate("category", "name slug")
    .select(
      "_id name description price originalPrice category brand images stock specifications features rating numReviews"
    )
    .limit(MAX_CANDIDATES)
    .lean();

  const rankedProducts = products
    .map((product) => ({
      ...product,
      searchScore: scoreProduct(product, terms)
    }))
    .sort(
      (a, b) => b.searchScore - a.searchScore
    )
    .slice(0, MAX_RECOMMENDATIONS);

  return {
    products: rankedProducts,
    terms,
    matches,
    priceFilter,
    isProductSearch: true
  };
};

/**
 * Prepare safe product response.
 */
const createProductResponse = (products, userQuery) => {
  const recommendations = products.map((product) => ({
    productId: product._id,
    reason:
      `Matches your search for "${userQuery}".`,
    product: {
      _id: product._id,
      name: product.name,
      price: product.price,
      originalPrice: product.originalPrice,
      images: product.images,
      brand: product.brand,
      stock: product.stock,
      rating: product.rating,
      numReviews: product.numReviews,
      category: product.category,
      features: product.features,
      specifications: product.specifications
    }
  }));

  return {
    message:
      `I found ${recommendations.length} matching product(s) in our catalog.`,
    recommendations
  };
};

/**
 * Main Shopping Assistant.
 *
 * Product searches use MongoDB directly.
 * General questions use Gemini.
 */
const getShoppingAssistantResponse = async (userQuery) => {
  const result = await getCandidateProducts(userQuery);

  // Product/category/price search.
  if (result.isProductSearch) {
    if (!result.products.length) {
      return {
        message:
          "I couldn't find matching products in our catalog. Try another category, product name, or price range.",
        recommendations: []
      };
    }

    return createProductResponse(
      result.products,
      userQuery
    );
  }

  // General conversational questions.
  const answer = await generateText(
    userQuery,
    {
      temperature: 0.3,
      maxOutputTokens: 300,
      systemInstruction:
        "You are ShopSphere AI, a helpful e-commerce shopping assistant. Answer greetings, general shopping questions, and questions about how to use an online store concisely. Do not invent ShopSphere-specific delivery policies, payment methods, return policies, order status, stock, or product details. If the customer asks for specific store information that is not provided, politely explain that they should check the relevant ShopSphere page or contact support. If the customer asks for products, guide them to provide a product name or category."
    }
  );

  return {
    message: answer,
    recommendations: []
  };
};

module.exports = {
  getShoppingAssistantResponse
};
