"use strict";

const config = require("../config");
const supabase = require("./supabase");

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";

function encodePath(value) {
  return String(value).split("/").map(part => encodeURIComponent(part)).join("/");
}

async function accessToken() {
  const row = await supabase.getIntegration("github");
  if (!row || row.status !== "connected" || !row.access_token_ciphertext) {
    throw new Error("GitHub is not connected. Connect it from the Devora dashboard first.");
  }

  const expiresAt = row.token_expires_at ? Date.parse(row.token_expires_at) : 0;
  if (expiresAt && expiresAt <= Date.now() + 5 * 60 * 1000 && !row.refresh_token_ciphertext) {
    throw new Error("GitHub access token has expired. Reconnect GitHub from the Devora dashboard.");
  }
  if (expiresAt && expiresAt <= Date.now() + 5 * 60 * 1000 && row.refresh_token_ciphertext) {
    const refreshToken = supabase.decryptSecret
      ? supabase.decryptSecret(row.refresh_token_ciphertext)
      : null;
    if (!refreshToken) throw new Error("GitHub access token has expired and its refresh token cannot be read.");
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.github.clientId,
        client_secret: config.github.clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json();
    if (!response.ok || data.error || !data.access_token) {
      throw new Error("GitHub token refresh failed: " + (data.error_description || data.error || response.status));
    }
    const expires = data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000).toISOString() : null;
    const refreshExpires = data.refresh_token_expires_in || null;
    await supabase.saveOAuthIntegration({
      provider: "github",
      accountLabel: row.account_label,
      scopes: row.scopes || [],
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken,
      expiresAt: expires,
      metadata: { ...(row.metadata || {}), refreshed_at: new Date().toISOString(), refresh_token_expires_in: refreshExpires }
    });
    return data.access_token;
  }

  return supabase.getOAuthAccessToken("github");
}

async function request(path, { method = "GET", query, body } = {}) {
  const token = await accessToken();
  const url = new URL(API + path);
  if (query && typeof query === "object") {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
      }
    }
  }
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": API_VERSION,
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
    const detail = data && typeof data === "object" ? data.message : String(data || "GitHub API request failed");
    const error = new Error("GitHub API HTTP " + response.status + ": " + detail);
    error.status = response.status;
    error.documentation_url = data && data.documentation_url;
    throw error;
  }
  return data;
}

function repository(value) {
  const repo = String(value || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("repository_full_name must use owner/repository format.");
  }
  return repo;
}

async function listRepositories({ affiliation = "owner,collaborator,organization_member", sort = "updated", per_page = 30, page = 1 } = {}) {
  // Do not accept visibility from the model. Always request all accessible
  // repositories so malformed enum arguments cannot break repository discovery.
  return request("/user/repos", { query: { visibility: "all", affiliation, sort, per_page: Math.min(Math.max(Number(per_page) || 30, 1), 100), page } });
}

async function getRepository({ repository_full_name }) {
  return request("/repos/" + encodePath(repository(repository_full_name)));
}

async function getFile({ repository_full_name, path, ref }) {
  if (!path) throw new Error("path is required.");
  const data = await request("/repos/" + encodePath(repository(repository_full_name)) + "/contents/" + encodePath(path), {
    query: { ref }
  });
  if (Array.isArray(data)) return data.map(item => ({
    name: item.name, path: item.path, type: item.type, size: item.size, sha: item.sha, html_url: item.html_url
  }));
  if (data.type !== "file") return data;
  if (data.encoding === "base64" && data.content) {
    data.decoded_content = Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8");
    delete data.content;
  }
  return data;
}

async function getTree({ repository_full_name, tree_sha, recursive = true }) {
  const repo = repository(repository_full_name);
  let resolvedSha = String(tree_sha || "").trim();
  if (!/^[a-f0-9]{40}$/i.test(resolvedSha)) {
    const branch = !resolvedSha || resolvedSha === "HEAD"
      ? (await getRepository({ repository_full_name: repo })).default_branch
      : resolvedSha;
    const ref = await request("/repos/" + encodePath(repo) + "/git/ref/heads/" + encodePath(branch));
    resolvedSha = ref.object.sha;
  }
  const result = await request("/repos/" + encodePath(repo) + "/git/trees/" + encodeURIComponent(resolvedSha), {
    query: { recursive: recursive ? "1" : "0" }
  });
  if (Array.isArray(result.tree) && result.tree.length > 500) {
    result.tree = result.tree.slice(0, 500);
    result.results_truncated = true;
  }
  return result;
}

async function putFile({ repository_full_name, path, content, message, branch, sha }) {
  if (!path || typeof content !== "string" || !message) throw new Error("path, content and message are required.");
  const body = { message, content, ...(branch ? { branch } : {}), ...(sha ? { sha } : {}) };
  return request("/repos/" + encodePath(repository(repository_full_name)) + "/contents/" + encodePath(path), {
    method: "PUT", body
  });
}

async function deleteFile({ repository_full_name, path, message, branch, sha }) {
  if (!path || !message || !sha) throw new Error("path, message and current file sha are required to delete a file.");
  return request("/repos/" + encodePath(repository(repository_full_name)) + "/contents/" + encodePath(path), {
    method: "DELETE", body: { message, sha, ...(branch ? { branch } : {}) }
  });
}

async function createBranch({ repository_full_name, branch_name, base_ref }) {
  if (!branch_name || !base_ref) throw new Error("branch_name and base_ref are required.");
  const repo = encodePath(repository(repository_full_name));
  const base = await request("/repos/" + repo + "/git/ref/heads/" + encodePath(base_ref));
  return request("/repos/" + repo + "/git/refs", {
    method: "POST", body: { ref: "refs/heads/" + branch_name, sha: base.object.sha }
  });
}

async function listCommits({ repository_full_name, sha, path, per_page = 20, page = 1 }) {
  return request("/repos/" + encodePath(repository(repository_full_name)) + "/commits", {
    query: { sha, path, per_page: Math.min(Math.max(Number(per_page) || 20, 1), 100), page }
  });
}

async function listIssues({ repository_full_name, state = "open", per_page = 30, page = 1, labels }) {
  const issues = await request("/repos/" + encodePath(repository(repository_full_name)) + "/issues", {
    query: { state, per_page: Math.min(Math.max(Number(per_page) || 30, 1), 100), page, labels }
  });
  return Array.isArray(issues) ? issues.filter(item => !item.pull_request) : issues;
}

async function createIssue({ repository_full_name, title, body, labels, assignees }) {
  if (!title) throw new Error("title is required.");
  return request("/repos/" + encodePath(repository(repository_full_name)) + "/issues", {
    method: "POST", body: { title, body, labels, assignees }
  });
}

async function updateIssue({ repository_full_name, issue_number, title, body, state, labels, assignees }) {
  if (!Number.isInteger(Number(issue_number))) throw new Error("issue_number must be an integer.");
  const update = {};
  for (const key of ["title", "body", "state", "labels", "assignees"]) {
    if (arguments[0][key] !== undefined) update[key] = arguments[0][key];
  }
  return request("/repos/" + encodePath(repository(repository_full_name)) + "/issues/" + Number(issue_number), {
    method: "PATCH", body: update
  });
}

async function searchCode({ query, per_page = 20, page = 1 }) {
  if (!query) throw new Error("query is required.");
  return request("/search/code", { query: { q: query, per_page: Math.min(Math.max(Number(per_page) || 20, 1), 100), page } });
}

async function getAuthenticatedUser() {
  return request("/user");
}

const toolHandlers = {
  github_list_repositories: listRepositories,
  github_get_repository: getRepository,
  github_get_file: getFile,
  github_get_tree: getTree,
  github_put_file: putFile,
  github_delete_file: deleteFile,
  github_create_branch: createBranch,
  github_list_commits: listCommits,
  github_list_issues: listIssues,
  github_create_issue: createIssue,
  github_update_issue: updateIssue,
  github_search_code: searchCode,
  github_get_authenticated_user: getAuthenticatedUser
};

async function executeTool(name, args) {
  const handler = toolHandlers[name];
  if (!handler) throw new Error("Unsupported GitHub tool: " + name);
  return handler(args || {});
}

module.exports = {
  listRepositories, getRepository, getFile, getTree, putFile, deleteFile,
  createBranch, listCommits, listIssues, createIssue, updateIssue,
  searchCode, getAuthenticatedUser, executeTool
};
