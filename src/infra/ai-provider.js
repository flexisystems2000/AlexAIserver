"use strict";

const config = require("../config");

const providers = [
  { name: "xkiro", ...config.ai.xkiro },
  { name: "groq", ...config.ai.groq }
];

function isFallbackWorthy(error) {
  const status = Number(error.status || 0);
  return !status || [400, 401, 402, 403, 404, 408, 409, 422, 425, 429].includes(status) || status >= 500;
}

async function requestFrom(provider, messages, tools) {
  if (!provider.baseUrl || !provider.apiKey || !provider.model) {
    const error = new Error(provider.name + " is not configured (missing base URL, API key or model).");
    error.provider = provider.name;
    error.status = 0;
    throw error;
  }

  const response = await fetch(provider.baseUrl + "/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + provider.apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: provider.model,
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0.2
    }),
    signal: AbortSignal.timeout(config.ai.requestTimeoutMs)
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      payload.error?.message || payload.message ||
      provider.name + " returned HTTP " + response.status
    );
    error.provider = provider.name;
    error.status = response.status;
    throw error;
  }

  const message = payload.choices?.[0]?.message;
  if (!message || (typeof message.content !== "string" && !Array.isArray(message.tool_calls))) {
    const error = new Error(provider.name + " returned an invalid or empty chat-completion response.");
    error.provider = provider.name;
    error.status = 502;
    throw error;
  }

  return { message, provider: provider.name, model: provider.model };
}

async function askModel(messages, tools) {
  const failures = [];
  for (const provider of providers) {
    try {
      const result = await requestFrom(provider, messages, tools);
      return { ...result, fallback: failures.length > 0, failures };
    } catch (error) {
      failures.push({
        provider: provider.name,
        status: error.status || 0,
        message: String(error.message || "Provider request failed").slice(0, 500)
      });
      if (!isFallbackWorthy(error)) break;
    }
  }

  const summary = failures.map(item => item.provider + ": " + item.message).join("; ");
  const error = new Error("All configured AI providers failed. " + (summary || "No provider is configured."));
  error.providerFailures = failures;
  throw error;
}

module.exports = { askModel };
