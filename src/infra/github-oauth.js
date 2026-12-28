"use strict";

const crypto = require("node:crypto");
const express = require("express");
const config = require("../config");
const supabase = require("./supabase");

const router = express.Router();

function configured() {
  return Boolean(config.github.clientId && config.github.clientSecret && config.github.callbackUrl && supabase.enabled);
}

function signState(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", config.github.clientSecret).update(body).digest("base64url");
  return body + "." + signature;
}

function validState(state) {
  if (!state || typeof state !== "string") return false;
  const parts = state.split(".");
  if (parts.length !== 2) return false;
  const expected = crypto.createHmac("sha256", config.github.clientSecret).update(parts[0]).digest();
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

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}

router.get("/oauth/start", (req, res) => {
  if (!configured()) return res.status(503).json({
    error: "GitHub OAuth needs GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_CALLBACK_URL and Supabase integration storage."
  });
  const state = signState({ iat: Date.now(), nonce: crypto.randomBytes(18).toString("hex") });
  res.cookie("devora_github_oauth_state", state, {
    httpOnly: true, secure: true, sameSite: "lax",
    maxAge: 600000, path: "/api/github/oauth"
  });
  const params = new URLSearchParams({
    client_id: config.github.clientId,
    redirect_uri: config.github.callbackUrl,
    scope: "repo,read:user,user:email",
    state
  });
  res.redirect("https://github.com/login/oauth/authorize?" + params.toString());
});

router.get("/oauth/callback", async (req, res) => {
  if (!configured()) return res.status(503).send("GitHub OAuth is not configured.");
  const cookies = Object.fromEntries(String(req.headers.cookie || "").split(";").map(part => {
    const index = part.indexOf("=");
    return index < 0 ? ["", ""] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(pair => pair[0]));
  const state = String(req.query.state || "");
  res.clearCookie("devora_github_oauth_state", { path: "/api/github/oauth" });
  if (!state || state !== cookies.devora_github_oauth_state || !validState(state)) {
    return res.status(400).send("GitHub OAuth state validation failed. Start the connection again.");
  }
  if (req.query.error || !req.query.code) {
    return res.status(400).send("GitHub authorization was not completed.");
  }

  try {
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.github.clientId,
        client_secret: config.github.clientSecret,
        code: String(req.query.code),
        redirect_uri: config.github.callbackUrl
      }),
      signal: AbortSignal.timeout(15000)
    });
    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || tokenData.error || !tokenData.access_token) {
      throw new Error("GitHub token exchange failed: " + (tokenData.error || tokenResponse.status));
    }

    const userResponse = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: "Bearer " + tokenData.access_token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      signal: AbortSignal.timeout(15000)
    });
    if (!userResponse.ok) throw new Error("GitHub user lookup failed with HTTP " + userResponse.status);
    const user = await userResponse.json();
    if (config.github.owner && String(user.login).toLowerCase() !== config.github.owner.toLowerCase()) {
      return res.status(403).send("This GitHub account is not the configured Devora owner account.");
    }
    const scopes = String(tokenData.scope || "").split(",").map(x => x.trim()).filter(Boolean);
    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
      : null;

    await supabase.saveOAuthIntegration({
      provider: "github",
      accountLabel: user.login,
      scopes,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || null,
      expiresAt,
      metadata: {
        github_user_id: user.id,
        login: user.login,
        name: user.name || null,
        avatar_url: user.avatar_url || null,
        html_url: user.html_url || null,
        token_type: tokenData.token_type || "bearer",
        refresh_token_expires_in: tokenData.refresh_token_expires_in || null
      }
    });
    await supabase.recordEvent({
      provider: "github", eventType: "oauth_connected", status: "success",
      message: "GitHub account @" + user.login + " connected.",
      metadata: { github_user_id: user.id, login: user.login }
    }).catch(() => {});

    res.type("html").send(
      "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>GitHub connected</title>" +
      "<style>body{margin:0;background:#071b3a;color:#fff;font:16px system-ui;display:grid;place-items:center;min-height:100vh}.card{max-width:460px;margin:20px;padding:28px;border:1px solid #294565;border-radius:18px;background:#102747}a{color:#8ed8b0}</style></head>" +
      "<body><main class='card'><h2>GitHub connected</h2><p>Devora has securely saved encrypted OAuth credentials for <b>@" +
      escapeHtml(user.login) + "</b>.</p><p>You can close this page and return to WhatsApp.</p><a href='/dashboard'>Return to Devora dashboard</a></main></body></html>"
    );
  } catch (error) {
    req.log?.error?.(error);
    console.error("GitHub OAuth callback failed:", error.message);
    res.status(500).send("GitHub connection failed while saving credentials. Check the Devora server logs.");
  }
});

router.get("/status", async (_req, res) => {
  try {
    if (!supabase.enabled) return res.status(503).json({ connected: false, error: "Integration database is unavailable." });
    const integration = await supabase.getIntegration("github");
    res.json({
      connected: Boolean(integration && integration.status === "connected"),
      account: integration && integration.account_label || null,
      scopes: integration && integration.scopes || [],
      expiresAt: integration && integration.token_expires_at || null
    });
  } catch (error) {
    res.status(500).json({ connected: false, error: "Could not read GitHub connection status." });
  }
});

module.exports = router;
