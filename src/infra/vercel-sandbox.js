"use strict";

const crypto = require("node:crypto");
const config = require("../config");
const supabase = require("./supabase");

let activeSandbox = null;
let activeSandboxName = null;
let creation = null;

async function getAccessToken() {
  const row = await supabase.getIntegration("vercel");
  const installationId = row && row.metadata && row.metadata.installation_id;
  if (!row || row.status !== "connected" || !installationId) {
    throw new Error("Vercel is not installed. Connect it from the Devora dashboard first.");
  }
  if (!config.vercel.clientId || !config.vercel.clientSecret) {
    throw new Error("Vercel OAuth credentials are missing from Render.");
  }
  const expires = row.token_expires_at ? Date.parse(row.token_expires_at) : 0;
  if (expires > Date.now() + 90000 && row.access_token_ciphertext) {
    return supabase.getOAuthAccessToken("vercel");
  }

  const basic = Buffer.from(config.vercel.clientId + ":" + config.vercel.clientSecret).toString("base64");
  const form = new URLSearchParams({ grant_type: "client_credentials", installation_id: installationId });
  const response = await fetch("https://api.vercel.com/v2/oauth/access_token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + basic,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: form,
    signal: AbortSignal.timeout(20000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error("Vercel short-lived token renewal failed (HTTP " + response.status + "): " +
      String(data.error_description || data.error || data.message || "unknown response").slice(0, 300));
  }
  const expiresAt = new Date(Date.now() + Number(data.expires_in || 3600) * 1000).toISOString();
  await supabase.saveOAuthIntegration({
    provider: "vercel",
    accountLabel: row.account_label,
    scopes: row.scopes || [],
    accessToken: data.access_token,
    refreshToken: null,
    expiresAt,
    metadata: row.metadata || {}
  });
  return data.access_token;
}

async function createSandbox() {
  if (!config.vercel.teamId || !config.vercel.projectId) {
    throw new Error("VERCEL_TEAM_ID and VERCEL_PROJECT_ID are required.");
  }
  const token = await getAccessToken();
  const { Sandbox } = await import("@vercel/sandbox");
  const name = "devora-" + Date.now().toString(36) + "-" + crypto.randomBytes(3).toString("hex");
  const instance = await Sandbox.create({
    name,
    token,
    teamId: config.vercel.teamId,
    projectId: config.vercel.projectId,
    image: "vercel/sandbox/node:24",
    timeout: 30 * 60 * 1000,
    persistent: false,
    resources: { vcpus: 2, memory: 4096 }
  });
  activeSandbox = instance;
  activeSandboxName = name;
  return instance;
}

async function getSandbox() {
  if (activeSandbox) return activeSandbox;
  if (creation) return creation;
  creation = createSandbox().finally(() => { creation = null; });
  return creation;
}

async function run(command, options = {}) {
  if (typeof command !== "string" || !command.trim()) throw new Error("A shell command is required.");
  const instance = await getSandbox();
  const result = await instance.runCommand("bash", ["-lc", command]);
  const output = {
    stdout: String(await result.stdout() || "").slice(0, 18000),
    stderr: String(await result.stderr() || "").slice(0, 8000),
    exitCode: result.exitCode,
    sandbox: activeSandboxName,
    background: false
  };
  if (!options.keepAlive) await stop();
  return output;
}

async function stop() {
  if (!activeSandbox) return { stopped: true, active: false };
  const instance = activeSandbox;
  const name = activeSandboxName;
  activeSandbox = null;
  activeSandboxName = null;
  await instance.stop();
  return { stopped: true, active: false, name };
}

async function status() {
  let connected = false;
  let error = null;
  try { await getAccessToken(); connected = true; }
  catch (err) { error = err.message; }
  return {
    configured: Boolean(config.vercel.clientId && config.vercel.clientSecret && config.vercel.teamId && config.vercel.projectId),
    connected,
    sandboxProjectId: config.vercel.projectId || null,
    activeSandbox: activeSandboxName,
    error
  };
}

module.exports = { run, stop, status, getAccessToken };
