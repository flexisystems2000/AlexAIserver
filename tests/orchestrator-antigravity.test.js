"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { toAssistantMessage } = require("../src/infra/antigravity");

function functionCall(id, name, args) {
  return toAssistantMessage({
    steps: [{ type: "function_call", id, name, arguments: args }]
  });
}

test("Antigravity tool calls round-trip through Devora orchestration and Neon task events", async () => {
  const state = {
    events: [],
    taskUpdates: [],
    githubCalls: [],
    supabaseCalls: [],
    modelTurns: 0,
    toolResultsSeen: []
  };

  const db = {
    createTask: async task => { state.task = task; },
    updateTask: async (id, update) => { state.taskUpdates.push({ id, update }); },
    addEvent: async (id, type, details) => { state.events.push({ id, type, details }); },
    recall: async () => []
  };

  const toolManager = {
    createSession: () => ({ loaded: [] }),
    getTools: session => session.loaded.flatMap(group => [{
      type: "function",
      function: { name: group === "github" ? "github_commit_files" : "supabase_list_projects" }
    }]),
    executeManagerTool: (name, args, session) => {
      if (name === "discover_tool_groups") {
        return { groups: ["github", "supabase"] };
      }
      if (name === "load_tool_group") {
        session.loaded.push(args.group);
        return { loaded: args.group };
      }
      return null;
    },
    hasTool: (name, session) =>
      (name.startsWith("github_") && session.loaded.includes("github")) ||
      (name.startsWith("supabase_") && session.loaded.includes("supabase"))
  };

  const aiProvider = {
    askModel: async messages => {
      state.modelTurns += 1;
      if (state.modelTurns > 1) {
        const previousAssistant = [...messages].reverse().find(
          message => message.role === "assistant" && message.tool_calls?.length
        );
        assert.ok(previousAssistant, "assistant tool call should remain in conversation history");
        for (const call of previousAssistant.tool_calls) {
          const result = messages.find(
            message => message.role === "tool" && message.tool_call_id === call.id
          );
          assert.ok(result, "matching tool result should be appended before next model turn");
          state.toolResultsSeen.push({ id: call.id, content: result.content });
        }
      }

      const turn = state.modelTurns;
      let message;
      if (turn === 1) {
        message = functionCall("call_discover", "discover_tool_groups", { query: "GitHub and Supabase" });
      } else if (turn === 2) {
        message = functionCall("call_load_github", "load_tool_group", { group: "github" });
      } else if (turn === 3) {
        message = functionCall("call_github_commit", "github_commit_files", {
          repository_full_name: "example/project",
          branch: "main",
          message: "Test direct commit",
          files: [{ path: "README.md", content: "test" }]
        });
      } else if (turn === 4) {
        message = functionCall("call_load_supabase", "load_tool_group", { group: "supabase" });
      } else if (turn === 5) {
        message = functionCall("call_supabase_projects", "supabase_list_projects", {});
      } else {
        message = { role: "assistant", content: "GitHub and Supabase checks completed." };
      }

      return {
        message,
        provider: "google-antigravity",
        model: "gemini-3.8-flash",
        fallback: true,
        failures: []
      };
    }
  };

  const github = {
    executeTool: async (name, args) => {
      state.githubCalls.push({ name, args });
      return { commit_sha: "abc123", pull_request_created: false };
    }
  };

  const supabaseManagement = {
    executeTool: async (name, args) => {
      state.supabaseCalls.push({ name, args });
      return { projects: [{ id: "accessible-project" }] };
    }
  };

  const mocks = {
    "../config": {},
    "../db/repository": db,
    "../infra/vercel-sandbox": { run: async () => ({}), stop: async () => ({}) },
    "../infra/resend": { request: async () => ({}) },
    "../infra/github": github,
    "../infra/supabase-management": supabaseManagement,
    "../infra/vercel": { executeTool: async () => ({}) },
    "../infra/ai-provider": aiProvider,
    "./tool-manager": toolManager
  };

  const orchestratorPath = require.resolve("../src/agent/orchestrator");
  const originalLoad = Module._load;
  delete require.cache[orchestratorPath];
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === orchestratorPath && Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let orchestrator;
  try {
    orchestrator = require(orchestratorPath);
  } finally {
    Module._load = originalLoad;
  }

  const result = await orchestrator.runTask({
    instruction: "Commit a README update and inspect accessible Supabase projects.",
    requesterJid: "owner@example",
    whatsappJid: "whatsapp@example",
    repository: "example/project"
  });

  assert.equal(result.result, "GitHub and Supabase checks completed.");
  assert.equal(state.modelTurns, 6);
  assert.equal(state.githubCalls.length, 1);
  assert.equal(state.supabaseCalls.length, 1);
  assert.equal(state.githubCalls[0].name, "github_commit_files");
  assert.equal(state.supabaseCalls[0].name, "supabase_list_projects");
  assert.ok(state.toolResultsSeen.length >= 5);

  assert.ok(state.taskUpdates.some(item => item.update.status === "running"));
  assert.ok(state.taskUpdates.some(item => item.update.status === "succeeded"));
  assert.ok(state.events.some(event => event.type === "task_started"));
  assert.ok(state.events.some(event => event.type === "github_tool"));
  assert.ok(state.events.some(event => event.type === "supabase_tool"));
  assert.ok(state.events.some(event => event.type === "task_succeeded"));
  assert.ok(state.events.every(event => event.id === result.taskId));
});
