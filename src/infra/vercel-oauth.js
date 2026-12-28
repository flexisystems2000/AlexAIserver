"use strict";

const crypto = require("node:crypto");
const express = require("express");
const config = require("../config");
const supabase = require("./supabase");
const router = express.Router();
const COOKIE = "devora_vercel_oauth_state";

function configured() {
  return Boolean(config.vercel.clientId && config.vercel.clientSecret && config.vercel.callbackUrl && supabase.enabled);
}
function signState(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", config.vercel.clientSecret).update(body).digest("base64url");
  return body + "." + signature;
}
function validState(value) {
  if (!value || typeof value !== "string") return false;
  const parts = value.split(".");
  if (parts.length !== 2) return false;
  const expected = crypto.createHmac("sha256", config.vercel.clientSecret).update(parts[0]).digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const age = Date.now() - payload.iat;
    return Number.isFinite(payload.iat) && age >= 0 && age <= 900000;
  } catch { return false; }
}
function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
}
function safeNext(value) {
  if (!value) return "/dashboard";
  try {
    const target = new URL(value);
    if (target.protocol === "https:" && (target.hostname === "vercel.com" || target.hostname.endsWith(".vercel.com"))) return target.toString();
  } catch {}
  return "/dashboard";
}

router.get("/install", (_req, res) => {
  if (!configured()) return res.status(503).send("Vercel integration is not configured. Check VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_CALLBACK_URL and Supabase.");
  const state = signState({ iat: Date.now(), nonce: crypto.randomBytes(24).toString("hex") });
  res.cookie(COOKIE, state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 900000, path: "/api/vercel" });
  const target = new URL("https://vercel.com/integrations/devora-ai/new");
  target.searchParams.set("state", state);
  res.redirect(target.toString());
});

router.get("/oauth/callback", async (req, res) => {
  if (!configured()) return res.status(503).send("Vercel integration is not configured.");
  const state = String(req.query.state || "");
  const rawCookie = String(req.headers.cookie || "").split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE + "="));
  const cookieValue = rawCookie ? decodeURIComponent(rawCookie.slice(COOKIE.length + 1)) : "";
  res.clearCookie(COOKIE, { path: "/api/vercel" });
  if (!state || state !== cookieValue || !validState(state)) {
    return res.status(400).send("Vercel installation state validation failed. Start installation from the Devora dashboard.");
  }
  if (req.query.error || !req.query.code || !req.query.configurationId) {
    return res.status(400).send("Vercel did not return a complete installation authorization. Retry from the Devora dashboard.");
  }

  try {
    const form = new URLSearchParams({
      client_id: config.vercel.clientId,
      client_secret: config.vercel.clientSecret,
      code: String(req.query.code),
      redirect_uri: config.vercel.callbackUrl
    });
    const response = await fetch("https://api.vercel.com/v2/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(20000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      throw new Error("Vercel token exchange failed (HTTP " + response.status + "): " +
        String(data.error_description || data.error || data.message || "unknown response").slice(0, 300));
    }

    const installationId = data.installation_id || String(req.query.configurationId);
    const expiresAt = new Date(Date.now() + Number(data.expires_in || 3600) * 1000).toISOString();
    const scopes = String(data.scope || "").split(/[ ,]+/).filter(Boolean);
    const metadata = {
      installation_id: installationId,
      configuration_id: String(req.query.configurationId),
      team_id: data.team_id || req.query.teamId || null,
      user_id: data.user_id || null,
      short_lived_tokens_only: true,
      installed_at: new Date().toISOString()
    };
    await supabase.saveOAuthIntegration({
      provider: "vercel",
      accountLabel: metadata.team_id || "Vercel account",
      scopes,
      accessToken: data.access_token,
      refreshToken: null,
      expiresAt,
      metadata
    });
    await supabase.recordEvent({
      provider: "vercel", eventType: "marketplace_installation_connected", status: "success",
      message: "Vercel integration installation connected.",
      metadata: { installation_id: installationId, team_id: metadata.team_id }
    }).catch(() => {});

    const next = safeNext(req.query.next);
    if (next !== "/dashboard") return res.redirect(next);
    return res.type("html").send(
      "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>Vercel connected</title>" +
      "<style>body{margin:0;background:#071b3a;color:#fff;font:16px system-ui;display:grid;place-items:center;min-height:100vh}.card{max-width:480px;margin:20px;padding:28px;border:1px solid #294565;border-radius:18px;background:#102747}a{color:#8ed8b0}</style></head>" +
      "<body><main class='card'><h2>Vercel connected</h2><p>Devora securely stored the Vercel installation and will renew short-lived access tokens automatically.</p><p>Installation: <code>" +
      escapeHtml(installationId) + "</code></p><a href='/dashboard'>Return to Devora dashboard</a></main></body></html>"
    );
  } catch (error) {
    console.error("Vercel OAuth callback failed:", error.message);
    await supabase.recordEvent({
      provider: "vercel", eventType: "marketplace_installation_failed",
      status: "failure", message: error.message.slice(0, 500)
    }).catch(() => {});
    return res.status(502).send("Vercel authorization reached Devora, but token exchange or secure storage failed. Check Render logs and retry.");
  }
});

router.get("/status", async (_req, res) => {
  try {
    const row = await supabase.getIntegration("vercel");
    const metadata = row && row.metadata || {};
    res.json({
      configured: configured(),
      connected: Boolean(row && row.status === "connected" && metadata.installation_id),
      account: row && row.account_label || null,
      installationId: metadata.installation_id || null,
      teamId: metadata.team_id || null,
      expiresAt: row && row.token_expires_at || null
    });
  } catch {
    res.status(500).json({ configured: configured(), connected: false, error: "Could not read Vercel connection status." });
  }
});

module.exports = router;
