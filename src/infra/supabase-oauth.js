"use strict";

const crypto = require("node:crypto");
const express = require("express");
const config = require("../config");
const storage = require("./supabase");

const router = express.Router();
const STATE_COOKIE = "devora_supabase_oauth_state";
const VERIFIER_COOKIE = "devora_supabase_pkce_verifier";
const API = "https://api.supabase.com";

function configured() {
  return Boolean(config.supabase.oauthClientId && config.supabase.oauthClientSecret &&
    config.supabase.oauthCallbackUrl && storage.enabled);
}

function signState(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", config.supabase.oauthClientSecret).update(body).digest("base64url");
  return body + "." + signature;
}

function validState(value) {
  if (!value || typeof value !== "string") return false;
  const parts = value.split(".");
  if (parts.length !== 2) return false;
  const expected = crypto.createHmac("sha256", config.supabase.oauthClientSecret).update(parts[0]).digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const age = Date.now() - payload.iat;
    return Number.isFinite(payload.iat) && age >= 0 && age <= 600000 && typeof payload.nonce === "string";
  } catch {
    return false;
  }
}

function clearCookies(res) {
  const options = { secure: true, sameSite: "lax", path: "/api/supabase/oauth" };
  res.clearCookie(STATE_COOKIE, options);
  res.clearCookie(VERIFIER_COOKIE, options);
}

function page(title, body) {
  return "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>" +
    title + "</title><style>body{margin:0;background:#071b2d;color:#edf5f8;font:15px system-ui;display:grid;place-items:center;min-height:100vh;padding:20px}.card{max-width:500px;padding:28px;border:1px solid #25445a;border-radius:16px;background:#10283a;line-height:1.6}a{color:#8ed8b0}</style></head><body><main class='card'>" +
    body + "<p><a href='/dashboard'>Return to Devora dashboard</a></p></main></body></html>";
}

router.get("/oauth/start", (_req, res) => {
  if (!configured()) {
    return res.status(503).send("Supabase OAuth is not configured. Set SUPABASE_OAUTH_CLIENT_ID, SUPABASE_OAUTH_CLIENT_SECRET and SUPABASE_OAUTH_CALLBACK_URL, and ensure the integration registry is available.");
  }

  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = signState({ iat: Date.now(), nonce: crypto.randomBytes(24).toString("hex") });
  const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", maxAge: 600000, path: "/api/supabase/oauth" };
  res.cookie(STATE_COOKIE, state, cookieOptions);
  res.cookie(VERIFIER_COOKIE, verifier, cookieOptions);

  const target = new URL(API + "/v1/oauth/authorize");
  target.searchParams.set("client_id", config.supabase.oauthClientId);
  target.searchParams.set("redirect_uri", config.supabase.oauthCallbackUrl);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("state", state);
  target.searchParams.set("code_challenge", challenge);
  target.searchParams.set("code_challenge_method", "S256");
  res.redirect(target.toString());
});

router.get("/oauth/callback", async (req, res) => {
  if (!configured()) return res.status(503).send("Supabase OAuth is not configured.");
  const state = String(req.query.state || "");
  const rawCookies = Object.fromEntries(String(req.headers.cookie || "").split(";").map(part => {
    const index = part.indexOf("=");
    return index < 0 ? ["", ""] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(pair => pair[0]));
  const savedState = rawCookies[STATE_COOKIE] || "";
  const verifier = rawCookies[VERIFIER_COOKIE] || "";
  clearCookies(res);

  if (!state || state !== savedState || !validState(state) || !verifier) {
    return res.status(400).send("Supabase OAuth state or PKCE validation failed. Start the connection again from the Devora dashboard.");
  }
  if (req.query.error || !req.query.code) {
    return res.status(400).send("Supabase authorization was not completed: " + String(req.query.error_description || req.query.error || "no authorization code").slice(0, 250));
  }

  try {
    const basic = Buffer.from(config.supabase.oauthClientId + ":" + config.supabase.oauthClientSecret).toString("base64");
    const response = await fetch(API + "/v1/oauth/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " + basic,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(req.query.code),
        redirect_uri: config.supabase.oauthCallbackUrl,
        code_verifier: verifier
      }),
      signal: AbortSignal.timeout(20000)
    });
    const tokens = await response.json().catch(() => ({}));
    if (!response.ok || !tokens.access_token) {
      throw new Error("Supabase token exchange failed (HTTP " + response.status + "): " +
        String(tokens.error_description || tokens.error || tokens.message || "unknown response").slice(0, 300));
    }

    let organizations = [];
    try {
      const orgResponse = await fetch(API + "/v1/organizations", {
        headers: { Authorization: "Bearer " + tokens.access_token, Accept: "application/json" },
        signal: AbortSignal.timeout(15000)
      });
      if (orgResponse.ok) {
        const payload = await orgResponse.json();
        organizations = Array.isArray(payload) ? payload : payload?.data || [];
      }
    } catch {}

    const firstOrg = organizations[0] || null;
    const scopes = String(tokens.scope || "").split(/[ ,]+/).filter(Boolean);
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + Number(tokens.expires_in) * 1000).toISOString()
      : null;
    const metadata = {
      organization_ids: organizations.map(org => org.id).filter(Boolean),
      organization_slugs: organizations.map(org => org.slug).filter(Boolean),
      project_refs: Array.isArray(tokens.project_refs) ? tokens.project_refs : null,
      token_type: tokens.token_type || "bearer",
      connected_at: new Date().toISOString()
    };

    await storage.saveOAuthIntegration({
      provider: "supabase",
      accountLabel: firstOrg?.name || firstOrg?.slug || "Supabase account",
      scopes,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      expiresAt,
      metadata
    });
    await storage.recordEvent({
      provider: "supabase",
      eventType: "oauth_connected",
      status: "success",
      message: "Supabase account connected through OAuth.",
      metadata: { organization_count: organizations.length, project_count: metadata.project_refs?.length ?? null }
    }).catch(() => {});

    return res.type("html").send(page("Supabase connected",
      "<h2>Supabase connected</h2><p>Devora has securely stored your Supabase OAuth tokens in its integration registry. " +
      "The authorization grant covers " + (metadata.project_refs ? metadata.project_refs.length + " selected project(s)" : "the projects allowed by your OAuth grant") +
      ".</p><p>Organization: <b>" + String(firstOrg?.name || firstOrg?.slug || "Supabase account").replace(/[&<>"']/g, "") + "</b></p>"
    ));
  } catch (error) {
    console.error("Supabase OAuth callback failed:", error.message);
    await storage.recordEvent({
      provider: "supabase",
      eventType: "oauth_connection_failed",
      status: "failure",
      message: error.message.slice(0, 500)
    }).catch(() => {});
    return res.status(502).send("Supabase authorization reached Devora, but token exchange or secure storage failed. Check Render logs and retry.");
  }
});

router.get("/status", async (_req, res) => {
  try {
    const row = await storage.getIntegration("supabase");
    const metadata = row?.metadata || {};
    res.json({
      configured: configured(),
      connected: Boolean(row && row.status === "connected" && row.access_token_ciphertext),
      account: row?.account_label || null,
      scopes: row?.scopes || [],
      projectRefs: metadata.project_refs || null,
      expiresAt: row?.token_expires_at || null
    });
  } catch {
    res.status(500).json({ configured: configured(), connected: false, error: "Could not read Supabase connection status." });
  }
});

router.post("/disconnect", async (_req, res) => {
  try {
    await storage.disconnectIntegration("supabase");
    await storage.recordEvent({
      provider: "supabase", eventType: "oauth_disconnected",
      status: "success", message: "Supabase OAuth connection disconnected."
    }).catch(() => {});
    res.json({ ok: true, connected: false });
  } catch (error) {
    res.status(500).json({ error: "Could not disconnect Supabase OAuth integration." });
  }
});

async function getAccessToken() {
  const credentials = await storage.getOAuthCredentials("supabase");
  if (!credentials) throw new Error("Supabase is not connected. Connect it from the Devora dashboard.");
  const expiresSoon = credentials.expiresAt && Date.parse(credentials.expiresAt) <= Date.now() + 300000;
  if (!expiresSoon) return credentials.accessToken;
  if (!credentials.refreshToken) throw new Error("Supabase OAuth grant has expired. Reconnect Supabase from the Devora dashboard.");

  const basic = Buffer.from(config.supabase.oauthClientId + ":" + config.supabase.oauthClientSecret).toString("base64");
  const response = await fetch(API + "/v1/oauth/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + basic,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credentials.refreshToken }),
    signal: AbortSignal.timeout(20000)
  });
  const tokens = await response.json().catch(() => ({}));
  if (!response.ok || !tokens.access_token) {
    throw new Error("Supabase OAuth token refresh failed (HTTP " + response.status + "). Reconnect Supabase from the dashboard.");
  }
  const expiresAt = tokens.expires_in
    ? new Date(Date.now() + Number(tokens.expires_in) * 1000).toISOString()
    : null;
  await storage.saveOAuthIntegration({
    provider: "supabase",
    accountLabel: credentials.accountLabel,
    scopes: String(tokens.scope || credentials.scopes.join(" ")).split(/[ ,]+/).filter(Boolean),
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || credentials.refreshToken,
    expiresAt,
    metadata: credentials.metadata
  });
  return tokens.access_token;
}

module.exports = router;
module.exports.getAccessToken = getAccessToken;
