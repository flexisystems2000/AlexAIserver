"use strict";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.XKIRO_API_KEY = "test-xkiro";
process.env.XKIRO_BASE_URL = "https://xkiro.test/v1";
process.env.XKIRO_MODEL_1 = "test-investigator";
process.env.XKIRO_MODEL_2 = "test-reviewer";
process.env.OPENROUTER_API_KEY = "test-openrouter";
process.env.OPENROUTER_BASE_URL = "https://openrouter.test/api/v1";
process.env.OPENROUTER_MODEL = "test-planner";

const test = require("node:test");
const assert = require("node:assert/strict");
const aiProvider = require("../src/infra/ai-provider");
const antigravity = require("../src/infra/antigravity");

test("compaction preserves the complete system rules and original user task", () => {
  const system = "Permanent security and operating instructions ".repeat(80);
  const task = "Exact user task: preserve this complete request. ".repeat(350);
  const noisyResult = {
    error: "HTTP 503 from deployment",
    path: "src/infra/worker.js",
    commit_sha: "abcdef123456",
    huge_payload: "x".repeat(30000)
  };
  for (let i = 0; i < 20; i++) noisyResult["detail_" + i] = "extra tool evidence ".repeat(100);
  const toolOutput = JSON.stringify(noisyResult);
  const messages = [
    { role: "system", content: system },
    { role: "user", content: task },
    { role: "tool", tool_call_id: "call_1", content: toolOutput }
  ];

  const compacted = aiProvider.compactMessages(messages, []);
  assert.equal(compacted[0].content, system);
  assert.equal(compacted[1].content, task);
  assert.ok(compacted[2].content.length < toolOutput.length);
  const evidence = JSON.parse(compacted[2].content);
  if (evidence.compacted) {
    assert.match(evidence.preview, /HTTP 503 from deployment/);
    assert.ok(evidence.preview.includes("src/infra/worker.js"));
    assert.match(evidence.preview, /abcdef123456/);
  } else {
    assert.equal(evidence.error, "HTTP 503 from deployment");
    assert.equal(evidence.path, "src/infra/worker.js");
    assert.equal(evidence.commit_sha, "abcdef123456");
  }
});

test("fallback routing calls every configured model and Antigravity once even after success", async () => {
  const originalFetch = global.fetch;
  const originalAntigravity = antigravity.askModel;
  const calls = [];
  let antigravityCalls = 0;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.model);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: "assistant", content: "Successful response from " + body.model } }]
      })
    };
  };
  antigravity.askModel = async () => {
    antigravityCalls += 1;
    return {
      message: { role: "assistant", content: "Antigravity peer response." },
      provider: "google-antigravity",
      model: "test-gemini"
    };
  };

  try {
    const result = await aiProvider.askModel([
      { role: "system", content: "Follow the task exactly." },
      { role: "user", content: "Perform this task once and return the result." }
    ], []);
    assert.deepEqual(calls.sort(), ["test-investigator", "test-reviewer", "test-planner"].sort());
    assert.equal(antigravityCalls, 1);
    assert.equal(result.provider, "xkiro");
    assert.equal(result.model, "test-investigator");
    assert.equal(result.peerResults.length, 4);
    assert.equal(result.peerResults.filter(item => item.provider === "google-antigravity").length, 1);
  } finally {
    global.fetch = originalFetch;
    antigravity.askModel = originalAntigravity;
  }
});
