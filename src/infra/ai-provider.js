"use strict";

const config = require("../config");
const antigravity = require("./antigravity");

const MAX_TOOL_HISTORY_CHARS = 42000;
const MAX_SINGLE_TOOL_CHARS = 9000;
const MAX_MESSAGE_CONTENT_CHARS = 16000;
const MAX_PROMPT_TOKENS = 60000;

function estimatePromptTokens(messages, tools) {
  // Conservative heuristic, not a provider tokenizer. Includes tool schemas and message metadata.
  const payload = JSON.stringify({ messages, tools: tools || [] });
  return Math.ceil(Buffer.byteLength(payload, "utf8") / 3.5);
}

function compactMessages(messages, tools) {
  // Keep the newest tool evidence and preserve every tool_call_id pairing.
  let remainingToolChars = MAX_TOOL_HISTORY_CHARS;
  const output = messages.map(message => ({ ...message }));
  for (let i = output.length - 1; i >= 0; i--) {
    const message = output[i];
    if (message.role === "tool" && typeof message.content === "string") {
      const originalLength = message.content.length;
      const allowance = Math.min(MAX_SINGLE_TOOL_CHARS, remainingToolChars);
      if (originalLength > allowance) {
        message.content = allowance > 0
          ? message.content.slice(0, allowance) + "\n[Tool output shortened; original length " + originalLength + " characters.]"
          : "[Earlier tool output omitted; original length " + originalLength + " characters.]";
      }
      remainingToolChars = Math.max(0, remainingToolChars - Math.min(originalLength, allowance));
    } else if (typeof message.content === "string" && message.content.length > MAX_MESSAGE_CONTENT_CHARS) {
      message.content = message.content.slice(0, MAX_MESSAGE_CONTENT_CHARS) +
        "\n[Message shortened; original length " + message.content.length + " characters.]";
    }
    if (Array.isArray(message.tool_calls)) {
      message.tool_calls = message.tool_calls.map(call => {
        const args = call.function?.arguments;
        if (typeof args !== "string" || args.length <= 12000) return call;
        return { ...call, function: { ...call.function, arguments: args.slice(0, 12000) + "\n[Tool arguments shortened.]" } };
      });
    }
  }

  const estimate = estimatePromptTokens(output, tools);
  if (estimate > MAX_PROMPT_TOKENS) {
    let excess = estimate - MAX_PROMPT_TOKENS;
    for (let i = 0; i < output.length && excess > 0; i++) {
      const message = output[i];
      if (message.role !== "tool" || typeof message.content !== "string") continue;
      const before = message.content.length;
      const remove = Math.min(before, Math.ceil(excess * 3.5));
      message.content = remove >= before
        ? "[Tool output omitted to fit Devora's context budget.]"
        : message.content.slice(0, before - remove) + "\n[Tool output trimmed to fit context budget.]";
      excess -= Math.ceil((before - message.content.length) / 3.5);
    }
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
  const failures = [];
  const boundedMessages = compactMessages(messages, tools);
  const promptTokens = estimatePromptTokens(boundedMessages, tools);
  if (promptTokens > MAX_PROMPT_TOKENS) {
    throw new Error("Prompt remains above Devora's " + MAX_PROMPT_TOKENS +
      "-token safety budget after compaction (" + promptTokens +
      " estimated tokens). Narrow the tool query or reduce loaded tool schemas.");
  }
  const largePrompt = promptTokens >= config.ai.largePromptThreshold;
  const xkiro = { name: "xkiro", ...config.ai.xkiro };
  const openrouter = { name: "openrouter", ...config.ai.openrouter };

  // Always give xKiro first opportunity, regardless of prompt size.
  // If it cannot handle the request, continue through the configured fallbacks.
  const route = [xkiro, openrouter];

  for (const provider of route) {
    const result = await tryProvider(provider, boundedMessages, tools, failures);
    if (result) return { ...result, estimatedPromptTokens: promptTokens, largePrompt };
  }

  // Google Antigravity is the single Gemini fallback. It owns its primary and
  // lite-model retry policy and returns the same assistant tool-call envelope
  // consumed by the existing orchestrator.
  try {
    const result = await antigravity.askModel(boundedMessages, tools, config.ai.antigravity);
    return {
      ...result,
      fallback: true,
      failures: [...failures, ...(result.failures || [])],
      estimatedPromptTokens: promptTokens,
      largePrompt
    };
  } catch (antigravityError) {
    if (Array.isArray(antigravityError.providerFailures)) {
      failures.push(...antigravityError.providerFailures);
    } else {
      failures.push({
        provider: "google-antigravity",
        model: null,
        status: Number(antigravityError.status || 0),
        reason: String(antigravityError.reason || "").slice(0, 160),
        message: String(antigravityError.message || "Antigravity request failed").slice(0, 500)
      });
    }
  }

  const error = new Error("All eligible AI providers and configured models failed. " +
    failures.map(item => item.provider + (item.model ? " (" + item.model + ")" : "") + ": " + item.message).join("; "));
  error.providerFailures = failures;
  error.estimatedPromptTokens = promptTokens;
  throw error;
}

module.exports = { askModel, estimatePromptTokens, compactMessages };
