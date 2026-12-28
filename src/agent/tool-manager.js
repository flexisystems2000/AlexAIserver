"use strict";

const groups = {
  sandbox: {
    id: "sandbox",
    name: "Vercel Sandbox",
    description: "Isolated Linux coding environment. Inspect and edit project files, run shell commands, install dependencies, execute tests and builds, and stop the sandbox.",
    keywords: ["code", "coding", "repository", "repo", "file", "shell", "terminal", "command", "test", "build", "install", "debug", "sandbox", "git"],
    examples: ["Inspect a repository and fix a bug", "Run tests and build a project", "Edit source files in an isolated machine"],
    tools: [
      {
        type: "function",
        function: {
          name: "sandbox_exec",
          description: "Execute a shell command in Devora's isolated Vercel Sandbox coding machine. Use this to inspect files, edit code, run tests, install dependencies, use git, and build projects.",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string", description: "Shell command to execute." },
              background: { type: "boolean", description: "Run as a background process." }
            },
            required: ["command"],
            additionalProperties: false
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sandbox_pause",
          description: "Pause the current Vercel Sandbox machine after work is complete. Use only after all commands and outputs have been collected.",
          parameters: { type: "object", properties: {}, additionalProperties: false }
        }
      }
    ]
  },
  github: {
    id: "github",
    name: "GitHub",
    description: "Operate the connected GitHub account: inspect repositories and files, search code, create and update files, delete files, create branches, inspect commits, and manage issues. Changes are committed directly to the selected branch. Devora does not create pull requests.",
    keywords: ["github", "repository", "repo", "source", "code", "file", "commit", "branch", "issue", "search", "push", "read", "write", "update", "delete"],
    examples: ["List repositories and inspect a project", "Read or update source files and commit directly to main", "Create a branch or manage issues"],
    tools: [
      {
        type: "function",
        function: {
          name: "github_list_repositories",
          description: "List repositories accessible to the connected GitHub OAuth account. Use this to identify the correct owner/repository before repository operations.",
          parameters: { type: "object", properties: {
            visibility: { type: "string", enum: ["all", "public", "private"] },
            affiliation: { type: "string" },
            sort: { type: "string", enum: ["created", "updated", "pushed", "full_name"] },
            per_page: { type: "integer", minimum: 1, maximum: 100 },
            page: { type: "integer", minimum: 1 }
          }, additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_get_repository",
          description: "Get repository metadata, default branch, permissions, visibility and repository settings.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string", description: "owner/repository" }
          }, required: ["repository_full_name"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_get_file",
          description: "Read a file's decoded UTF-8 content from a repository and branch/ref. If path is a directory, returns its entries.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            path: { type: "string" },
            ref: { type: "string", description: "Branch, tag or commit SHA. Defaults to the repository default branch." }
          }, required: ["repository_full_name", "path"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_get_tree",
          description: "List repository paths and blob/tree metadata using a branch, tag or commit SHA. Use recursive=true to inspect the whole repository tree.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            tree_sha: { type: "string", description: "Branch or tree SHA; defaults to HEAD." },
            recursive: { type: "boolean" }
          }, required: ["repository_full_name"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_put_file",
          description: "Create or replace a repository file. Creating requires path, content and commit message. Updating an existing file also requires its current SHA from github_get_file. Writes directly to the specified branch, or the default branch when omitted. Do not create a pull request.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            path: { type: "string" },
            content: { type: "string" },
            message: { type: "string" },
            branch: { type: "string" },
            sha: { type: "string", description: "Current file SHA, required when replacing an existing file." }
          }, required: ["repository_full_name", "path", "content", "message"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_delete_file",
          description: "Delete a repository file with a commit. Requires the current file SHA from github_get_file and a commit message.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            path: { type: "string" },
            message: { type: "string" },
            branch: { type: "string" },
            sha: { type: "string" }
          }, required: ["repository_full_name", "path", "message", "sha"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_create_branch",
          description: "Create a new branch from an existing branch, tag or commit ref.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            branch_name: { type: "string" },
            base_ref: { type: "string" }
          }, required: ["repository_full_name", "branch_name", "base_ref"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_list_commits",
          description: "List commits for a repository, optionally filtered by branch/ref and file path.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            sha: { type: "string" },
            path: { type: "string" },
            per_page: { type: "integer", minimum: 1, maximum: 100 },
            page: { type: "integer", minimum: 1 }
          }, required: ["repository_full_name"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_list_issues",
          description: "List repository issues. Pull requests are excluded from the returned results.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            state: { type: "string", enum: ["open", "closed", "all"] },
            per_page: { type: "integer", minimum: 1, maximum: 100 },
            page: { type: "integer", minimum: 1 },
            labels: { type: "string" }
          }, required: ["repository_full_name"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_create_issue",
          description: "Create a GitHub issue in a repository.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            title: { type: "string" },
            body: { type: "string" },
            labels: { type: "array", items: { type: "string" } },
            assignees: { type: "array", items: { type: "string" } }
          }, required: ["repository_full_name", "title"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_update_issue",
          description: "Update a GitHub issue's title, body, state, labels or assignees. Only include fields that should change.",
          parameters: { type: "object", properties: {
            repository_full_name: { type: "string" },
            issue_number: { type: "integer" },
            title: { type: "string" },
            body: { type: "string" },
            state: { type: "string", enum: ["open", "closed"] },
            labels: { type: "array", items: { type: "string" } },
            assignees: { type: "array", items: { type: "string" } }
          }, required: ["repository_full_name", "issue_number"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_search_code",
          description: "Search code across repositories the connected GitHub account can access. Use GitHub search syntax, for example 'repo:owner/name functionName'.",
          parameters: { type: "object", properties: {
            query: { type: "string" },
            per_page: { type: "integer", minimum: 1, maximum: 100 },
            page: { type: "integer", minimum: 1 }
          }, required: ["query"], additionalProperties: false }
        }
      },
      {
        type: "function",
        function: {
          name: "github_get_authenticated_user",
          description: "Get the connected GitHub account identity and profile.",
          parameters: { type: "object", properties: {}, additionalProperties: false }
        }
      }
    ]
  },
  resend: {
    id: "resend",
    name: "Resend",
    description: "Administer the connected Resend account through its official REST API. Includes domains, verification, API keys, sending and inspecting emails, metrics, templates, audiences, contacts, broadcasts, segments, topics, webhooks, automations, suppressions, usage, inbound email, inboxes and logs.",
    keywords: ["resend", "email", "mail", "domain", "webhook", "broadcast", "contact", "audience", "template", "inbox", "deliverability", "suppression"],
    examples: ["Inspect domain verification", "Send an email", "Manage contacts or webhooks"],
    tools: [
      {
        type: "function",
        function: {
          name: "resend_api",
          description: "Administer the Resend account authenticated by the configured Bearer API key using its official REST API. This is API-key authentication, not Resend OAuth. Use for domains and verification, API keys, security checks, sending and inspecting emails, email metrics, templates, audiences, contacts, broadcasts, segments, topics, webhooks and event replays, automations, suppressions, usage, inbound email, inboxes and logs. Perform requested operations directly without asking for confirmation. Use the official Resend endpoint path and HTTP method. For create/update operations provide a JSON body; for list/filter operations use query parameters.",
          parameters: {
            type: "object",
            properties: {
              method: { type: "string", enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] },
              path: { type: "string", description: "Path after the Resend API hostname, for example domains, domains/{domain_id}/verify, api-keys, emails, or webhooks." },
              query: { type: "object", description: "Optional URL query parameters." },
              body: { type: "object", description: "Optional JSON request body." }
            },
            required: ["method", "path"],
            additionalProperties: false
          }
        }
      }
    ]
  }
};

const managerTools = [
  {
    type: "function",
    function: {
      name: "discover_tool_groups",
      description: "Search Devora's capability catalogue. Call this when a task may require an integration or capability that is not currently loaded. Returns only compact matching group summaries, not full tool schemas.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Describe the capability needed, such as repository operations, database queries, email administration, or running tests." }
        },
        required: ["query"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "load_tool_group",
      description: "Load the function schemas for one or more discovered capability groups into the next model turn. The actual functions become callable on the following turn.",
      parameters: {
        type: "object",
        properties: {
          group_ids: {
            type: "array",
            items: { type: "string", enum: Object.keys(groups) },
            minItems: 1,
            uniqueItems: true
          }
        },
        required: ["group_ids"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_loaded_tool_groups",
      description: "List the capability groups currently loaded for this task.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  }
];

function createSession() {
  return { loaded: new Set(), discovered: new Set() };
}

function getTools(session) {
  const result = [...managerTools];
  for (const id of session.loaded) {
    const group = groups[id];
    if (group) result.push(...group.tools);
  }
  return result;
}

function discover(query, session) {
  const terms = String(query || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const ranked = Object.values(groups).map(group => {
    const haystack = [group.id, group.name, group.description, ...group.keywords, ...group.examples]
      .join(" ").toLowerCase();
    const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
    return { group, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score);

  for (const item of ranked) session.discovered.add(item.group.id);
  return {
    matches: ranked.map(({ group, score }) => ({
      id: group.id,
      name: group.name,
      description: group.description,
      examples: group.examples,
      loaded: session.loaded.has(group.id),
      relevance: score
    })),
    instruction: ranked.length
      ? "Call load_tool_group with the relevant group IDs. Their functions will be available in the next model turn."
      : "No matching capability group is currently registered. Do not pretend the capability exists."
  };
}

function executeManagerTool(name, args, session) {
  if (name === "discover_tool_groups") return discover(args.query, session);

  if (name === "load_tool_group") {
    const requested = Array.isArray(args.group_ids) ? args.group_ids : [];
    const loaded = [];
    const unavailable = [];
    for (const id of requested) {
      if (!groups[id]) {
        unavailable.push(id);
        continue;
      }
      session.loaded.add(id);
      loaded.push({
        id,
        name: groups[id].name,
        available_tools: groups[id].tools.map(tool => tool.function.name)
      });
    }
    return {
      loaded,
      unavailable,
      instruction: "The loaded function schemas will be supplied on the next model turn. Call the relevant integration function then."
    };
  }

  if (name === "list_loaded_tool_groups") {
    return { loaded: [...session.loaded] };
  }

  return null;
}

function hasTool(name, session) {
  return [...session.loaded].some(id => {
    const group = groups[id];
    return Boolean(group && group.tools.some(tool => tool.function.name === name));
  });
}

module.exports = { createSession, getTools, executeManagerTool, hasTool };
