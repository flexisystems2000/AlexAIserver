const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

function numberedModels(prefix, defaults = []) {
  const values = [];
  for (let i = 1; i <= 10; i++) {
    const value = process.env[`${prefix}_MODEL_${i}`]?.trim();
    if (value) values.push(value);
  }
  return values.length ? [...new Set(values)] : defaults;
}

function legacyModelList(primaryName, fallbackName) {
  const primary = (process.env[primaryName] || "").trim();
  const fallbacks = (process.env[fallbackName] || "")
    .split(",").map(value => value.trim()).filter(Boolean);
  return [...new Set([primary, ...fallbacks].filter(Boolean))];
}

const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || "development",
  logLevel: process.env.LOG_LEVEL || "info",
  botName: process.env.BOT_NAME || "Devora",
  databaseUrl: required("DATABASE_URL"),
  vercel: {
    clientId: process.env.VERCEL_CLIENT_ID || "",
    clientSecret: process.env.VERCEL_CLIENT_SECRET || "",
    callbackUrl: process.env.VERCEL_CALLBACK_URL || "https://devora-ai-gtoj.onrender.com/api/vercel/oauth/callback",
    teamId: process.env.VERCEL_TEAM_ID || "team_4400C7aNhhSNsRqZ7ooo1apr",
    projectId: process.env.VERCEL_PROJECT_ID || "prj_zCHOdCh3Og8BTPIxgEMDFLxACHcZ"
  },
  supabase: {
    url: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
    schema: process.env.SUPABASE_SCHEMA || "devora",
    oauthClientId: process.env.SUPABASE_OAUTH_CLIENT_ID || "",
    oauthClientSecret: process.env.SUPABASE_OAUTH_CLIENT_SECRET || "",
    oauthCallbackUrl: process.env.SUPABASE_OAUTH_CALLBACK_URL || "https://devora-ai-gtoj.onrender.com/api/supabase/oauth/callback"
  },
  resend: {
    apiKey: process.env.RESEND_API_KEY || ""
  },
  ai: {
    requestTimeoutMs: Number(process.env.AI_REQUEST_TIMEOUT_MS || 90000),
    largePromptThreshold: Number(process.env.AI_LARGE_PROMPT_THRESHOLD || 18000),
    groqMaxPromptTokens: Number(process.env.AI_GROQ_MAX_PROMPT_TOKENS || 4999),
    xkiro: {
      baseUrl: (process.env.XKIRO_BASE_URL || "https://api.xkiro.com/v1").replace(/\/$/, ""),
      apiKey: process.env.XKIRO_API_KEY || "",
      models: numberedModels("XKIRO", ["qwen/qwen3.8-max:free", "qwen/qwen3-coder-plus:free"])
    },
    openrouter: {
      baseUrl: (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, ""),
      apiKey: process.env.OPENROUTER_API_KEY || "",
      models: legacyModelList("OPENROUTER_MODEL", "OPENROUTER_FALLBACK_MODELS")
    },
    gemini: {
      baseUrl: (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, ""),
      apiKey: process.env.GEMINI_API_KEY || "",
      models: legacyModelList("GEMINI_MODEL", "GEMINI_FALLBACK_MODELS")
    },
    groq: {
      baseUrl: (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, ""),
      apiKey: process.env.GROQ_API_KEY || "",
      models: numberedModels("GROQ", ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"])
    }
  },
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || "",
    clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
    callbackUrl: process.env.GITHUB_CALLBACK_URL || "",
    owner: process.env.GITHUB_OWNER || ""
  }
};

module.exports = config;
