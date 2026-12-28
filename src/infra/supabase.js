"use strict";

const config = require("../config");

const enabled = Boolean(
  config.supabase.url &&
  config.supabase.serviceRoleKey &&
  config.supabase.schema
);

function buildUrl(table, query = "") {
  const base = config.supabase.url.replace(/\/$/, "");
  return `${base}/rest/v1/${encodeURIComponent(table)}${query ? `?${query}` : ""}`;
}

async function request(table, { method = "GET", query = "", body, prefer } = {}) {
  if (!enabled) {
    throw new Error("Supabase is not configured. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_SCHEMA.");
  }

  const key = config.supabase.serviceRoleKey;
  const headers = { apikey: key };

  // New sb_secret_* keys are API keys, not JWTs. Legacy service_role keys are JWTs.
  if (!key.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${key}`;
  }

  if (method === "GET" || method === "HEAD") {
    headers["Accept-Profile"] = config.supabase.schema;
  } else {
    headers["Content-Profile"] = config.supabase.schema;
  }

  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;

  const response = await fetch(buildUrl(table, query), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12000)
  });

  const raw = await response.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }

  if (!response.ok) {
    const detail = typeof data === "object" && data
      ? (data.message || data.details || data.hint || data.code || "Supabase request failed")
      : "Supabase request failed";
    const error = new Error(`Supabase HTTP ${response.status}: ${detail}`);
    error.status = response.status;
    throw error;
  }

  return data;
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

async function recordEvent({ provider, eventType, status = "info", message = "", metadata = {} }) {
  if (!provider || !eventType) throw new Error("provider and eventType are required.");
  return request("integration_events", {
    method: "POST",
    body: [{ provider, event_type: eventType, status, message, metadata }],
    prefer: "return=minimal"
  });
}

module.exports = {
  enabled,
  checkConnection,
  listIntegrations,
  recordEvent
};
