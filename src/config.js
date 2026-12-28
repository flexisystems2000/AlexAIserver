const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || "development",
  logLevel: process.env.LOG_LEVEL || "info",
  botName: process.env.BOT_NAME || "Devora",
  databaseUrl: required("DATABASE_URL"),
  instabox: {
    apiKey: process.env.INSTABOX_API_KEY || "",
    apiUrl: process.env.INSTABOX_API_URL || "https://api.instabox.sh",
    template: process.env.INSTABOX_TEMPLATE || "agent-browser",
    machineName: process.env.INSTABOX_MACHINE_NAME || "devora-worker",
    autoPauseMinutes: Number(process.env.INSTABOX_AUTO_PAUSE_MINUTES || 25)
  },
  supabase: {
    url: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
    schema: process.env.SUPABASE_SCHEMA || "devora"
  },
  ai: {
    baseUrl: (process.env.AI_BASE_URL || "").replace(/\/$/, ""),
    apiKey: process.env.AI_API_KEY || "",
    model: process.env.AI_MODEL || ""
  },
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || "",
    clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
    callbackUrl: process.env.GITHUB_CALLBACK_URL || "",
    owner: process.env.GITHUB_OWNER || ""
  },
  whatsapp: {
    ownerJids: (process.env.WHATSAPP_OWNER_JIDS || "")
      .split(",").map(x => x.trim()).filter(Boolean)
  }
};

module.exports = config;
