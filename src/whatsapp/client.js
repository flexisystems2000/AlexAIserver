const fs = require("node:fs");
const path = require("node:path");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const config = require("../config");
const { runTask } = require("../agent/orchestrator");
const db = require("../db/repository");

const logger = pino({ level: config.logLevel });
let socket;
let reconnectTimer;
let starting = false;

function extractText(message) {
  const m = message.message || {};
  return m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    "";
}

function isOwner(jid) {
  return config.whatsapp.ownerJids.length === 0 ||
    config.whatsapp.ownerJids.includes(jid);
}

async function handleMessage(message) {
  if (!message.message || message.key.fromMe || message.key.remoteJid === "status@broadcast") return;

  const jid = message.key.remoteJid;
  const sender = message.key.participant || jid;
  const text = extractText(message).trim();
  if (!text) return;

  const prefix = "!devora";
  if (!text.toLowerCase().startsWith(prefix)) return;

  if (!isOwner(sender)) {
    await socket.sendMessage(jid, { text: "Devora's developer command is restricted to its configured owner." });
    return;
  }

  const instruction = text.slice(prefix.length).trim();
  if (!instruction) {
    await socket.sendMessage(jid, {
      text: "Send a task after the command. Example: !devora inspect my repository and identify the startup errors."
    });
    return;
  }

  await socket.sendPresenceUpdate("composing", jid);
  await socket.sendMessage(jid, { text: "🛠️ Devora has accepted the task and is starting its coding workspace." });

  try {
    const result = await runTask({
      instruction,
      requesterJid: sender,
      whatsappJid: jid
    });
    await socket.sendMessage(jid, {
      text: `✅ *Devora task completed*\nTask: ${result.taskId}\n\n${result.result}`
    });
  } catch (error) {
    logger.error({ err: error }, "Devora task failed");
    await socket.sendMessage(jid, {
      text: `❌ Devora could not complete the task.\n${error.message}`
    });
  }
}

async function startWhatsApp() {
  if (starting) return;
  starting = true;

  try {
    fs.mkdirSync(path.resolve(config.whatsapp.authDir), { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.whatsapp.authDir);
    const { version } = await fetchLatestBaileysVersion();

    socket = makeWASocket({
      version,
      logger,
      auth: state,
      browser: ["Devora AI", "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60_000,
      keepAliveIntervalMs: 30_000
    });

    socket.ev.on("creds.update", saveCreds);
    socket.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages) {
        try { await handleMessage(message); }
        catch (error) { logger.error({ err: error }, "WhatsApp message handler failed"); }
      }
    });

    socket.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
      if (qr) logger.info("WhatsApp pairing QR generated. Pair the linked device using the configured auth workflow.");
      if (connection === "open") logger.info("Devora WhatsApp connection is open.");
      if (connection === "close") {
        const code = lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output?.statusCode
          : undefined;
        logger.warn({ code }, "WhatsApp connection closed.");
        if (code !== DisconnectReason.loggedOut) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            starting = false;
            startWhatsApp().catch(err => logger.error({ err }, "WhatsApp reconnect failed"));
          }, 5000);
        }
      }
    });
  } finally {
    starting = false;
  }
}

async function stopWhatsApp() {
  clearTimeout(reconnectTimer);
  if (socket) {
    socket.end(undefined);
    socket = null;
  }
}

module.exports = { startWhatsApp, stopWhatsApp };
