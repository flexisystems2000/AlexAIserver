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
  const toolOutput = JSON.stringify({
    error: "HTTP 503 from deployment",
    path: "src/infra/worker.js",
    commit_sha: "abcdef123456",
    huge_payload: "x".repeat(30000)
  });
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
  assert.equal(evidence.error, "HTTP 503 from deployment");
  assert.equal(evidence.path, "src/infra/worker.js");
  assert.equal(evidence.commit_sha, "abcdef123456");
});

test("model team runs independent specialists without tool access and asks Antigravity to synthesize last", async () => {
  const originalFetch = global.fetch;
  const originalAntigravity = antigravity.askModel;
  const calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: "assistant", content: "Evidence-based specialist findings." } }]
      })
    };
  };
  let seniorCall = null;
  antigravity.askModel = async (messages, tools) => {
    seniorCall = { messages, tools };
    return { message: { role: "assistant", content: "Gemini consolidated review." }, model: "test-gemini" };
  };

  try {
    const result = await aiProvider.runModelTeam({
      repository: "sample/project",
      instruction: "Refactor the authentication integration, diagnose failures, and add regression tests."
    });
    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => !call.body.tools));
    assert.ok(calls.every(call => call.body.messages[0].content.includes("read-only specialist")));
    assert.ok(seniorCall);
    assert.deepEqual(seniorCall.tools, []);
    assert.match(seniorCall.messages[1].content, /Independent specialist findings/);
    assert.equal(result.senior_model, "test-gemini");
    assert.match(result.senior_summary, /Gemini consolidated review/);
  } finally {
    global.fetch = originalFetch;
    antigravity.askModel = originalAntigravity;
  }
});
