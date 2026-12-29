"use strict";

const pino = require("pino");
const {
  default: makeWASocket,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason
} = require("@whiskeysockets/baileys");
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
let socketReadyPromise = null;

// Keep a bounded, short-lived deduplication cache across notify/append upserts.
// Append events can contain recently synced messages, so only recent append
// messages are eligible for command processing.
const processedMessageIds = new Map();
const MESSAGE_DEDUPE_TTL_MS = 10 * 60 * 1000;
const APPEND_MAX_AGE_MS = 5 * 60 * 1000;
const APPEND_MAX_FUTURE_MS = 60 * 1000;

function messageTimestampMs(message) {
  const value = message?.messageTimestamp;
  if (value == null) return null;
  let seconds;
  try {
    seconds = typeof value === "number" ? value
      : typeof value === "string" ? Number(value)
      : typeof value.toNumber === "function" ? value.toNumber()
      : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function shouldProcessUpsertMessage(message, type) {
  const id = message?.key?.id;
  const now = Date.now();

  for (const [messageId, seenAt] of processedMessageIds) {
    if (now - seenAt > MESSAGE_DEDUPE_TTL_MS) processedMessageIds.delete(messageId);
  }

  if (type === "append") {
    const timestamp = messageTimestampMs(message);
    if (timestamp == null || timestamp < now - APPEND_MAX_AGE_MS ||
        timestamp > now + APPEND_MAX_FUTURE_MS) {
      logger.info({ messageId: id || null, timestampMs: timestamp, ageMs: timestamp == null ? null : now - timestamp },
        "WhatsApp append message ignored: outside recent-message window");
      return false;
    }
  }

  if (!id) {
    logger.warn({ type, jid: message?.key?.remoteJid || null },
      "WhatsApp message ignored: missing message ID, cannot safely deduplicate");
    return false;
  }
  if (processedMessageIds.has(id)) {
    logger.info({ messageId: id, type }, "Duplicate WhatsApp message ignored");
    return false;
  }

  processedMessageIds.set(id, now);
  if (processedMessageIds.size > 5000) {
    const oldestId = processedMessageIds.keys().next().value;
    processedMessageIds.delete(oldestId);
  }
  return true;
}

function extractText(message) {
  const m = message.message || {};
  return m.conversation || m.extendedTextMessage?.text ||
    m.imageMessage?.caption || m.videoMessage?.caption ||
    m.documentMessage?.caption || "";
}
function normalizeJid(jid) {
  return String(jid || "").split(":")[0].toLowerCase();
}

async function handleMessage(message) {
  const key = message?.key || {};
  const messageId = key.id || null;
  const jid = key.remoteJid || null;
  const fromMe = key.fromMe === true;

  logger.info({
    messageId, jid, fromMe,
    hasMessage: Boolean(message?.message),
    messageTypes: Object.keys(message?.message || {})
  }, "WhatsApp message received by Devora");

  if (!message?.message) {
    logger.warn({ messageId, jid, fromMe }, "WhatsApp message ignored: empty payload");
    return;
  }
  if (jid === "status@broadcast") {
    logger.debug({ messageId }, "WhatsApp status broadcast ignored");
    return;
  }
  if (!fromMe) {
    logger.debug({ messageId, jid }, "WhatsApp message ignored: fromMe is false");
    return;
  }

  const activeSocket = socket;
  if (!activeSocket) {
    logger.error({ messageId, jid }, "WhatsApp command rejected: no active socket");
    return;
  }

  const linkedJid = activeSocket.user?.id || null;

  const text = extractText(message).trim();
  logger.info({
    messageId, jid, textLength: text.length,
    commandPrefix: text.startsWith(".") ? "." : text.startsWith(">") ? ">" : null
  }, "WhatsApp message inspected");

  if (text.toLowerCase() === ".ping") {
    logger.info({ messageId, jid }, "Devora .ping command accepted");
    const startedAt = Date.now();
    try {
      await activeSocket.sendMessage(jid, {
        text: `Pong! Devora is online.\nConnection: ${connectionState}\nWhatsApp account: ${normalizeJid(linkedJid)}`
      });
      logger.info({ messageId, jid, responseTimeMs: Date.now() - startedAt },
        "Devora .ping response sent successfully");
    } catch (error) {
      logger.error({ err: error, messageId, jid }, "Devora .ping response failed");
      throw error;
    }
    return;
  }

  if (!text.startsWith(">")) {
    logger.debug({ messageId, jid }, "WhatsApp message ignored: not a supported command");
    return;
  }

  const instruction = text.slice(1).trim();
  if (!instruction) {
    logger.warn({ messageId, jid }, "Empty Devora task command received");
    await activeSocket.sendMessage(jid, {
      text: "Add a task after >. Example: > inspect my repository and identify startup errors."
    });
    return;
  }

  const requesterJid = normalizeJid(linkedJid);
  logger.info({ messageId, jid, instructionLength: instruction.length },
    "Devora task execution starting");
  const taskStartedAt = Date.now();
  try {
    const result = await runTask({ instruction, requesterJid, whatsappJid: jid });
    logger.info({
      messageId, jid, taskId: result.taskId,
      durationMs: Date.now() - taskStartedAt
    }, "Devora task execution completed");
    if (socket === activeSocket) {
      await activeSocket.sendMessage(jid, {
        text: `Devora task completed\nTask: ${result.taskId}\n\n${result.result}`
      });
      logger.info({ messageId, jid, taskId: result.taskId },
        "Devora task result sent to WhatsApp");
    } else {
      logger.warn({ messageId, jid, taskId: result.taskId },
        "Task completed but socket changed before result delivery");
    }
  } catch (error) {
    logger.error({
      err: error, messageId, jid,
      durationMs: Date.now() - taskStartedAt
    }, "Devora task failed");
    if (socket === activeSocket) {
      await activeSocket.sendMessage(jid, {
        text: `Devora could not complete the task.\n${error.message}`
      });
    }
  }
}
function scheduleReconnect(delay = 5000) {
  if (reconnectTimer || intentionalLogout) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp().catch(error => logger.error({ err: error }, "WhatsApp reconnect failed"));
  }, delay);
}

async function startWhatsApp() {
  if (starting || (socket && ["connecting", "pairing", "connected"].includes(connectionState))) {
    return socket;
  }

  starting = true;
  intentionalLogout = false;
  connectionState = "connecting";
  lastConnectionError = null;
  latestQr = null;
  latestPairingCode = null;

  try {
    const acquired = await auth.acquireConnectionLease();
    if (!acquired) {
      connectionState = "standby";
      lastConnectionError = "Another Devora instance currently owns the WhatsApp connection.";
      logger.warn("WhatsApp connection lease is held by another Render instance; this instance will wait.");
      scheduleReconnect(10000);
      return null;
    }

    const { state, saveCreds } = await auth.loadAuthState();
    const { version } = await fetchLatestBaileysVersion();
    let resolveReady;
    socketReadyPromise = new Promise(resolve => { resolveReady = resolve; });

    // Cache Signal keys in-process while retaining Neon as the durable store.
    // This avoids repeated database round-trips during group-message decryption.
    const authState = {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    };

    const currentSocket = makeWASocket({
      version,
      logger,
      auth: authState,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      // Initial chat/contact queries repeatedly timed out (HTTP 408) on Render.
      // Devora handles live messages and does not require the initial full chat list.
      fireInitQueries: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 30000
    });
    socket = currentSocket;

    currentSocket.ev.on("creds.update", update => {
      if (socket !== currentSocket) return;
      if (update && typeof update === "object") Object.assign(state.creds, update);
      saveCreds().catch(error => logger.error({ err: error }, "Could not persist WhatsApp credentials to Neon"));
    });

    currentSocket.ev.on("messages.upsert", ({ messages = [], type }) => {
      logger.info({ type, count: messages.length, socketIsCurrent: socket === currentSocket },
        "WhatsApp messages.upsert event received");
      if (socket !== currentSocket || !["notify", "append"].includes(type)) {
        logger.debug({ type, count: messages.length }, "WhatsApp upsert batch ignored");
        return;
      }

      // notify carries live messages; append can carry recently synced messages.
      // Restrict append to a short timestamp window and deduplicate both event types
      // so a command cannot run twice when Baileys emits it through both paths.
      for (const message of messages) {
        if (!shouldProcessUpsertMessage(message, type)) continue;
        void handleMessage(message).catch(error => {
          logger.error({ err: error, messageId: message?.key?.id || null },
            "WhatsApp message handler failed");
        });
      }
    });

    currentSocket.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
      if (socket !== currentSocket) return;
      if (connection === "connecting") {
        connectionState = "connecting";
        resolveReady();
      }
      if (qr) {
        resolveReady();
        latestQr = qr;
        latestPairingCode = null;
        connectionState = "pairing";
        await auth.setAccountStatus("pairing").catch(error =>
          logger.error({ err: error }, "Could not update pairing status")
        );
      }
      if (connection === "open") {
        resolveReady();
        connectionState = "connected";
        latestQr = null;
        latestPairingCode = null;
        lastConnectionError = null;
        const jid = currentSocket.user?.id || "";
        await auth.setAccountStatus("connected", jid.split(":")[0].split("@")[0]).catch(error =>
          logger.error({ err: error }, "Could not update connected status")
        );
        logger.info("Devora WhatsApp connection is open.");
      }
      if (connection === "close") {
        const disconnectError = lastDisconnect?.error;
        const code = disconnectError?.output?.statusCode ?? disconnectError?.statusCode;
        logger.warn({ code, error: disconnectError?.message, output: disconnectError?.output || null }, "WhatsApp connection closed.");

        socket = null;
        socketReadyPromise = null;
        latestQr = null;
        latestPairingCode = null;

        if (code === DisconnectReason.loggedOut || intentionalLogout) {
          connectionState = "logged_out";
          lastConnectionError = code ? `WhatsApp logged out (code ${code}).` : null;
          clearTimeout(reconnectTimer);
          await auth.purgeAuthState("logged_out").catch(error =>
            logger.error({ err: error }, "Could not purge logged-out WhatsApp data from Neon")
          );
          await auth.releaseConnectionLease().catch(error =>
            logger.error({ err: error }, "Could not release WhatsApp connection lease")
          );
          return;
        }

        connectionState = "disconnected";
        lastConnectionError = code
          ? `WhatsApp disconnected (code ${code}).`
          : (disconnectError?.message || "WhatsApp connection closed.");
        await auth.setAccountStatus("disconnected").catch(() => {});
        scheduleReconnect(5000);
      }
    });

    return currentSocket;
  } catch (error) {
    connectionState = "disconnected";
    lastConnectionError = error.message;
    await auth.releaseConnectionLease().catch(() => {});
    throw error;
  } finally {
    starting = false;
  }
}

async function requestPairingCode(phoneNumber) {
  const phone = String(phoneNumber || "").replace(/[^0-9]/g, "");
  if (phone.length < 8 || phone.length > 15) {
    throw new Error("Enter a valid phone number with country code, digits only.");
  }
  if (connectionState === "connected") {
    throw new Error("WhatsApp is already connected. Log out before pairing another number.");
  }
  if (!socket) await startWhatsApp();
  const currentSocket = socket;
  if (!currentSocket) throw new Error("WhatsApp socket is not ready. Try again in a few seconds.");

  // Wait for Baileys to begin its WebSocket connection before requesting registration.
  if (socketReadyPromise) {
    await Promise.race([
      socketReadyPromise,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("WhatsApp did not become ready for pairing. Check the connection status and retry.")),
        15000
      ))
    ]);
  }
  if (socket !== currentSocket) {
    throw new Error("WhatsApp connection changed while preparing the pairing code. Retry once the connection is ready.");
  }

  // A "connecting" event only means the socket is being initialized. Give the
  // WebSocket handshake time to settle before asking WhatsApp to register a device.
  await new Promise(resolve => setTimeout(resolve, 3000));
  if (socket !== currentSocket) {
    throw new Error("WhatsApp disconnected before the pairing request could be sent. Refresh the connection and retry.");
  }

  const code = await currentSocket.requestPairingCode(phone);
  if (socket !== currentSocket) throw new Error("WhatsApp disconnected while generating the pairing code.");
  latestPairingCode = code;
  latestQr = null;
  connectionState = "pairing";
  await auth.setAccountStatus("pairing", phone);
  return code;
}

async function logoutWhatsApp() {
  intentionalLogout = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket;
  socket = null;
  socketReadyPromise = null;
  latestQr = null;
  latestPairingCode = null;
  connectionState = "logged_out";
  try {
    if (current) await current.logout();
  } catch (error) {
    logger.warn({ err: error }, "WhatsApp logout request ended with an error; Neon cleanup will still run");
  } finally {
    await auth.purgeAuthState("logged_out");
    try { current?.end(undefined); } catch {}
    await auth.releaseConnectionLease();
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
  reconnectTimer = null;
  intentionalLogout = true;
  const current = socket;
  socket = null;
  socketReadyPromise = null;
  if (current) current.end(undefined);
  await auth.releaseConnectionLease();
}

module.exports = { startWhatsApp, stopWhatsApp, requestPairingCode, logoutWhatsApp, getPairingState };
