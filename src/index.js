require("dotenv").config();

const express = require("express");
const pino = require("pino");
const config = require("./config");
const db = require("./db/pool");
const { initializeDatabase } = require("./db/init");
const { startWhatsApp, stopWhatsApp } = require("./whatsapp/client");

const logger = pino({ level: config.logLevel });
const app = express();

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

app.get("/ping", (_req, res) => {
  res.status(200).json({
    service: "Devora AI",
    status: "alive",
    timestamp: new Date().toISOString()
  });
});

app.get("/health", async (_req, res) => {
  try {
    await db.query("SELECT 1");
    res.status(200).json({ status: "healthy", database: "connected" });
  } catch (error) {
    logger.error({ err: error }, "Health check database failure");
    res.status(503).json({ status: "degraded", database: "unavailable" });
  }
});

let server;

async function boot() {
  await initializeDatabase();
  logger.info("Neon schema initialized.");

  server = app.listen(config.port, () => {
    logger.info({ port: config.port }, "Devora server listening");
  });

  await startWhatsApp();
}

async function shutdown(signal) {
  logger.info({ signal }, "Shutting down Devora");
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
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

boot().catch(async error => {
  logger.fatal({ err: error }, "Devora startup failed");
  await db.close().catch(() => {});
  process.exit(1);
});
