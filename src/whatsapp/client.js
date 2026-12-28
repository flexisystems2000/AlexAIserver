"use strict";

const pino = require("pino");
const {
  default: makeWASocket,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const config = require("../config");
const { runTask } = require("../agent/orchestrator");
const auth = require("./neon-auth");

const logger = pino({ level: config.logLevel });
let socket = null;
let reconnectTimer = null;
let starting = false;
let intentionalLogout = false;
let connectionState = "disconnected";
let latestQr = null;
let latestPairingCode = null;
let lastConnectionError = null;

function extractText(message) {
  const m = message.message || {};
  return m.conversation || m.extendedTextMessage?.text ||
    m.imageMessage?.caption || m.videoMessage?.caption ||
    m.documentMessage?.caption || "";
}
function isOwner(jid) {
  return config.whatsapp.ownerJids.length > 0 && config.whatsapp.ownerJids.includes(jid);
}

async function handleMessage(message) {
  if (!message.message || message.key.fromMe || message.key.remoteJid === "status@broadcast") return;
  const jid = message.key.remoteJid;
  const sender = message.key.participant || jid;
  const text = extractText(message).trim();
  if (!text || !text.toLowerCase().startsWith("!devora")) return;

  if (!isOwner(sender)) {
    await socket?.sendMessage(jid, { text: "Devora's developer command is restricted to its configured owner." });
    return;
  }
  const instruction = text.slice("!devora".length).trim();
  if (!instruction) {
    await socket?.sendMessage(jid, { text: "Send a task after the command. Example: !devora inspect my repository and identify startup errors." });
    return;
  }

  await socket.sendPresenceUpdate("composing", jid);
  await socket.sendMessage(jid, { text: "Devora has accepted the task and is starting its coding workspace." });
  try {
    const result = await runTask({ instruction, requesterJid: sender, whatsappJid: jid });
    await socket?.sendMessage(jid, { text: `Devora task completed\nTask: ${result.taskId}\n\n${result.result}` });
  } catch (error) {
    logger.error({ err: error }, "Devora task failed");
    await socket?.sendMessage(jid, { text: `Devora could not complete the task.\n${error.message}` });
  }
}

async function startWhatsApp() {
  if (starting || (socket && ["connecting", "connected"].includes(connectionState))) return socket;
  starting = true;
  intentionalLogout = false;
  connectionState = "connecting";
  lastConnectionError = null;
  latestQr = null;
  try {
    const { state, saveCreds } = await auth.loadAuthState();
    const { version } = await fetchLatestBaileysVersion();
    const currentSocket = makeWASocket({
      version, logger, auth: state,
      browser: ["Devora AI", "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 30000
    });
    socket = currentSocket;
    currentSocket.ev.on("creds.update", () => {
      saveCreds().catch(error => logger.error({ err: error }, "Could not persist WhatsApp credentials to Neon"));
    });
    currentSocket.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages) {
        try { await handleMessage(message); }
        catch (error) { logger.error({ err: error }, "WhatsApp message handler failed"); }
      }
    });
    currentSocket.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        latestQr = qr;
        latestPairingCode = null;
        connectionState = "pairing";
        await auth.setAccountStatus("pairing").catch(error => logger.error({ err: error }, "Could not update pairing status"));
      }
      if (connection === "open") {
        connectionState = "connected";
        latestQr = null;
        latestPairingCode = null;
        lastConnectionError = null;
        const jid = currentSocket.user?.id || "";
        await auth.setAccountStatus("connected", jid.split(":")[0].split("@")[0]).catch(error => logger.error({ err: error }, "Could not update connected status"));
        logger.info("Devora WhatsApp connection is open.");
      }
      if (connection === "close") {
        const code = lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output?.statusCode : undefined;
        logger.warn({ code }, "WhatsApp connection closed.");
        socket = null;
        latestQr = null;
        if (code === DisconnectReason.loggedOut || intentionalLogout) {
          connectionState = "logged_out";
          clearTimeout(reconnectTimer);
          await auth.purgeAuthState("logged_out").catch(error => logger.error({ err: error }, "Could not purge logged-out WhatsApp auth state"));
          return;
        }
        connectionState = "disconnected";
        lastConnectionError = code ? `WhatsApp disconnected (code ${code}).` : "WhatsApp connection closed.";
        await auth.setAccountStatus("disconnected").catch(() => {});
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          startWhatsApp().catch(error => logger.error({ err: error }, "WhatsApp reconnect failed"));
        }, 5000);
      }
    });
    return currentSocket;
  } finally {
    starting = false;
  }
}

async function requestPairingCode(phoneNumber) {
  const phone = String(phoneNumber || "").replace(/[^0-9]/g, "");
  if (phone.length < 8 || phone.length > 15) throw new Error("Enter a valid phone number with country code, digits only.");
  if (connectionState === "connected") throw new Error("WhatsApp is already connected. Log out before pairing another number.");
  if (!socket) await startWhatsApp();
  if (!socket) throw new Error("WhatsApp socket is not ready. Try again in a few seconds.");
  const code = await socket.requestPairingCode(phone);
  latestPairingCode = code;
  latestQr = null;
  connectionState = "pairing";
  await auth.setAccountStatus("pairing", phone);
  return code;
}

async function logoutWhatsApp() {
  intentionalLogout = true;
  clearTimeout(reconnectTimer);
  const current = socket;
  socket = null;
  latestQr = null;
  latestPairingCode = null;
  connectionState = "logged_out";
  try {
    if (current) await current.logout();
  } catch (error) {
    logger.warn({ err: error }, "WhatsApp logout request ended with an error; local auth cleanup will still run");
  } finally {
    await auth.purgeAuthState("logged_out");
    try { current?.end(undefined); } catch {}
  }
}

async function getPairingState() {
  const stored = await auth.getAccountStatus();
  return {
    state: connectionState === "disconnected" && stored.status === "connected" ? "reconnecting" : connectionState,
    phoneNumber: stored.phone_number || null,
    qr: latestQr,
    pairingCode: latestPairingCode,
    error: lastConnectionError
  };
}

async function stopWhatsApp() {
  clearTimeout(reconnectTimer);
  intentionalLogout = true;
  const current = socket;
  socket = null;
  if (current) current.end(undefined);
}

module.exports = { startWhatsApp, stopWhatsApp, requestPairingCode, logoutWhatsApp, getPairingState };
