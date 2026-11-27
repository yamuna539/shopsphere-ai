
const { GoogleGenAI } = require("@google/genai");

const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey) {
  console.warn(
    "WARNING: GEMINI_API_KEY is not configured."
  );
}

// Initialize Gemini client
const ai = new GoogleGenAI({
  apiKey,
  httpOptions: {
    timeout: 120000,
  },
});

// Primary model
const GEMINI_MODEL = "gemini-3.8-flash";

// Fallback models
const GEMINI_FALLBACK_MODELS = [
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
];

// Retry delay
const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Check whether an error is temporary.
 */
const isRetryableError = (error) => {
  const errorCode =
    error?.cause?.code ||
    error?.code ||
    "";

  const status =
    error?.status ||
    error?.statusCode;

  const message =
    error?.message?.toLowerCase() || "";

  const retryableCodes = [
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
    "ETIMEDOUT",
    "ECONNRESET",
    "ECONNREFUSED",
    "EAI_AGAIN",
    "ENETUNREACH",
  ];

  return (
    retryableCodes.includes(errorCode) ||
    [408, 429, 500, 502, 503, 504].includes(status) ||
    message.includes("fetch failed") ||
    message.includes("timeout") ||
    message.includes("temporarily unavailable")
  );
};

/**
 * Generate content with retry handling.
 * Two attempts per model.
 */
const generateWithRetry = async (request) => {
  const maxAttempts = 2;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await ai.models.generateContent(request);
    } catch (error) {
      lastError = error;

      console.error(
        `Gemini request attempt ${attempt}/${maxAttempts} failed:`,
        error?.cause?.code || error?.message
      );

      if (!isRetryableError(error)) {
        throw error;
      }

      if (attempt < maxAttempts) {
        const delay = 1500 * attempt;

        console.log(
          `Retrying Gemini request in ${delay}ms...`
        );

        await sleep(delay);
      }
    }
  }

  throw lastError;
};

/**
 * Get unique model list.
 */
const getModelsToTry = (customModel) => {
  return [
    ...new Set([
      customModel || GEMINI_MODEL,
      ...GEMINI_FALLBACK_MODELS,
    ]),
  ];
};

/**
 * Generate normal text response.
 */
const generateText = async (prompt, options = {}) => {
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is not configured."
    );
  }

  if (!prompt || typeof prompt !== "string") {
    throw new Error(
      "Prompt must be a non-empty string."
    );
  }

  const modelsToTry = getModelsToTry(options.model);
  let lastError;

  for (const model of modelsToTry) {
    try {
      console.log(`Trying Gemini model: ${model}`);

      const response = await generateWithRetry({
        model,
        contents: prompt,
        config: {
          temperature: options.temperature ?? 0.3,
          maxOutputTokens: options.maxOutputTokens ?? 1000,
          systemInstruction:
            options.systemInstruction ||
            "You are an AI assistant for ShopSphere, an e-commerce platform.",
        },
      });

      if (!response.text) {
        throw new Error(
          "Gemini returned an empty response."
        );
      }

      console.log(
        `Gemini request successful using: ${model}`
      );

      return response.text;
    } catch (error) {
      lastError = error;

      console.error(
        `Gemini model ${model} failed:`,
        error?.cause?.code || error?.message
      );

      // Continue to the next model only for temporary errors.
      if (
        isRetryableError(error) ||
        error?.status === 503
      ) {
        console.log(
          `Trying fallback model after ${model}...`
        );
        continue;
      }

      throw error;
    }
  }

  throw lastError ||
    new Error("All Gemini models failed.");
};

/**
 * Clean Gemini JSON response.
 */
const cleanGeminiJSON = (text) => {
  if (!text || typeof text !== "string") {
    throw new Error(
      "Gemini returned an empty response."
    );
  }

  let cleanedText = text.trim();

  cleanedText = cleanedText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const firstBrace = cleanedText.indexOf("{");
  const lastBrace = cleanedText.lastIndexOf("}");

  if (
    firstBrace !== -1 &&
    lastBrace !== -1 &&
    lastBrace > firstBrace
  ) {
    cleanedText = cleanedText.slice(
      firstBrace,
      lastBrace + 1
    );
  }

  return cleanedText;
};

/**
 * Generate structured JSON response.
 */
const generateJSON = async (
  prompt,
  schema,
  options = {}
) => {
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is not configured."
    );
  }

  if (!prompt || typeof prompt !== "string") {
    throw new Error(
      "Prompt must be a non-empty string."
    );
  }

  if (!schema || typeof schema !== "object") {
    throw new Error(
      "A valid JSON response schema is required."
    );
  }

  const modelsToTry = getModelsToTry(options.model);
  let lastError;

  for (const model of modelsToTry) {
    try {
      console.log(
        `Trying Gemini JSON model: ${model}`
      );

      const response = await generateWithRetry({
        model,
        contents: prompt,
        config: {
          temperature: options.temperature ?? 0.1,
          maxOutputTokens: options.maxOutputTokens ?? 3000,
          responseMimeType: "application/json",
          responseSchema: schema,
          systemInstruction:
            options.systemInstruction ||
            "You are an AI assistant for ShopSphere. Return only valid JSON. Do not use markdown code fences or add explanations outside the JSON.",
        },
      });

      const rawText = response.text;

      if (!rawText) {
        throw new Error(
          "Gemini returned an empty response."
        );
      }

      const cleanedText = cleanGeminiJSON(rawText);

      try {
        const parsedJSON = JSON.parse(cleanedText);

        console.log(
          `Gemini JSON parsed successfully using: ${model}`
        );

        return parsedJSON;
      } catch (parseError) {
        const jsonError = new Error(
          "Gemini returned invalid JSON."
        );

        jsonError.isGeminiJSONError = true;
        throw jsonError;
      }
    } catch (error) {
      lastError = error;

      console.error(
        `Gemini JSON model ${model} failed:`,
        error?.cause?.code || error?.message
      );

      // Try another model for temporary errors or invalid JSON.
      if (
        isRetryableError(error) ||
        error?.status === 503 ||
        error?.isGeminiJSONError === true
      ) {
        console.log(
          `Trying next Gemini JSON model after ${model}...`
        );

        continue;
      }

      throw error;
    }
  }

  throw lastError ||
    new Error(
      "All Gemini models failed to generate valid JSON."
    );
};

/**
 * Get primary Gemini model.
 */
const getGeminiModel = () => {
  return GEMINI_MODEL;
};

/**
 * Export services.
 */
module.exports = {
  generateText,
  generateJSON,
  getGeminiModel,
};
