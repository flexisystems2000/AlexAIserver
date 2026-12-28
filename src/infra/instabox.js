const { Sandbox, InstaboxError } = require("@insforge/instabox-sdk");
const config = require("../config");
const db = require("../db/repository");

let cachedSandbox = null;
let cachedMachineId = null;

function sdkOptions() {
  if (!config.instabox.apiKey) throw new Error("InstaBox is not configured. Set INSTABOX_API_KEY.");
  return { apiKey: config.instabox.apiKey };
}

async function connect(machineId, resume = true) {
  const sandbox = await Sandbox.connect(machineId, {
    ...sdkOptions(),
    resume
  });
  cachedSandbox = sandbox;
  cachedMachineId = machineId;
  return sandbox;
}

async function getOrCreateMachine() {
  if (cachedSandbox && cachedMachineId) return cachedSandbox;

  const existing = await db.getActiveMachine();
  if (existing?.machine_id) {
    try {
      const sandbox = await connect(existing.machine_id, true);
      await db.saveMachine({
        machineId: existing.machine_id,
        name: existing.machine_name,
        template: existing.template,
        state: "running",
        metadata: existing.metadata
      });
      return sandbox;
    } catch (error) {
      await db.addEvent(null, "instabox_reconnect_failed", {
        machineId: existing.machine_id,
        message: error.message
      });
    }
  }

  const sandbox = await Sandbox.create(config.instabox.template, {
    ...sdkOptions(),
    name: config.instabox.machineName
  });

  const machineId = sandbox.id || sandbox.machineId;
  if (!machineId) throw new Error("InstaBox did not return a machine ID.");

  cachedSandbox = sandbox;
  cachedMachineId = machineId;

  await db.saveMachine({
    machineId,
    name: config.instabox.machineName,
    template: config.instabox.template,
    state: "running",
    metadata: { createdBy: "devora" }
  });
  await db.addEvent(null, "instabox_machine_created", { machineId });
  return sandbox;
}

async function run(command, options = {}) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("A non-empty shell command is required.");
  }
  const sandbox = await getOrCreateMachine();
  return sandbox.commands.run(command, {
    timeout: options.timeout || 120000,
    background: Boolean(options.background),
    envs: options.envs || {}
  });
}

async function pause() {
  if (!cachedSandbox) {
    const existing = await db.getActiveMachine();
    if (!existing) return { paused: false, reason: "no-machine" };
    await connect(existing.machine_id, false);
  }
  await cachedSandbox.pause();
  await db.saveMachine({
    machineId: cachedMachineId,
    name: config.instabox.machineName,
    state: "paused",
    metadata: {}
  });
  cachedSandbox = null;
  cachedMachineId = null;
  return { paused: true };
}

function getErrorDetails(error) {
  if (error instanceof InstaboxError) {
    return { name: error.name, code: error.code, status: error.status, message: error.message };
  }
  return { name: error.name, message: error.message };
}

module.exports = { getOrCreateMachine, run, pause, getErrorDetails };
