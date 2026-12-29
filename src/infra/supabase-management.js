"use strict";

const { getAccessToken } = require("./supabase-oauth");
const integrationStorage = require("./supabase");

const API = "https://api.supabase.com";
const TIMEOUT_MS = 30000;

// Flexi Educational Consult's intended Supabase project.
const DEFAULT_PROJECT_REF = process.env.SUPABASE_DEFAULT_PROJECT_REF || "ryvauylmymcvbvvlaceb";
const ALLOWED_PROJECT_REFS = new Set([DEFAULT_PROJECT_REF, ...(process.env.SUPABASE_ALLOWED_PROJECT_REFS || "").split(",").map(value => value.trim()).filter(Boolean)]);

function resolveProjectRef(value) {
  const projectRef = String(value || DEFAULT_PROJECT_REF).trim();
  if (!/^[a-z0-9]{20}$/.test(projectRef)) throw new Error("Invalid Supabase project reference.");
  if (!ALLOWED_PROJECT_REFS.has(projectRef)) throw new Error("Blocked Supabase project " + projectRef + ". Devora is configured for Flexi project " + DEFAULT_PROJECT_REF + ". Explicitly approve another project through SUPABASE_ALLOWED_PROJECT_REFS before using it.");
  return projectRef;
}

function cleanError(value) {
  return String(value || "Supabase Management API request failed")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(access_token|refresh_token|secret|password)\s*[:=]\s*[^\s,}]+/gi, "$1=[redacted]")
    .slice(0, 1200);
}

function redact(value, depth = 0) {
  if (depth > 8 || value == null) return value;
  if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
  if (typeof value !== "object") return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (/(?:secret|password|access.?token|refresh.?token|service.?role|anon.?key|private.?key|connection.?string|jwt.?secret)/i.test(key)) {
      output[key] = "[REDACTED]";
    } else {
      output[key] = redact(item, depth + 1);
    }
  }
  return output;
}

async function request(path, { method = "GET", query, body } = {}) {
  if (typeof path !== "string" || !path.startsWith("/v1/") ||
      path.includes("..") || path.includes("?") || path.includes("#") ||
      path.startsWith("/v1/oauth/")) {
    throw new Error("Invalid Supabase Management API path.");
  }
  if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) {
    throw new Error("Unsupported Supabase Management API method.");
  }
  const token = await getAccessToken();
  const url = new URL(API + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = raw; }
  }
  if (!response.ok) {
    const detail = data && typeof data === "object"
      ? data.message || data.error_description || data.error || data.details
      : data;
    const error = new Error("Supabase Management API HTTP " + response.status + ": " + cleanError(detail));
    error.status = response.status;
    throw error;
  }
  return redact(data);
}

async function diagnoseConnection() {
  const token = await getAccessToken();
  const credentials = await integrationStorage.getOAuthCredentials("supabase");
  if (!credentials) return { connected: false, reason: "No active Supabase OAuth grant is stored." };
  async function inspect(path) {
    const response = await fetch(API + path, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const raw = await response.text();
    let data = null;
    if (raw) { try { data = JSON.parse(raw); } catch { data = raw.slice(0, 1500); } }
    return { status: response.status, ok: response.ok, data: response.ok ? redact(data) : cleanError(typeof data === "object" && data ? JSON.stringify(data) : data) };
  }

  const [organizations, projects] = await Promise.all([
    inspect("/v1/organizations"),
    inspect("/v1/projects")
  ]);
  return {
    connected: true,
    accountLabel: credentials.accountLabel || null,
    grantedScopes: credentials.scopes || [],
    expiresAt: credentials.expiresAt || null,
    grantedProjectRefs: credentials.metadata?.project_refs ?? null,
    callbackOrganizationIds: credentials.metadata?.organization_ids || [],
    callbackOrganizationNames: credentials.metadata?.organization_slugs || [],
    organizations,
    projects
  };
}

async function executeTool(name, args = {}) {
  switch (name) {
    case "supabase_connection_diagnostics":
      return diagnoseConnection();

    case "supabase_list_organizations":
      return request("/v1/organizations");

    case "supabase_list_projects": {
      const result = await request("/v1/projects", { query: args.organization_id ? { organization_id: args.organization_id } : undefined });
      const projects = Array.isArray(result) ? result : result?.projects || [];
      const allowed = projects.filter(project => ALLOWED_PROJECT_REFS.has(String(project?.id || project?.ref || "")));
      return { projects: allowed, filtered_out: projects.length - allowed.length, preferred_project_ref: DEFAULT_PROJECT_REF };
    }

    case "supabase_get_project":
      return request("/v1/projects/" + encodeURIComponent(resolveProjectRef(args.project_ref)));

    case "supabase_get_project_health":
      return request("/v1/projects/" + encodeURIComponent(resolveProjectRef(args.project_ref)) + "/health", { query: args.services ? { services: Array.isArray(args.services) ? args.services.join(",") : args.services } : undefined });

    case "supabase_list_edge_functions":
      return request("/v1/projects/" + encodeURIComponent(resolveProjectRef(args.project_ref)) + "/functions");

    case "supabase_execute_sql":
      if (!args.query) throw new Error("query is required.");
      return request("/v1/projects/" + encodeURIComponent(resolveProjectRef(args.project_ref)) + "/database/query", { method: "POST", body: { query: args.query } });

    case "supabase_management_api": {
      if (!args.path) throw new Error("path is required.");
      const projectPrefix = "/v1/projects/";
      if (String(args.path).startsWith(projectPrefix)) {
        const projectSegment = String(args.path).slice(projectPrefix.length).split(/[/?#]/)[0];
        resolveProjectRef(decodeURIComponent(projectSegment));
      }
      return request(args.path, { method: args.method || "GET", query: args.query, body: args.body });
    }

    default:
      throw new Error("Unknown Supabase tool: " + name);
  }
}
module.exports = { request, executeTool, diagnoseConnection };
