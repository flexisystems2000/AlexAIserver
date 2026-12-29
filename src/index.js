require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const QRCode = require("qrcode");
const pino = require("pino");
const config = require("./config");
const db = require("./db/pool");
const { initializeDatabase } = require("./db/init");
const supabase = require("./infra/supabase");
const supabaseOAuth = require("./infra/supabase-oauth");
const githubOAuth = require("./infra/github-oauth");
const legalPages = require("./legal-pages");
const vercelOAuth = require("./infra/vercel-oauth");
const vercelSandbox = require("./infra/vercel-sandbox");
const {
  startWhatsApp, stopWhatsApp, requestPairingCode, logoutWhatsApp, getPairingState
} = require("./whatsapp/client");

const logger = pino({ level: config.logLevel });

// Baileys can reject its internal group-message retry request when WhatsApp
// has no usable Signal session for a sender. This specific rejection is emitted
// from Baileys' detached retry handler and otherwise becomes an unhandled
// rejection that terminates Node. Contain only this known retry failure;
// unrelated unhandled rejections still fail loudly.
process.on("unhandledRejection", reason => {
  const message = reason?.message || String(reason);
  const stack = reason?.stack || "";
  const isBaileysRetryFailure =
    message === "bad-request" &&
    stack.includes("sendRetryRequest") &&
    stack.includes("sendPeerDataOperationMessage") &&
    stack.includes("assertSessions");

  if (isBaileysRetryFailure) {
    logger.warn({ err: reason }, "WhatsApp rejected a Baileys message-retry request; keeping Devora online.");
    return;
  }

  logger.fatal({ err: reason }, "Unhandled promise rejection; terminating to avoid running in an unknown state.");
  setImmediate(() => {
    throw reason instanceof Error ? reason : new Error(String(reason));
  });
});
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use("/api/github", githubOAuth);
app.use("/api/supabase", supabaseOAuth);
app.use("/api/vercel", vercelOAuth);
app.get("/api/vercel/sandbox/status", async (_req, res) => {
  try { const status = await vercelSandbox.status(); res.status(status.connected ? 200 : 503).json(status); }
  catch (error) { res.status(502).json({ configured: false, connected: false, error: error.message }); }
});
app.post("/api/vercel/sandbox/stop", async (_req, res) => {
  try { res.json(await vercelSandbox.stop()); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(legalPages);

const dashboardHtml = fs.readFileSync(path.join(__dirname, "dashboard.html"), "utf8");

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

app.get("/api/whatsapp/status", async (_req, res) => {
  try {
    const state = await getPairingState();
    res.json({ state: state.state, phoneNumber: state.phoneNumber, qr: Boolean(state.qr), error: state.error });
  } catch (error) {
    logger.error({ err: error }, "Could not read WhatsApp status");
    res.status(500).json({ error: "Could not read WhatsApp status." });
  }
});
app.get("/api/whatsapp/qr", async (_req, res) => {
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
app.post("/api/whatsapp/pair-code", async (req, res) => {
  try {
    const code = await requestPairingCode(req.body?.phoneNumber);
    res.json({ code });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});
app.post("/api/whatsapp/reconnect", async (_req, res) => {
  try {
    await startWhatsApp();
    res.json({ ok: true, message: "WhatsApp connection started." });
  } catch (error) {
    logger.error({ err: error }, "Could not start WhatsApp pairing");
    res.status(500).json({ error: "Could not start WhatsApp connection." });
  }
});
app.post("/api/whatsapp/logout", async (_req, res) => {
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

  if (supabase.enabled) {
    try {
      const result = await supabase.checkConnection();
      logger.info({ schema: result.schema }, "Supabase integration database connected.");
    } catch (error) {
      logger.warn({ err: error }, "Supabase is configured but its Data API connection check failed. Check that the devora schema is exposed in Supabase Data API settings.");
    }
  } else {
    logger.warn("Supabase is not configured. Integration storage is disabled.");
  }

  server = app.listen(config.port, () => logger.info({ port: config.port }, "Devora server listening"));
  await startWhatsApp();
}
async function shutdown(signal) {
  logger.info({ signal }, "Shutting down Devora without deleting saved WhatsApp credentials.");

  // Start the hard-stop deadline BEFORE awaiting WhatsApp/Neon cleanup.
  // If a stale or stalled Neon connection prevents advisory-lock release,
  // Render must still be able to terminate this process so the database
  // releases the session lock and the replacement instance can take over.
  const forceExitTimer = setTimeout(() => {
    logger.fatal({ signal }, "Graceful shutdown exceeded 10 seconds; forcing exit so Render can release the WhatsApp connection lease.");
    process.exit(1);
  }, 10000);

  try {
    await stopWhatsApp();
  } catch (error) {
    logger.error({ err: error, signal }, "WhatsApp shutdown cleanup failed; continuing with process shutdown.");
  }

  if (server) {
    server.close(async () => {
      await db.close().catch(error =>
        logger.error({ err: error }, "Database pool close failed during shutdown.")
      );
      clearTimeout(forceExitTimer);
      process.exit(0);
    });
  } else {
    await db.close().catch(error =>
      logger.error({ err: error }, "Database pool close failed during shutdown.")
    );
    clearTimeout(forceExitTimer);
    process.exit(0);
  }
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
boot().catch(async error => {
  logger.fatal({ err: error }, "Devora startup failed");
  await db.close().catch(() => {});
  process.exit(1);
});
