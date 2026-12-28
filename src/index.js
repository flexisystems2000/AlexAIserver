require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const QRCode = require("qrcode");
const pino = require("pino");
const config = require("./config");
const db = require("./db/pool");
const { initializeDatabase } = require("./db/init");
const {
  startWhatsApp, stopWhatsApp, requestPairingCode, logoutWhatsApp, getPairingState
} = require("./whatsapp/client");

const logger = pino({ level: config.logLevel });
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  next();
});

const dashboardHtml = fs.readFileSync(path.join(__dirname, "dashboard.html"), "utf8");
const loginAttempts = new Map();
const SESSION_COOKIE = "devora_dashboard_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function sessionToken() {
  const issued = Date.now().toString();
  const nonce = crypto.randomBytes(24).toString("base64url");
  const payload = issued + "." + nonce;
  const signature = crypto.createHmac("sha256", config.dashboardSessionSecret).update(payload).digest("base64url");
  return payload + "." + signature;
}
function validSession(token) {
  if (!config.dashboardSessionSecret) return false;
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return false;
  const [issuedText, nonce, signature] = parts;
  const issued = Number(issuedText);
  if (!Number.isFinite(issued) || !nonce || Date.now() - issued > SESSION_TTL_MS || issued > Date.now() + 30000) return false;
  const expected = crypto.createHmac("sha256", config.dashboardSessionSecret).update(issuedText + "." + nonce).digest("base64url");
  return safeEqual(signature, expected);
}
function readCookies(header = "") {
  return Object.fromEntries(header.split(";").map(part => {
    const index = part.indexOf("=");
    return index < 0 ? ["", ""] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}
function hasDashboardSession(req) {
  return validSession(readCookies(req.headers.cookie || "")[SESSION_COOKIE]);
}
function requireDashboard(req, res, next) {
  if (!config.dashboardPassword || !config.dashboardSessionSecret) {
    return res.status(503).json({ error: "Set DASHBOARD_PASSWORD and DASHBOARD_SESSION_SECRET to enable the pairing dashboard." });
  }
  if (!hasDashboardSession(req)) return res.status(401).json({ error: "Dashboard authentication required." });
  next();
}
function secureCookie() {
  return config.nodeEnv === "production" ? "; Secure" : "";
}

app.get("/ping", (_req, res) => res.status(200).json({
  service: "Devora AI", status: "alive", timestamp: new Date().toISOString()
}));

app.get("/health", async (_req, res) => {
  try {
    await db.query("SELECT 1");
    res.status(200).json({ status: "healthy", database: "connected" });
  } catch (error) {
    logger.error({ err: error }, "Health check database failure");
    res.status(503).json({ status: "degraded", database: "unavailable" });
  }
});

app.get("/", (_req, res) => res.redirect("/dashboard"));
app.get("/dashboard", (_req, res) => res.type("html").send(dashboardHtml));

app.post("/api/dashboard/login", (req, res) => {
  if (!config.dashboardPassword || !config.dashboardSessionSecret) {
    return res.status(503).json({ error: "Dashboard credentials are not configured on the server." });
  }
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const entry = loginAttempts.get(ip) || { count: 0, since: now, blockedUntil: 0 };
  if (entry.blockedUntil > now) return res.status(429).json({ error: "Too many login attempts. Try again later." });
  if (now - entry.since > 15 * 60 * 1000) { entry.count = 0; entry.since = now; }
  if (!safeEqual(req.body?.password, config.dashboardPassword)) {
    entry.count += 1;
    if (entry.count >= 8) entry.blockedUntil = now + 15 * 60 * 1000;
    loginAttempts.set(ip, entry);
    return res.status(401).json({ error: "Incorrect dashboard password." });
  }
  loginAttempts.delete(ip);
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=" + encodeURIComponent(sessionToken()) +
    "; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200" + secureCookie());
  res.json({ ok: true });
});

app.post("/api/dashboard/logout", requireDashboard, (_req, res) => {
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" + secureCookie());
  res.json({ ok: true });
});
app.get("/api/dashboard/check", requireDashboard, (_req, res) => res.json({ authenticated: true }));

app.get("/api/whatsapp/status", requireDashboard, async (_req, res) => {
  try {
    const state = await getPairingState();
    res.json({ state: state.state, phoneNumber: state.phoneNumber, qr: Boolean(state.qr), error: state.error });
  } catch (error) {
    logger.error({ err: error }, "Could not read WhatsApp status");
    res.status(500).json({ error: "Could not read WhatsApp status." });
  }
});
app.get("/api/whatsapp/qr", requireDashboard, async (_req, res) => {
  try {
    const state = await getPairingState();
    if (!state.qr) return res.status(404).json({ error: "QR code is not available yet." });
    const qr = await QRCode.toDataURL(state.qr, { errorCorrectionLevel: "M", margin: 2, width: 320 });
    res.json({ qr });
  } catch (error) {
    logger.error({ err: error }, "Could not generate WhatsApp QR code");
    res.status(500).json({ error: "Could not generate QR code." });
  }
});
app.post("/api/whatsapp/pair-code", requireDashboard, async (req, res) => {
  try {
    const code = await requestPairingCode(req.body?.phoneNumber);
    res.json({ code });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});
app.post("/api/whatsapp/reconnect", requireDashboard, async (_req, res) => {
  try {
    await startWhatsApp();
    res.json({ ok: true, message: "WhatsApp connection started." });
  } catch (error) {
    logger.error({ err: error }, "Could not start WhatsApp pairing");
    res.status(500).json({ error: "Could not start WhatsApp connection." });
  }
});
app.post("/api/whatsapp/logout", requireDashboard, async (_req, res) => {
  try {
    await logoutWhatsApp();
    res.json({ ok: true, message: "WhatsApp logged out and saved authentication credentials deleted from Neon." });
  } catch (error) {
    logger.error({ err: error }, "WhatsApp logout failed");
    res.status(500).json({ error: "WhatsApp logout cleanup failed. Check server logs." });
  }
});

let server;
async function boot() {
  await initializeDatabase();
  logger.info("Neon schema initialized.");
  server = app.listen(config.port, () => logger.info({ port: config.port }, "Devora server listening"));
  await startWhatsApp();
}
async function shutdown(signal) {
  logger.info({ signal }, "Shutting down Devora without deleting saved WhatsApp credentials.");
  await stopWhatsApp().catch(() => {});
  if (server) {
    server.close(async () => {
      await db.close().catch(() => {});
      process.exit(0);
    });
  } else {
    await db.close().catch(() => {});
    process.exit(0);
  }
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
boot().catch(async error => {
  logger.fatal({ err: error }, "Devora startup failed");
  await db.close().catch(() => {});
  process.exit(1);
});
