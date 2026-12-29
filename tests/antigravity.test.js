"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { askModel, classifyError, toAssistantMessage } = require("../src/infra/antigravity");

test("classifies quota 429 separately from temporary rate limiting", () => {
  assert.equal(classifyError({ status: 429, reason: "RESOURCE_EXHAUSTED", message: "Daily quota exhausted" }), "quota_exhausted");
  assert.equal(classifyError({ status: 429, reason: "RATE_LIMIT_EXCEEDED", message: "Try again shortly" }), "rate_limited");
});

test("classifies structured 400 and 5xx without confusing them", () => {
  assert.equal(classifyError({ status: 400, reason: "INVALID_ARGUMENT", message: "Bad field" }), "invalid_request");
  assert.equal(classifyError({ status: 503, message: "Backend unavailable" }), "server_error");
});

test("normalizes Antigravity function_call steps into Devora tool_calls", () => {
  const message = toAssistantMessage({
    output_text: "Checking repository.",
    steps: [{
      type: "function_call",
      id: "call_123",
      name: "github_get_repository",
      arguments: { repository_full_name: "octo/demo" }
    }]
  });
  assert.equal(message.role, "assistant");
  assert.equal(message.content, "Checking repository.");
  assert.deepEqual(message.tool_calls, [{
    id: "call_123",
    type: "function",
    function: {
      name: "github_get_repository",
      arguments: "{\"repository_full_name\":\"octo/demo\"}"
    }
  }]);
});

test("quota exhaustion immediately falls back to gemini-3.5-flash-lite", async () => {
  const seen = [];
  const result = await askModel([], [], {
    apiKey: "present",
    thinkingLevel: "medium",
    maxRetries: 2,
    worker: async payload => {
      seen.push(payload.model);
      if (payload.model === "gemini-3.8-flash") {
        throw Object.assign(new Error("Daily quota exhausted"), { status: 429, reason: "RESOURCE_EXHAUSTED" });
      }
      return { ok: true, interaction: { status: "completed", output_text: "Done", steps: [] } };
    }
  });
  assert.deepEqual(seen, ["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
  assert.equal(result.model, "gemini-3.5-flash-lite");
  assert.equal(result.message.content, "Done");
});

test("temporary 429 is retried within the configured bound", async () => {
  let calls = 0;
  const result = await askModel([], [], {
    apiKey: "present",
    thinkingLevel: "low",
    maxRetries: 1,
    worker: async payload => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("Temporary rate limit"), { status: 429, reason: "RATE_LIMIT_EXCEEDED" });
      }
      return { ok: true, interaction: { status: "completed", output_text: payload.model, steps: [] } };
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.model, "gemini-3.8-flash");
});

test("structured 400 is not retried or sent to the fallback model", async () => {
  const seen = [];
  await assert.rejects(
    askModel([], [], {
      apiKey: "present",
      thinkingLevel: "high",
      maxRetries: 3,
      worker: async payload => {
        seen.push(payload.model);
        throw Object.assign(new Error("Invalid request"), { status: 400, reason: "INVALID_ARGUMENT" });
      }
    }),
    error => error.status === 400 && error.providerFailures?.length === 1
  );
  assert.deepEqual(seen, ["gemini-3.8-flash"]);
});

test("5xx retries are bounded before the lite model is attempted", async () => {
  let calls = 0;
  await assert.rejects(
    askModel([], [], {
      apiKey: "present",
      thinkingLevel: "medium",
      maxRetries: 1,
      worker: async () => {
        calls += 1;
        throw Object.assign(new Error("Backend unavailable"), { status: 503, reason: "UNAVAILABLE" });
      }
    }),
    error => error.providerFailures?.length === 4
  );
  assert.equal(calls, 4);
});

test("hosted-agent worker payload selects a model without thinking configuration", async () => {
  let received;
  await askModel([], [], {
    apiKey: "present",
    worker: async payload => {
      received = payload;
      return { ok: true, interaction: { status: "completed", output_text: "Ready", steps: [] } };
    }
  });
  assert.equal(received.model, "gemini-3.8-flash");
  assert.equal(Object.hasOwn(received, "thinking_level"), false);
});


test("passes the dedicated Antigravity timeout to the hosted-agent worker", async () => {
  let workerOptions;
  await askModel([], [], {
    apiKey: "present",
    agentModel: "gemini-3.8-flash",
    requestTimeoutMs: 300000,
    worker: async (_payload, options) => {
      workerOptions = options;
      return { ok: true, interaction: { status: "completed", output_text: "Ready", steps: [] } };
    }
  });
  assert.equal(workerOptions.timeoutMs, 300000);
});


test("polling timeout retries resume the same Google interaction instead of recreating it", async () => {
  const payloads = [];
  let calls = 0;
  const result = await askModel([], [], {
    apiKey: "present",
    agentModel: "gemini-3.8-flash",
    maxRetries: 1,
    worker: async payload => {
      payloads.push(payload);
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("Interaction still in progress"), {
          status: 0,
          interactionId: "interaction_resume_123",
          interactionStatus: "in_progress",
          pollCount: 49
        });
      }
      return { ok: true, interaction: { id: "interaction_resume_123", status: "completed", output_text: "Done", steps: [] } };
    }
  });
  assert.equal(result.message.content, "Done");
  assert.equal(payloads.length, 2);
  assert.equal(Object.hasOwn(payloads[0], "interaction_id"), false);
  assert.equal(payloads[1].interaction_id, "interaction_resume_123");
});
