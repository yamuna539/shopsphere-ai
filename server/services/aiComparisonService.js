
const mongoose = require("mongoose");
const Product = require("../models/Product");

const MIN_PRODUCTS = 2;
const MAX_PRODUCTS = 4;

/**
 * Convert MongoDB Map or object into a normal object.
 */
const normalizeSpecifications = (specifications) => {
  if (!specifications) return {};

  if (specifications instanceof Map) {
    return Object.fromEntries(specifications);
  }

  return { ...specifications };
};

/**
 * Convert product information into comparable values.
 */
const getProductDetails = (product) => ({
  id: product._id.toString(),
  name: product.name,
  price: product.price,
  originalPrice: product.originalPrice,
  category: product.category?.name || "Not specified",
  brand: product.brand || "Not specified",
  rating: product.rating || 0,
  numReviews: product.numReviews || 0,
  stock: product.stock,
  features: product.features || [],
  specifications: normalizeSpecifications(
    product.specifications
  )
});

/**
 * Create product comparison points.
 */
const compareProductsWithAI = async (productIds) => {
  // 1. Validate product IDs.
  if (!Array.isArray(productIds)) {
    const error = new Error(
      "productIds must be an array."
    );
    error.statusCode = 400;
    throw error;
  }

  if (
    productIds.length < MIN_PRODUCTS ||
    productIds.length > MAX_PRODUCTS
  ) {
    const error = new Error(
      `Please select between ${MIN_PRODUCTS} and ${MAX_PRODUCTS} products.`
    );
    error.statusCode = 400;
    throw error;
  }

  // 2. Remove duplicates.
  const uniqueProductIds = [...new Set(productIds)];

  if (uniqueProductIds.length !== productIds.length) {
    const error = new Error(
      "Duplicate products are not allowed."
    );
    error.statusCode = 400;
    throw error;
  }

  // 3. Validate MongoDB IDs.
  const invalidIds = uniqueProductIds.filter(
    (id) => !mongoose.Types.ObjectId.isValid(id)
  );

  if (invalidIds.length) {
    const error = new Error(
      "One or more product IDs are invalid."
    );
    error.statusCode = 400;
    throw error;
  }

  // 4. Fetch selected products.
  const products = await Product.find({
    _id: { $in: uniqueProductIds }
  })
    .populate("category", "name slug")
    .select(
      "_id name description price originalPrice category brand images stock specifications features rating numReviews"
    )
    .lean();

  // 5. Check missing products.
  if (products.length !== uniqueProductIds.length) {
    const error = new Error(
      "One or more selected products were not found."
    );
    error.statusCode = 404;
    throw error;
  }

  // 6. Preserve customer selection order.
  const productMap = new Map(
    products.map((product) => [
      product._id.toString(),
      product
    ])
  );

  const orderedProducts = uniqueProductIds.map(
    (id) => productMap.get(id)
  );

  const details = orderedProducts.map(getProductDetails);

  // 7. Compare prices.
  const prices = details.map((p) => p.price);

  const lowestPrice = Math.min(...prices);
  const highestPrice = Math.max(...prices);

  const keyDifferences = [];

  if (lowestPrice !== highestPrice) {
    keyDifferences.push(
      `Price ranges from ₹${lowestPrice} to ₹${highestPrice}. The difference is ₹${highestPrice - lowestPrice}.`
    );
  } else {
    keyDifferences.push(
      `All selected products have the same price of ₹${lowestPrice}.`
    );
  }

  // 8. Compare brands.
  const brands = [...new Set(
    details.map((p) => p.brand)
  )];

  if (brands.length > 1) {
    keyDifferences.push(
      `Brand differences: ${details.map(
        (p) => `${p.name}: ${p.brand}`
      ).join("; ")}.`
    );
  }

  // 9. Compare ratings.
  const ratings = details.map((p) => p.rating);

  if (new Set(ratings).size > 1) {
    keyDifferences.push(
      `Ratings: ${details.map(
        (p) => `${p.name}: ${p.rating}/5`
      ).join("; ")}.`
    );
  }

  // 10. Compare specifications.
  const allSpecKeys = [
    ...new Set(
      details.flatMap((p) =>
        Object.keys(p.specifications)
      )
    )
  ];

  const importantSpecifications = details.map(
    (product) => {
      const points = [];

      for (const key of allSpecKeys) {
        const value = product.specifications[key];

        if (value !== undefined && value !== "") {
          points.push(`${key}: ${value}`);
        }
      }

      points.push(`Price: ₹${product.price}`);
      points.push(`Brand: ${product.brand}`);
      points.push(`Rating: ${product.rating}/5`);
      points.push(`Stock: ${product.stock}`);

      return {
        productId: product.id,
        points
      };
    }
  );

  // 11. Compare features.
  const featureSets = details.map(
    (p) => new Set(
      p.features.map((f) => String(f).toLowerCase())
    )
  );

  const commonFeatures = details.length
    ? [...featureSets[0]].filter((feature) =>
        featureSets.every((set) => set.has(feature))
      )
    : [];

  const similarities = [];

  const categories = [...new Set(
    details.map((p) => p.category)
  )];

  if (categories.length === 1) {
    similarities.push(
      `All selected products belong to the ${categories[0]} category.`
    );
  }

  if (commonFeatures.length) {
    similarities.push(
      `Common features: ${commonFeatures.join(", ")}.`
    );
  }

  if (details.every((p) => p.brand === details[0].brand)) {
    similarities.push(
      `All products are from ${details[0].brand}.`
    );
  }

  if (similarities.length === 0) {
    similarities.push(
      "The selected products have different specifications or features. Refer to the individual product details below."
    );
  }

  // 12. Build use-case information from actual product data.
  const useCases = details.map((product) => {
    const availableDetails = [
      ...product.features,
      ...Object.entries(product.specifications).map(
        ([key, value]) => `${key}: ${value}`
      )
    ];

    return {
      productId: product.id,
      useCase: "Listed product features",
      explanation:
        availableDetails.length
          ? availableDetails.join("; ")
          : product.category !== "Not specified"
            ? `This product belongs to the ${product.category} category.`
            : "Additional product features are not available."
    };
  });

  // 13. Build summary.
  const summary =
    `You selected ${details.length} products for comparison. ` +
    `Their prices range from ₹${lowestPrice} to ₹${highestPrice}. ` +
    `Review the specifications, features and ratings below to decide which product meets your requirements.`;

  // 14. Return existing frontend response structure.
  return {
    products: orderedProducts.map((product) => ({
      _id: product._id,
      name: product.name,
      description: product.description,
      price: product.price,
      originalPrice: product.originalPrice,
      images: product.images,
      brand: product.brand,
      stock: product.stock,
      rating: product.rating,
      numReviews: product.numReviews,
      category: product.category,
      features: product.features,
      specifications: normalizeSpecifications(
        product.specifications
      )
    })),

    comparison: {
      summary,
      keyDifferences,
      similarities,
      importantSpecifications,
      useCases
    }
  };
};

module.exports = {
  compareProductsWithAI
};
