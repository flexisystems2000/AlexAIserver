"use strict";

const { getAccessToken } = require("./supabase-oauth");

const API = "https://api.supabase.com";
const TIMEOUT_MS = 30000;

function cleanError(value) {
  return String(value || "Supabase Management API request failed")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(access_token|refresh_token|secret|password)\s*[:=]\s*[^\s,}]+/gi, "$1=[redacted]")
    .slice(0, 1200);
}

async function request(path, { method = "GET", query, body } = {}) {
  if (!path.startsWith("/v1/") || path.includes("..")) {
    throw new Error("Invalid Supabase Management API path.");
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
  return data;
}

async function executeTool(name, args = {}) {
  switch (name) {
    case "supabase_list_organizations":
      return request("/v1/organizations");

    case "supabase_list_projects":
      return request("/v1/projects", {
        query: args.organization_id ? { organization_id: args.organization_id } : undefined
      });

    case "supabase_get_project":
      if (!args.project_ref) throw new Error("project_ref is required.");
      return request("/v1/projects/" + encodeURIComponent(args.project_ref));

    case "supabase_get_project_health":
      if (!args.project_ref) throw new Error("project_ref is required.");
      return request("/v1/projects/" + encodeURIComponent(args.project_ref) + "/health", {
        query: args.services ? { services: Array.isArray(args.services) ? args.services.join(",") : args.services } : undefined
      });

    case "supabase_list_edge_functions":
      if (!args.project_ref) throw new Error("project_ref is required.");
      return request("/v1/projects/" + encodeURIComponent(args.project_ref) + "/functions");

    case "supabase_execute_sql":
      if (!args.project_ref || !args.query) throw new Error("project_ref and query are required.");
      return request("/v1/projects/" + encodeURIComponent(args.project_ref) + "/database/query", {
        method: "POST",
        body: { query: args.query }
      });

    default:
      throw new Error("Unknown Supabase tool: " + name);
  }
}

module.exports = { request, executeTool };
