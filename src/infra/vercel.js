"use strict";

const config = require("../config");
const sandboxAuth = require("./vercel-sandbox");

const API = "https://api.vercel.com";

function segment(value, label) {
  const text = String(value || "").trim();
  if (!text || text.length > 512) throw new Error(label + " is required and must be at most 512 characters.");
  return encodeURIComponent(text);
}

function queryString(values = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else params.set(key, String(value));
  }
  return params.toString();
}

async function request(path, { method = "GET", query, body } = {}) {
  const token = await sandboxAuth.getAccessToken();
  const defaultTeamId = path === "/v2/teams" ? undefined : config.vercel.teamId || undefined;
  const qs = queryString({ ...query, teamId: query?.teamId || defaultTeamId });
  const url = API + path + (qs ? "?" + qs : "");
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Devora-AI"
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
      ? data.error?.message || data.message || data.error || "Vercel API request failed"
      : String(data || "Vercel API request failed");
    const error = new Error("Vercel API HTTP " + response.status + ": " + String(message).slice(0, 500));
    error.status = response.status;
    throw error;
  }
  return data;
}

async function listTeams({ limit = 20 } = {}) {
  return request("/v2/teams", { query: { limit: Math.min(Math.max(Number(limit) || 20, 1), 100) } });
}

async function listProjects({ search, limit = 20, from, repo, repoUrl } = {}) {
  return request("/v10/projects", {
    query: { search, limit: Math.min(Math.max(Number(limit) || 20, 1), 100), from, repo, repoUrl }
  });
}

async function getProject({ project }) {
  return request("/v9/projects/" + segment(project, "project"));
}

async function createProject({ name, framework, rootDirectory, buildCommand, gitRepository } = {}) {
  if (!name) throw new Error("Project name is required.");
  return request("/v10/projects", {
    method: "POST",
    body: { name, ...(framework ? { framework } : {}), ...(rootDirectory ? { rootDirectory } : {}),
      ...(buildCommand ? { buildCommand } : {}), ...(gitRepository ? { gitRepository } : {}) }
  });
}

async function updateProject({ project, requestBody } = {}) {
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
    throw new Error("requestBody must be a JSON object containing the project settings to update.");
  }
  return request("/v9/projects/" + segment(project, "project"), { method: "PATCH", body: requestBody });
}

async function listDeployments({ projectId, branch, target, state, limit = 20, from, to, sha } = {}) {
  if (!projectId && !branch && !sha) throw new Error("Provide projectId, branch or sha to scope deployment history.");
  return request("/v7/deployments", {
    query: { projectId, branch, target, state, limit: Math.min(Math.max(Number(limit) || 20, 1), 100), from, to, sha }
  });
}

async function getDeployment({ deployment }) {
  return request("/v13/deployments/" + segment(deployment, "deployment"));
}

async function cancelDeployment({ deploymentId }) {
  return request("/v12/deployments/" + segment(deploymentId, "deploymentId") + "/cancel", { method: "PATCH", body: {} });
}

async function listProjectDomains({ project }) {
  return request("/v9/projects/" + segment(project, "project") + "/domains");
}

async function getProjectDomain({ project, domain }) {
  return request("/v9/projects/" + segment(project, "project") + "/domains/" + segment(domain, "domain"));
}

async function verifyProjectDomain({ project, domain }) {
  return request("/v9/projects/" + segment(project, "project") + "/domains/" + segment(domain, "domain") + "/verify", { method: "POST" });
}

async function addProjectDomain({ project, domain, redirect, gitBranch }) {
  if (!domain || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain)) {
    throw new Error("A valid domain name is required.");
  }
  return request("/v10/projects/" + segment(project, "project") + "/domains", {
    method: "POST", body: { name: domain, ...(redirect ? { redirect } : {}), ...(gitBranch ? { gitBranch } : {}) }
  });
}

async function removeProjectDomain({ project, domain }) {
  return request("/v9/projects/" + segment(project, "project") + "/domains/" + segment(domain, "domain"), {
    method: "DELETE"
  });
}

async function listSandboxes({ project, limit = 20, cursor, sortBy = "createdAt", sortOrder = "desc", namePrefix, status } = {}) {
  const projectId = project || config.vercel.projectId;
  if (!projectId) throw new Error("project is required or VERCEL_PROJECT_ID must be configured.");
  return request("/v2/sandboxes", {
    query: { project: projectId, limit: Math.min(Math.max(Number(limit) || 20, 1), 50), cursor, sortBy, sortOrder, namePrefix, status }
  });
}

async function createNamedSandbox({ project, name, image, region, timeout = 1800000, persistent = true, vcpus = 2, memory = 4096, source, env, networkPolicy } = {}) {
  const projectId = project || config.vercel.projectId;
  if (!projectId) throw new Error("project is required or VERCEL_PROJECT_ID must be configured.");
  if (!name || !/^[A-Za-z0-9_-]{1,128}$/.test(name)) throw new Error("Sandbox name must contain only letters, numbers, underscores or hyphens.");
  const cpu = Math.max(1, Number(vcpus) || 2);
  if (cpu !== 1 && cpu % 2 !== 0) throw new Error("Vercel Sandbox vCPUs must be 1 or an even number.");
  const ram = Number(memory) || cpu * 2048;
  if (ram !== cpu * 2048) throw new Error("Vercel Sandbox memory must equal vCPUs multiplied by 2048 MB.");
  const body = {
    name,
    ...(image ? { image } : {}),
    ...(region ? { region } : {}),
    timeout: Math.min(Math.max(Number(timeout) || 1800000, 1000), 86400000),
    persistent: Boolean(persistent),
    resources: { vcpus: cpu, memory: ram },
    ...(source ? { source } : {}),
    ...(env ? { env } : {}),
    ...(networkPolicy ? { networkPolicy } : {})
  };
  return request("/v4/sandboxes", { method: "POST", body: { ...body, projectId } });
}

async function getNamedSandbox({ project, name }) {
  const projectId = project || config.vercel.projectId;
  if (!projectId) throw new Error("project is required or VERCEL_PROJECT_ID must be configured.");
  return request("/v2/sandboxes/" + segment(name, "name"), { query: { projectId } });
}

async function listSandboxSessions({ project, name, limit = 20, cursor, sortOrder = "desc" } = {}) {
  const projectId = project || config.vercel.projectId;
  if (!projectId) throw new Error("project is required or VERCEL_PROJECT_ID must be configured.");
  return request("/v2/sandboxes/sessions", {
    query: { project: projectId, name, limit: Math.min(Math.max(Number(limit) || 20, 1), 50), cursor, sortOrder }
  });
}

async function stopSandboxSession({ sessionId }) {
  return request("/v2/sandboxes/sessions/" + segment(sessionId, "sessionId") + "/stop", { method: "POST" });
}

async function deleteNamedSandbox({ project, name }) {
  const projectId = project || config.vercel.projectId;
  if (!projectId) throw new Error("project is required or VERCEL_PROJECT_ID must be configured.");
  return request("/v2/sandboxes/" + segment(name, "name"), { method: "DELETE", query: { projectId, synchronous: true } });
}

const handlers = {
  vercel_list_teams: listTeams,
  vercel_list_projects: listProjects,
  vercel_get_project: getProject,
  vercel_create_project: createProject,
  vercel_update_project: updateProject,
  vercel_list_deployments: listDeployments,
  vercel_get_deployment: getDeployment,
  vercel_cancel_deployment: cancelDeployment,
  vercel_list_project_domains: listProjectDomains,
  vercel_get_project_domain: getProjectDomain,
  vercel_verify_project_domain: verifyProjectDomain,
  vercel_add_project_domain: addProjectDomain,
  vercel_remove_project_domain: removeProjectDomain,
  vercel_list_sandboxes: listSandboxes,
  vercel_create_named_sandbox: createNamedSandbox,
  vercel_list_sandbox_sessions: listSandboxSessions,
  vercel_get_named_sandbox: getNamedSandbox,
  vercel_stop_sandbox_session: stopSandboxSession,
  vercel_delete_named_sandbox: deleteNamedSandbox
};

async function executeTool(name, args) {
  const handler = handlers[name];
  if (!handler) throw new Error("Unsupported Vercel tool: " + name);
  return handler(args || {});
}

module.exports = {
  request, listTeams, listProjects, getProject, createProject, updateProject, listDeployments, getDeployment,
  cancelDeployment, listProjectDomains, getProjectDomain, verifyProjectDomain, addProjectDomain,
  removeProjectDomain, listSandboxes, listSandboxSessions, createNamedSandbox, getNamedSandbox,
  stopSandboxSession, deleteNamedSandbox, executeTool
};
