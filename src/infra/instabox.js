"use strict";

const { randomUUID } = require("node:crypto");
const config = require("../config");
const db = require("../db/repository");

let cachedMachineId = null;
let commandQueue = Promise.resolve();
let machinePromise = null;

function requireApiKey() {
  if (!config.instabox.apiKey) {
    throw new Error("InstaBox is not configured. Add INSTABOX_API_KEY to the Render environment.");
  }
  return config.instabox.apiKey;
}

function endpoint(path) {
  return config.instabox.apiUrl.replace(/\/+$/, "") + "/v1/" + path.replace(/^\/+/, "");
}

async function api(path, options = {}) {
  const key = requireApiKey();
  const headers = {
    Authorization: "Bearer " + key,
    Accept: "application/json"
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

  const response = await fetch(endpoint(path), {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(options.timeout || 30000)
  });
  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = { message: raw.slice(0, 500) }; }
  }
  if (!response.ok) {
    const detail = data && data.error
      ? (data.error.message || data.error.code || JSON.stringify(data.error))
      : (data && data.message) || "InstaBox API request failed";
    const error = new Error("InstaBox HTTP " + response.status + ": " + detail);
    error.status = response.status;
    error.code = data && data.error && data.error.code || "http_" + response.status;
    error.retryable = Boolean(data && data.error && data.error.retryable);
    error.retryAfter = data && data.error && data.error.retryAfterSeconds || null;
    throw error;
  }
  return data;
}

async function waitForOperation(operation) {
  if (!operation || !operation.id) throw new Error("InstaBox did not return an operation ID.");
  const deadline = Date.now() + 10 * 60 * 1000;
  let current = operation;
  while (Date.now() < deadline) {
    if (current.state === "succeeded") {
      if (current.machine) return current.machine;
      if (!current.machineId) throw new Error("InstaBox operation succeeded without a machine ID.");
      return api("machines/" + encodeURIComponent(current.machineId));
    }
    if (current.state === "failed") {
      const error = new Error(current.error && current.error.message || "InstaBox operation failed.");
      error.code = current.error && current.error.code || "operation_failed";
      throw error;
    }
    current = await api("operations/" + encodeURIComponent(operation.id) + "?wait=25s", { timeout: 30000 });
  }
  throw new Error("Timed out waiting for InstaBox operation " + operation.id + ".");
}

async function listMachines() {
  const result = await api("machines?limit=200");
  return Array.isArray(result && result.machines) ? result.machines : [];
}

async function persistMachine(machine, extra = {}) {
  if (!machine || !machine.id) throw new Error("InstaBox returned an invalid machine record.");
  cachedMachineId = machine.id;
  await db.saveMachine({
    machineId: machine.id,
    name: machine.name || config.instabox.machineName,
    template: machine.template && machine.template.id || config.instabox.template,
    state: machine.state || "unknown",
    metadata: {
      provider: "instabox",
      revision: machine.revision || null,
      orgId: machine.orgId || null,
      ...extra
    }
  });
  return machine;
}

async function resumeIfNeeded(machine) {
  if (machine.state === "running") return machine;
  if (machine.state === "suspended") {
    const operation = await api("machines/" + encodeURIComponent(machine.id) + "/resume", {
      method: "POST", body: {}, idempotencyKey: randomUUID()
    });
    return waitForOperation(operation);
  }
  if (machine.state === "stopped") {
    const operation = await api("machines/" + encodeURIComponent(machine.id) + "/start", {
      method: "POST", body: {}, idempotencyKey: randomUUID()
    });
    return waitForOperation(operation);
  }
  throw new Error("The existing InstaBox machine is in unsupported state: " + machine.state);
}

async function getOrCreateMachine() {
  if (cachedMachineId) {
    try {
      const current = await api("machines/" + encodeURIComponent(cachedMachineId));
      const ready = await resumeIfNeeded(current);
      return persistMachine(ready);
    } catch (error) {
      if (error.status !== 404) throw error;
      cachedMachineId = null;
    }
  }
  if (machinePromise) return machinePromise;

  machinePromise = (async () => {
    const stored = await db.getActiveMachine();
    if (stored && stored.machine_id) {
      try {
        const existing = await api("machines/" + encodeURIComponent(stored.machine_id));
        const ready = await resumeIfNeeded(existing);
        return persistMachine(ready, { reused: true });
      } catch (error) {
        if (error.status !== 404) throw error;
        await db.saveMachine({
          machineId: stored.machine_id,
          name: stored.machine_name,
          template: stored.template,
          state: "gone",
          metadata: { missingAt: new Date().toISOString() }
        });
      }
    }

    const machines = await listMachines();
    const named = machines.find(item => item.name === config.instabox.machineName &&
      !["stopped", "deleted"].includes(item.state));
    if (named) {
      const ready = await resumeIfNeeded(named);
      return persistMachine(ready, { reused: true });
    }

    const templates = await api("templates");
    const available = Array.isArray(templates && templates.templates) ? templates.templates : [];
    const template = available.find(item => item.id === config.instabox.template && item.creatable !== false);
    if (!template) {
      const names = available.filter(item => item.creatable !== false).map(item => item.id);
      throw new Error(
        "InstaBox template '" + config.instabox.template + "' is not available. Available templates: " +
        (names.join(", ") || "none returned") + ". Set INSTABOX_TEMPLATE to an available template ID."
      );
    }

    const operation = await api("machines", {
      method: "POST",
      idempotencyKey: randomUUID(),
      body: {
        name: config.instabox.machineName,
        templateId: template.id,
        autoSuspendAfterSeconds: Math.max(60, Math.round(config.instabox.autoPauseMinutes * 60)),
        metadata: { managedBy: "devora-ai" }
      }
    });
    const machine = await waitForOperation(operation);
    await persistMachine(machine, { createdBy: "devora" });
    await db.addEvent(null, "instabox_machine_created", {
      machineId: machine.id,
      template: template.id,
      state: machine.state
    });
    return machine;
  })();

  try {
    return await machinePromise;
  } finally {
    machinePromise = null;
  }
}

function enqueue(operation) {
  const next = commandQueue.then(operation, operation);
  commandQueue = next.catch(() => {});
  return next;
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

async function run(command, options = {}) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("A non-empty shell command is required.");
  }
  return enqueue(async () => {
    const machine = await getOrCreateMachine();
    let cmd = command;
    if (options.background) {
      const log = "/tmp/devora-background-" + randomUUID() + ".log";
      cmd = "nohup sh -lc " + shellQuote(command) + " >" + shellQuote(log) +
        " 2>&1 </dev/null & echo BACKGROUND_PID:$!";
    }
    const timeoutMs = Math.max(1000, Math.min(Number(options.timeout) || 120000, 600000));
    const result = await api("machines/" + encodeURIComponent(machine.id) + "/exec", {
      method: "POST",
      timeout: timeoutMs + 10000,
      body: {
        cmd,
        timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
        envs: options.envs || {}
      }
    });
    await db.saveMachine({
      machineId: machine.id,
      name: machine.name,
      template: machine.template && machine.template.id || config.instabox.template,
      state: machine.state || "running",
      metadata: { lastCommandAt: new Date().toISOString() }
    });
    return {
      stdout: String(result.stdout || ""),
      stderr: String(result.stderr || ""),
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
      timedOut: Boolean(result.timedOut),
      machineId: machine.id,
      background: Boolean(options.background)
    };
  });
}

async function pause() {
  return enqueue(async () => {
    let machine;
    if (cachedMachineId) {
      machine = await api("machines/" + encodeURIComponent(cachedMachineId));
    } else {
      const stored = await db.getActiveMachine();
      if (!stored) return { paused: false, reason: "no-machine" };
      machine = await api("machines/" + encodeURIComponent(stored.machine_id));
    }
    if (machine.state === "suspended") {
      await persistMachine(machine);
      cachedMachineId = null;
      return { paused: true, alreadyPaused: true, machineId: machine.id };
    }
    const operation = await api("machines/" + encodeURIComponent(machine.id) + "/suspend", {
      method: "POST", body: {}, idempotencyKey: randomUUID()
    });
    const paused = await waitForOperation(operation);
    await persistMachine(paused);
    cachedMachineId = null;
    return { paused: true, machineId: machine.id, state: paused.state };
  });
}

async function getStatus() {
  if (!config.instabox.apiKey) {
    return { configured: false, connected: false, message: "INSTABOX_API_KEY is not set." };
  }
  const [me, usage, templates, machines] = await Promise.all([
    api("me"),
    api("usage"),
    api("templates"),
    listMachines()
  ]);
  const named = machines.find(item => item.name === config.instabox.machineName) || null;
  return {
    configured: true,
    connected: true,
    account: me.login || null,
    organization: me.org && me.org.name || me.org && me.org.id || null,
    tier: me.org && me.org.tier || null,
    machineLimit: usage && usage.limits && usage.limits.maxMachines || null,
    machine: named ? {
      id: named.id,
      name: named.name,
      state: named.state,
      template: named.template && named.template.id || null
    } : null,
    templates: (templates.templates || []).filter(item => item.creatable !== false).map(item => item.id)
  };
}

module.exports = { getOrCreateMachine, run, pause, getStatus };
