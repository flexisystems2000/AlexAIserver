"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");

const PRIMARY_MODEL = "gemini-3.8-flash";
const FALLBACK_MODEL = "gemini-3.5-flash-lite";
const ALLOWED_THINKING_LEVELS = new Set(["low", "medium", "high"]);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function classifyError(error) {
  const status = Number(error?.status || 0);
  const reason = String(error?.reason || "");
  const message = String(error?.message || "");
  const combined = (reason + " " + message).toLowerCase();
  const quotaExhausted = status === 429 &&
    /(quota|daily limit|resource_exhausted|exhausted|zero quota|limit: 0)/i.test(combined);

  if (quotaExhausted) return "quota_exhausted";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "server_error";
  if (status === 400) return "invalid_request";
  if (status === 401 || status === 403) return "authentication_error";
  if (status === 404) return "model_unavailable";
  if (!status) return "transport_or_client_error";
  return "non_retryable_error";
}

function runWorker(payload, options = {}) {
  const python = process.env.DEVORA_PYTHON_BIN || "python3";
  const script = path.join(__dirname, "antigravity_worker.py");
  const timeoutMs = Number(options.timeoutMs || 90000);

  return new Promise((resolve, reject) => {
    const child = spawn(python, [script], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finishReject(Object.assign(new Error("Antigravity worker timed out."), { status: 408 }));
    }, timeoutMs);

    function finishResolve(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }
    function finishReject(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => {
      finishReject(Object.assign(new Error("Could not start the Antigravity Python worker: " + error.message), { status: 0 }));
    });
    child.on("close", code => {
      if (settled) return;
      if (code !== 0) {
        finishReject(Object.assign(new Error("Antigravity worker exited unexpectedly."), { status: 0 }));
        return;
      }
      let result;
      try { result = JSON.parse(stdout); }
      catch {
        finishReject(Object.assign(new Error("Antigravity worker returned invalid JSON."), { status: 502 }));
        return;
      }
      if (!result.ok) {
        const error = new Error(result.error?.message || "Google Antigravity request failed.");
        error.status = Number(result.error?.status || 0);
        error.reason = result.error?.reason || "";
        error.responseBody = result.error?.response_body || "";
        error.responseHeaders = result.error?.response_headers || {};
        error.responseUrl = result.error?.response_url || "";
        error.responseMethod = result.error?.response_method || "";
        error.exceptionType = result.error?.exception_type || "";
        error.responseType = result.error?.response_type || "";
        error.exceptionAttributes = result.error?.exception_attributes || [];
        finishReject(error);
        return;
      }
      finishResolve(result);
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function toAssistantMessage(interaction) {
  const steps = Array.isArray(interaction.steps) ? interaction.steps : [];
  const calls = steps.filter(step => step?.type === "function_call").map(step => ({
    id: String(step.id),
    type: "function",
    function: {
      name: String(step.name),
      arguments: JSON.stringify(step.arguments || {})
    }
  }));
  const content = typeof interaction.output_text === "string"
    ? interaction.output_text
    : steps.filter(step => step?.type === "model_output")
      .flatMap(step => Array.isArray(step.content) ? step.content : [])
      .filter(part => part?.type === "text")
      .map(part => part.text || "")
      .join("");
  return {
    role: "assistant",
    content: content || "",
    ...(calls.length ? { tool_calls: calls } : {})
  };
}

async function askModel(messages, tools, settings = {}) {
  const thinkingLevel = String(settings.thinkingLevel || "medium").toLowerCase();
  if (!ALLOWED_THINKING_LEVELS.has(thinkingLevel)) {
    throw new Error("ANTIGRAVITY_THINKING_LEVEL must be low, medium or high.");
  }
  if (!settings.apiKey) {
    throw new Error("Google Antigravity is not configured (GEMINI_API_KEY is missing).");
  }

  const maxRetries = Math.max(0, Math.min(Number(settings.maxRetries ?? 2), 3));
  const failures = [];
  const worker = typeof settings.worker === "function" ? settings.worker : runWorker;

  for (const model of [PRIMARY_MODEL, FALLBACK_MODEL]) {
    let attempt = 0;
    while (true) {
      try {
        const result = await worker({
          model,
          thinking_level: thinkingLevel,
          messages,
          tools
        }, { timeoutMs: settings.requestTimeoutMs });
        const status = String(result.interaction?.status || "");
        if (["failed", "incomplete", "budget_exceeded", "cancelled"].includes(status)) {
          const details = result.interaction?.errors || [];
          const error = new Error("Antigravity interaction ended with status " + status + ": " + JSON.stringify(details).slice(0, 900));
          error.status = status === "budget_exceeded" ? 429 : 502;
          error.reason = status.toUpperCase();
          throw error;
        }
        return {
          message: toAssistantMessage(result.interaction),
          provider: "google-antigravity",
          model,
          interactionId: result.interaction?.id || null,
          fallback: true,
          failures
        };
      } catch (error) {
        const classification = classifyError(error);
        failures.push({
          provider: "google-antigravity",
          model,
          status: Number(error.status || 0),
          reason: String(error.reason || classification).slice(0, 160),
          message: String(error.message || "Antigravity request failed").slice(0, 500),
          response_body: String(error.responseBody || "").slice(0, 1200),
          response_headers: error.responseHeaders || {},
          response_url: String(error.responseUrl || "").slice(0, 500),
          response_method: String(error.responseMethod || "").slice(0, 12),
          exception_type: String(error.exceptionType || ""),
          response_type: String(error.responseType || ""),
          exception_attributes: Array.isArray(error.exceptionAttributes)
            ? error.exceptionAttributes.slice(0, 40)
            : []
        });

        if (classification === "invalid_request" || classification === "authentication_error") {
          error.providerFailures = failures;
          throw error;
        }
        if (classification === "quota_exhausted" || classification === "model_unavailable") {
          break;
        }
        if (classification === "rate_limited" || classification === "server_error" || classification === "transport_or_client_error") {
          if (attempt < maxRetries) {
            const base = Math.min(8000, 500 * (2 ** attempt));
            const jitter = Math.floor(Math.random() * Math.max(1, base / 3));
            attempt += 1;
            await sleep(base + jitter);
            continue;
          }
        }
        break;
      }
    }
  }

  const error = new Error("Google Antigravity and its fallback model both failed.");
  error.providerFailures = failures;
  throw error;
}

module.exports = { askModel, classifyError, toAssistantMessage, runWorker };
