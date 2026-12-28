"use strict";

const config = require("../config");
const supabase = require("./supabase");

const BASE_URL = "https://api.resend.com";
const ALLOWED_ROOTS = [
  "emails", "domains", "api-keys", "oauth", "security-checks",
  "templates", "audiences", "contacts", "broadcasts", "webhooks",
  "segments", "topics", "contact-properties", "logs", "automations",
  "events", "suppressions", "usage", "inboxes"
];

async function getApiKey() {
  if (config.resend.apiKey) return config.resend.apiKey;
  if (supabase.enabled) {
    const stored = await supabase.getIntegrationCredential("resend");
    if (stored) return stored;
  }
  throw new Error("Resend is not connected. The published Resend API currently documents Bearer API-key authentication, not a public third-party OAuth authorization flow. Set RESEND_API_KEY only if API-key authentication is acceptable.");
}

function normalizePath(value) {
  const raw = String(value || "").trim().replace(/^\/+/, "").split("?")[0].replace(/\/+$/, "");
  if (!raw || raw.includes("..") || raw.includes("\\") || raw.includes("#")) {
    throw new Error("A valid Resend API path is required.");
  }
  const root = raw.split("/")[0];
  if (!ALLOWED_ROOTS.includes(root) || (root === "oauth" && !raw.startsWith("oauth/grants"))) {
    throw new Error("Unsupported Resend API resource: " + root);
  }
  return raw;
}

async function request({ method = "GET", path, query, body }) {
  const endpoint = normalizePath(path);
  const verb = String(method || "GET").toUpperCase();
  if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(verb)) {
    throw new Error("Unsupported Resend HTTP method: " + verb);
  }

  const url = new URL("/" + endpoint, BASE_URL);
  if (query && typeof query === "object") {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) value.forEach(item => url.searchParams.append(key, String(item)));
      else url.searchParams.set(key, String(value));
    }
  }

  const apiKey = await getApiKey();
  const response = await fetch(url, {
    method: verb,
    headers: {
      Authorization: "Bearer " + apiKey,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });

  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = raw; }
  }
  if (!response.ok) {
    const message = data && typeof data === "object"
      ? (data.message || data.name || data.error || JSON.stringify(data))
      : String(data || "Resend request failed");
    const error = new Error("Resend HTTP " + response.status + ": " + message);
    error.status = response.status;
    error.response = data;
    throw error;
  }
  return data;
}

async function status() {
  const data = await request({ method: "GET", path: "domains", query: { limit: 1 } });
  return { connected: true, domains: Array.isArray(data?.data) ? data.data.length : null };
}

module.exports = { request, status };
