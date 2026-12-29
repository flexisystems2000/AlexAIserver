"use strict";

const { askModel } = require("../src/infra/antigravity");

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("Required environment variable " + name + " is missing.");
  return value;
}

async function githubRequest(method, url, token, body) {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "Devora-Antigravity-Smoke-Test"
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!response.ok) {
    throw new Error("GitHub API returned HTTP " + response.status + " for " + method + " " + url.split("?")[0]);
  }
  return data;
}

async function main() {
  const apiKey = required("GEMINI_API_KEY");
  const githubToken = required("GITHUB_TOKEN");
  const repository = required("GITHUB_REPOSITORY");
  const runId = required("GITHUB_RUN_ID");
  const attempt = process.env.GITHUB_RUN_ATTEMPT || "1";
  const [owner, repo] = repository.split("/");
  const apiRoot = "https://api.github.com/repos/" + owner + "/" + repo;
  const branch = "test/antigravity-live-" + runId + "-" + attempt;
  const path = "tests/antigravity-live-smoke-" + runId + ".txt";
  const content = "Google Antigravity hosted-agent tool round-trip verified in GitHub Actions run " + runId + ".\n";
  const message = "Verify Antigravity live tool round-trip (" + runId + ")";

  const mainRef = await githubRequest("GET", apiRoot + "/git/ref/heads/main", githubToken);
  await githubRequest("POST", apiRoot + "/git/refs", githubToken, {
    ref: "refs/heads/" + branch,
    sha: mainRef.object.sha
  });

  const tools = [{
    type: "function",
    function: {
      name: "github_commit_files",
      description: "Create a direct Git commit on the supplied test branch. Do not create a pull request.",
      parameters: {
        type: "object",
        properties: {
          repository_full_name: { type: "string" },
          branch: { type: "string" },
          path: { type: "string" },
          content: { type: "string" },
          message: { type: "string" }
        },
        required: ["repository_full_name", "branch", "path", "content", "message"],
        additionalProperties: false
      }
    }
  }];

  const messages = [
    {
      role: "system",
      content: "You are Devora, an autonomous coding agent. You must use the github_commit_files function exactly once to commit the requested file. Do not claim success until the function result contains a commit SHA. Do not create a pull request."
    },
    {
      role: "user",
      content: "Use github_commit_files to create exactly this file in repository " + repository +
        ", branch " + branch + ": path " + path + ". Its complete content must be " +
        JSON.stringify(content) + ". Commit message: " + message +
        ". Do not use another repository, branch, or file path."
    }
  ];

  const settings = {
    apiKey,
    agentModel: process.env.ANTIGRAVITY_AGENT_MODEL || "gemini-3.8-flash",
    maxRetries: 2,
    requestTimeoutMs: Number(process.env.ANTIGRAVITY_REQUEST_TIMEOUT_MS || 300000)
  };

  const first = await askModel(messages, tools, settings);
  const calls = first.message?.tool_calls || [];
  if (calls.length !== 1 || calls[0].function?.name !== "github_commit_files") {
    const diagnostic = {
      configured_model: settings.agentModel,
      actual_model: first.model || "",
      provider: first.provider || "",
      interaction_id: first.interactionId || "",
      interaction_status: first.interactionStatus || "",
      fallback_failures: (first.failures || []).map(item => ({
        model: item.model,
        status: item.status,
        reason: item.reason,
        message: item.message,
        interaction_status: item.interaction_status || "",
        poll_count: item.poll_count || 0,
        elapsed_seconds: item.elapsed_seconds || 0
      })),
      assistant_message_keys: Object.keys(first.message || {}),
      tool_call_count: calls.length,
      returned_tool_names: calls.map(item => item.function?.name || ""),
      assistant_text: String(first.message?.content || "").slice(0, 1800)
    };
    process.stderr.write("ANTIGRAVITY_RESPONSE_DIAGNOSTIC: " + JSON.stringify(diagnostic) + "\\n");
    throw new Error("Antigravity did not return exactly one github_commit_files tool call.");
  }

  const call = calls[0];
  if (!call.id) throw new Error("Antigravity function call did not include a call ID.");
  const args = JSON.parse(call.function.arguments || "{}");
  const expected = {
    repository_full_name: repository,
    branch,
    path,
    content,
    message
  };
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(args).sort();
  const normalizedArgs = { ...args };
  // Hosted agents may add sentence-ending punctuation to a natural-language
  // commit message. Normalize that one harmless formatting difference only;
  // repository, branch, path, content, and all keys remain exact.
  if (typeof normalizedArgs.message === "string") {
    normalizedArgs.message = normalizedArgs.message.replace(/[.!?]$/, "");
  }
  const mismatches = expectedKeys
    .filter(key => normalizedArgs[key] !== expected[key])
    .map(key => ({
      key,
      expected: String(expected[key]).slice(0, 240),
      actual: args[key] === undefined ? "<missing>" : String(args[key]).slice(0, 240)
    }));
  const extraKeys = actualKeys.filter(key => !Object.prototype.hasOwnProperty.call(expected, key));
  if (mismatches.length || extraKeys.length) {
    process.stderr.write("ANTIGRAVITY_TOOL_ARGUMENT_DIAGNOSTIC: " + JSON.stringify({
      expected_keys: expectedKeys,
      actual_keys: actualKeys,
      mismatches,
      extra_keys: extraKeys
    }) + "\\n");
    throw new Error("Antigravity returned function arguments outside the smoke-test allowlist.");
  }

  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const commitResult = await githubRequest(
    "PUT",
    apiRoot + "/contents/" + encodedPath,
    githubToken,
    {
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
      branch
    }
  );
  const commitSha = commitResult.commit?.sha;
  if (!commitSha) throw new Error("GitHub returned no commit SHA.");

  const verified = await githubRequest(
    "GET",
    apiRoot + "/contents/" + encodedPath + "?ref=" + encodeURIComponent(branch),
    githubToken
  );
  const verifiedContent = Buffer.from(verified.content || "", "base64").toString("utf8");
  if (verifiedContent !== content) {
    throw new Error("GitHub file verification did not match the committed smoke-test content.");
  }

  const toolResult = {
    role: "tool",
    tool_call_id: call.id,
    content: JSON.stringify({
      success: true,
      commit_sha: commitSha,
      branch,
      pull_request_created: false
    })
  };
  const second = await askModel(
    [...messages, first.message, toolResult],
    tools,
    settings
  );
  if (!second.message?.content) {
    throw new Error("Antigravity did not return a final response after the GitHub tool result.");
  }

  process.stdout.write([
    "ANTIGRAVITY_LIVE_SMOKE_OK",
    "provider=google-antigravity",
    "configured_model=" + settings.agentModel,
    "first_model=" + first.model,
    "first_model_failures=" + JSON.stringify((first.failures || []).map(item => ({
      model: item.model, status: item.status, reason: item.reason, message: item.message
    }))),
    "continuation_model=" + second.model,
    "continuation_model_failures=" + JSON.stringify((second.failures || []).map(item => ({
      model: item.model, status: item.status, reason: item.reason, message: item.message
    }))),
    "repository=" + repository,
    "branch=" + branch,
    "path=" + path,
    "commit_sha=" + commitSha,
    "pull_request_created=false",
    "tool_result_round_trip=passed",
    "final_response=" + second.message.content.slice(0, 500)
  ].join("\n") + "\n");
}

main().catch(error => {
  process.stderr.write("ANTIGRAVITY_LIVE_SMOKE_FAILED: " + String(error.message || error).slice(0, 1200) + "\n");
  if (Array.isArray(error.providerFailures)) {
    for (const failure of error.providerFailures) {
      const diagnostic = {
        provider: failure.provider,
        model: failure.model,
        status: failure.status,
        reason: failure.reason,
        message: failure.message,
        exception_type: failure.exception_type,
        response_body: failure.response_body,
        response_headers: failure.response_headers,
        response_url: failure.response_url,
        response_method: failure.response_method,
        response_type: failure.response_type,
        exception_attributes: failure.exception_attributes
      };
      process.stderr.write("ANTIGRAVITY_PROVIDER_FAILURE: " + JSON.stringify(diagnostic).slice(0, 3500) + "\n");
    }
  }
  process.exitCode = 1;
});
