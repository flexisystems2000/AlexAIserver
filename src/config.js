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
  dashboardPassword: process.env.DASHBOARD_PASSWORD || "",
  dashboardSessionSecret: process.env.DASHBOARD_SESSION_SECRET || process.env.DASHBOARD_PASSWORD || "",
  instabox: {
    apiKey: required("INSTABOX_API_KEY"),
    apiUrl: process.env.INSTABOX_API_URL || "https://api.instabox.sh",
    template: process.env.INSTABOX_TEMPLATE || "agent-browser",
    machineName: process.env.INSTABOX_MACHINE_NAME || "devora-worker",
    autoPauseMinutes: Number(process.env.INSTABOX_AUTO_PAUSE_MINUTES || 25)
  },
  ai: {
    baseUrl: required("AI_BASE_URL").replace(/\/$/, ""),
    apiKey: required("AI_API_KEY"),
    model: required("AI_MODEL")
  },
  github: {
    token: process.env.GITHUB_TOKEN || "",
    owner: process.env.GITHUB_OWNER || ""
  },
  whatsapp: {
    ownerJids: (process.env.WHATSAPP_OWNER_JIDS || "")
      .split(",").map(x => x.trim()).filter(Boolean)
  }
};

module.exports = config;
