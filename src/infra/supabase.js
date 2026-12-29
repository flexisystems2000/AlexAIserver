"use strict";

const crypto = require("node:crypto");
const config = require("../config");

const enabled = Boolean(config.supabase.url && config.supabase.serviceRoleKey && config.supabase.schema);

function buildUrl(table, query = "") {
  const base = config.supabase.url.replace(/\/$/, "");
  return base + "/rest/v1/" + encodeURIComponent(table) + (query ? "?" + query : "");
}

async function request(table, { method = "GET", query = "", body, prefer } = {}) {
  if (!enabled) throw new Error("Supabase is not configured.");
  const key = config.supabase.serviceRoleKey;
  const headers = { apikey: key };
  if (!key.startsWith("sb_secret_")) headers.Authorization = "Bearer " + key;
  if (method === "GET" || method === "HEAD") headers["Accept-Profile"] = config.supabase.schema;
  else headers["Content-Profile"] = config.supabase.schema;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(buildUrl(table, query), {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12000)
  });
  const raw = await response.text();
  let data = null;
  if (raw) { try { data = JSON.parse(raw); } catch { data = raw; } }
  if (!response.ok) {
    const detail = typeof data === "object" && data
      ? (data.message || data.details || data.hint || data.code || "Supabase request failed")
      : "Supabase request failed";
    const error = new Error("Supabase HTTP " + response.status + ": " + detail);
    error.status = response.status;
    throw error;
  }
  return data;
}

function encryptionKey() {
  const source = process.env.WHATSAPP_AUTH_ENCRYPTION_KEY || "";
  if (!source) throw new Error("WHATSAPP_AUTH_ENCRYPTION_KEY is required to encrypt integration credentials.");
  return crypto.createHash("sha256").update("devora-integration-credentials-v1:").update(source).digest();
}

function encryptSecret(value) {
  if (!value) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const envelope = Buffer.from(JSON.stringify({
    v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
    data: ciphertext.toString("base64")
  }), "utf8");
  return "\\x" + envelope.toString("hex");
}

function decryptSecret(value) {
  if (!value) return null;
  const encoded = String(value);
  if (!encoded.startsWith("\\x")) throw new Error("Invalid encrypted bytea value.");
  const envelope = JSON.parse(Buffer.from(encoded.slice(2), "hex").toString("utf8"));
  if (envelope.v !== 1) throw new Error("Unsupported integration credential version.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()
  ]).toString("utf8");
}

async function checkConnection() {
  await request("integrations", { query: "select=provider&limit=1" });
  return { connected: true, schema: config.supabase.schema };
}

async function listIntegrations() {
  return request("integrations", {
    query: "select=id,provider,auth_method,status,account_label,scopes,token_expires_at,connected_at,last_checked_at,last_error,created_at,updated_at&order=provider.asc"
  });
}

async function getIntegration(provider) {
  const query = "select=provider,status,account_label,scopes,access_token_ciphertext,refresh_token_ciphertext,credential_ciphertext,token_expires_at,metadata&provider=eq." + encodeURIComponent(provider) + "&limit=1";
  const rows = await request("integrations", { query });
  return rows && rows[0] || null;
}

async function saveOAuthIntegration({ provider, accountLabel, scopes = [], accessToken, refreshToken, expiresAt, metadata = {} }) {
  if (!provider || !accessToken) throw new Error("provider and accessToken are required.");
  const now = new Date().toISOString();
  const row = {
    provider, auth_method: "oauth2", status: "connected",
    account_label: accountLabel || null, scopes,
    access_token_ciphertext: encryptSecret(accessToken),
    refresh_token_ciphertext: encryptSecret(refreshToken),
    credential_ciphertext: null, token_expires_at: expiresAt || null,
    metadata, connected_at: now, last_checked_at: now, last_error: null, updated_at: now
  };
  await request("integrations", {
    method: "POST", query: "on_conflict=provider", body: [row],
    prefer: "resolution=merge-duplicates,return=minimal"
  });
  return { provider, accountLabel: row.account_label, scopes, expiresAt: row.token_expires_at };
}

async function saveCredentialIntegration({ provider, credential, accountLabel = null, metadata = {} }) {
  if (!provider || !credential) throw new Error("provider and credential are required.");
  const now = new Date().toISOString();
  const row = {
    provider, auth_method: "api_key", status: "connected",
    account_label: accountLabel, scopes: [],
    access_token_ciphertext: null, refresh_token_ciphertext: null,
    credential_ciphertext: encryptSecret(credential), token_expires_at: null,
    metadata, connected_at: now, last_checked_at: now,
    last_error: null, updated_at: now
  };
  await request("integrations", {
    method: "POST", query: "on_conflict=provider", body: [row],
    prefer: "resolution=merge-duplicates,return=minimal"
  });
  return { provider, accountLabel };
}

async function getIntegrationCredential(provider) {
  const row = await getIntegration(provider);
  if (!row || row.status !== "connected" || !row.credential_ciphertext) return null;
  return decryptSecret(row.credential_ciphertext);
}

async function getOAuthAccessToken(provider) {
  const row = await getIntegration(provider);
  if (!row || row.status !== "connected" || !row.access_token_ciphertext) return null;
  return decryptSecret(row.access_token_ciphertext);
}

async function getOAuthCredentials(provider) {
  const row = await getIntegration(provider);
  if (!row || row.status !== "connected" || !row.access_token_ciphertext) return null;
  return {
    accessToken: decryptSecret(row.access_token_ciphertext),
    refreshToken: decryptSecret(row.refresh_token_ciphertext),
    expiresAt: row.token_expires_at,
    accountLabel: row.account_label,
    scopes: row.scopes || [],
    metadata: row.metadata || {}
  };
}

async function disconnectIntegration(provider) {
  const now = new Date().toISOString();
  await request("integrations", {
    method: "PATCH",
    query: "provider=eq." + encodeURIComponent(provider),
    body: {
      status: "disconnected",
      access_token_ciphertext: null,
      refresh_token_ciphertext: null,
      credential_ciphertext: null,
      token_expires_at: null,
      updated_at: now
    },
    prefer: "return=minimal"
  });
}

async function recordEvent({ provider, eventType, status = "info", message = "", metadata = {} }) {
  if (!provider || !eventType) throw new Error("provider and eventType are required.");
  return request("integration_events", {
    method: "POST", body: [{ provider, event_type: eventType, status, message, metadata }],
    prefer: "return=minimal"
  });
}

module.exports = {
  enabled, checkConnection, listIntegrations, getIntegration,
  saveOAuthIntegration, saveCredentialIntegration, getIntegrationCredential, getOAuthAccessToken, getOAuthCredentials, disconnectIntegration, encryptSecret, decryptSecret, recordEvent
};
