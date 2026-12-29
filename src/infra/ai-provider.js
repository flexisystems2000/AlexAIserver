"use strict";

const config = require("../config");
const antigravity = require("./antigravity");

const MAX_TOOL_HISTORY_CHARS = 42000;
const MAX_SINGLE_TOOL_CHARS = 9000;
const MAX_PROMPT_TOKENS = 60000;
const IMPORTANT_EVIDENCE = /error|failed|failure|exception|stack|warning|status|exitcode|commit|sha|branch|repository|repo|file|path|url|test|passed|success|denied|not found|timeout|rate.?limit|quota|http\s*[45]\d\d/i;

function estimatePromptTokens(messages, tools) {
  const payload = JSON.stringify({ messages, tools: tools || [] });
  return Math.ceil(Buffer.byteLength(payload, "utf8") / 3.5);
}

function clipString(value, limit = 1400) {
  const text = String(value);
  if (text.length <= limit) return text;
  if (limit <= 0) return "";
  if (limit < 100) return text.slice(0, limit);
  const head = Math.ceil(limit * 0.72);
  const tail = Math.floor(limit * 0.18);
  return text.slice(0, head) + "\n[Middle omitted; " + text.length + " characters total.]\n" + text.slice(-tail);
}

function reduceJson(value, depth = 0) {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return clipString(value, 1200);
  if (Array.isArray(value)) {
    const items = value.slice(0, 8).map(item => reduceJson(item, depth + 1));
    if (value.length > 8) items.push("[+" + (value.length - 8) + " additional items omitted]");
    return items;
  }
  if (typeof value !== "object") return String(value);
  if (depth >= 5) return "[Nested object omitted]";
  const entries = Object.entries(value);
  const priority = key => /error|status|success|message|reason|path|file|sha|commit|branch|repository|repo|url|test|exitcode|stdout|stderr|name|id/i.test(key) ? 0 : 1;
  entries.sort((a, b) => priority(a[0]) - priority(b[0]));
  const result = {};
  for (const [key, item] of entries.slice(0, 36)) result[key] = reduceJson(item, depth + 1);
  if (entries.length > 36) result._omitted_keys = entries.length - 36;
  return result;
}

function compactToolOutput(content, allowance) {
  if (content.length <= allowance) return content;
  try {
    const parsed = JSON.parse(content);
    const compacted = JSON.stringify(reduceJson(parsed));
    if (compacted.length <= allowance) return compacted;
    if (allowance < 80) return "[Tool output omitted to fit evidence budget.]";
    return JSON.stringify({
      compacted: true,
      original_characters: content.length,
      preview: clipString(compacted, allowance - 80)
    });
  } catch {
    const lines = content.split(/\r?\n/);
    const important = lines.filter(line => IMPORTANT_EVIDENCE.test(line));
    const selected = [...lines.slice(0, 3), ...important, ...lines.slice(-3)];
    const unique = [...new Set(selected)];
    const compacted = unique.join("\n");
    return clipString(compacted || content, allowance);
  }
}

function compactMessages(messages, tools) {
  // Never truncate system instructions or user messages. Preserve the original
  // task verbatim; compact only tool evidence and older assistant narration.
  let remainingToolChars = MAX_TOOL_HISTORY_CHARS;
  const output = messages.map(message => ({ ...message }));

  for (let i = output.length - 1; i >= 0; i--) {
    const message = output[i];
    if (message.role === "tool" && typeof message.content === "string") {
      const allowance = Math.min(MAX_SINGLE_TOOL_CHARS, remainingToolChars);
      message.content = compactToolOutput(message.content, allowance);
      remainingToolChars = Math.max(0, remainingToolChars - Math.min(message.content.length, allowance));
    } else if (message.role === "assistant" && !Array.isArray(message.tool_calls) &&
      typeof message.content === "string" && message.content.length > 12000) {
      message.content = clipString(message.content, 12000);
    }
  }

  const estimate = estimatePromptTokens(output, tools);
  if (estimate > MAX_PROMPT_TOKENS) {
    throw new Error("Prompt remains above Devora's " + MAX_PROMPT_TOKENS +
      "-token safety budget after evidence compaction (" + estimate +
      " estimated tokens). The original instructions and task were preserved. Narrow the tool query or reduce loaded tool schemas.");
  }
  return output;
}

function isFallbackWorthy(error) {
  const status = Number(error.status || 0);
  return !status || [400, 401, 402, 403, 404, 408, 409, 413, 422, 425, 429].includes(status) || status >= 500;
}

async function requestFrom(provider, model, messages, tools) {
  if (!provider.baseUrl || !provider.apiKey) {
    const error = new Error(provider.name + " is not configured (missing base URL or API key).");
    error.status = 0;
    throw error;
  }
  const headers = {
    Authorization: "Bearer " + provider.apiKey,
    "Content-Type": "application/json"
  };
  if (provider.name === "openrouter") {
    headers["HTTP-Referer"] = process.env.OPENROUTER_SITE_URL || "https://devora-ai-gtoj.onrender.com";
    headers["X-Title"] = process.env.OPENROUTER_APP_NAME || "Devora AI";
  }
  const response = await fetch(provider.baseUrl + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages,
      ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
      temperature: 0.2
    }),
    signal: AbortSignal.timeout(config.ai.requestTimeoutMs)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error?.message || payload.message || provider.name + " returned HTTP " + response.status);
    error.status = response.status;
    throw error;
  }
  const message = payload.choices?.[0]?.message;
  if (!message || (typeof message.content !== "string" && !Array.isArray(message.tool_calls))) {
    const error = new Error(provider.name + " returned an invalid or empty chat-completion response.");
    error.status = 502;
    throw error;
  }
  return { message, provider: provider.name, model };
}

async function tryProvider(provider, messages, tools, failures) {
  if (!provider.apiKey) {
    failures.push({ provider: provider.name, model: null, status: 0, message: "API key not configured" });
    return null;
  }
  for (const model of provider.models) {
    try {
      const result = await requestFrom(provider, model, messages, tools);
      return { ...result, fallback: failures.length > 0, failures };
    } catch (error) {
      failures.push({
        provider: provider.name,
        model,
        status: error.status || 0,
        message: String(error.message || "Provider request failed").slice(0, 500)
      });
      if (!isFallbackWorthy(error)) return null;
    }
  }
  return null;
}

async function askModel(messages, tools) {
  const boundedMessages = compactMessages(messages, tools);
  const promptTokens = estimatePromptTokens(boundedMessages, tools);
  const largePrompt = promptTokens >= config.ai.largePromptThreshold;
  const providers = [
    { name: "xkiro", ...config.ai.xkiro },
    { name: "openrouter", ...config.ai.openrouter }
  ];

  // Fan out exactly once to every configured model. A successful response
  // does not cancel the other calls; those responses are retained as peer
  // results, while the first configured successful result remains the
  // coordinator's single authoritative response (including any tool calls).
  const candidates = providers.flatMap(provider =>
    (provider.models || []).map(model => ({ kind: "chat", provider, model }))
  );
  // Start Antigravity in the same fan-out so it is a peer, not a sequential
  // rescue call waiting for the other providers to finish.
  const requests = [
    ...candidates.map(async candidate => {
      try {
        const result = await requestFrom(candidate.provider, candidate.model, boundedMessages, tools);
        return { ok: true, result };
      } catch (error) {
        return { ok: false, failure: {
          provider: candidate.provider.name,
          model: candidate.model,
          status: Number(error.status || 0),
          message: String(error.message || "Provider request failed").slice(0, 500)
        } };
      }
    }),
    (async () => {
      try {
        return { ok: true, result: await antigravity.askModel(boundedMessages, tools, config.ai.antigravity) };
      } catch (error) {
        const providerFailures = Array.isArray(error.providerFailures) ? error.providerFailures : [{
          provider: "google-antigravity",
          model: null,
          status: Number(error.status || 0),
          message: String(error.message || "Antigravity request failed").slice(0, 500)
        }];
        return { ok: false, failures: providerFailures };
      }
    })()
  ];
  const settled = await Promise.all(requests);
  const failures = settled.flatMap(item => item.ok ? [] : (item.failures || [item.failure]));
  const successful = settled.filter(item => item.ok).map(item => item.result);
  if (successful.length) {
    const selected = successful[0];
    const peerResults = successful.map(item => ({
      provider: item.provider || "google-antigravity",
      model: item.model || null,
      message: item.message
    }));
    const peerFindings = peerResults.slice(1).map(item => {
      const content = typeof item.message?.content === "string"
        ? item.message.content
        : "";
      return content.trim()
        ? "[" + item.provider + " / " + item.model + "] " + clipString(content, 1800)
        : "";
    }).filter(Boolean);
    const coordinatedMessage = { ...selected.message };
    if (peerFindings.length) {
      coordinatedMessage.content = [
        typeof coordinatedMessage.content === "string" ? coordinatedMessage.content : "",
        "Independent peer model findings (advisory; verify before acting):",
        ...peerFindings
      ].filter(Boolean).join("\n\n");
    }
    return {
      ...selected,
      message: coordinatedMessage,
      fallback: selected.provider === "google-antigravity" || failures.length > 0,
      peerResults,
      failures,
      estimatedPromptTokens: promptTokens,
      largePrompt
    };
  }

  const error = new Error("All eligible AI providers and configured models failed. " +
    failures.map(item => item.provider + (item.model ? " (" + item.model + ")" : "") + ": " + item.message).join("; "));
  error.providerFailures = failures;
  error.estimatedPromptTokens = promptTokens;
  throw error;
}

module.exports = { askModel, estimatePromptTokens, compactMessages };
