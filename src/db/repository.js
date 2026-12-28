const { query } = require("./pool");

async function createTask({ id, whatsappJid, requesterJid, repository, instruction }) {
  const result = await query(
    `INSERT INTO devora_tasks
      (id, whatsapp_jid, requester_jid, repository, instruction)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [id, whatsappJid || null, requesterJid || null, repository || null, instruction]
  );
  return result.rows[0];
}

async function updateTask(id, fields) {
  const allowed = ["status", "machine_id", "result", "error", "started_at", "finished_at"];
  const entries = Object.entries(fields).filter(([key]) => allowed.includes(key));
  if (!entries.length) return null;
  const values = [id];
  const setters = entries.map(([key, value], index) => {
    values.push(value);
    return `${key} = $${index + 2}`;
  });
  const result = await query(
    `UPDATE devora_tasks SET ${setters.join(", ")}, updated_at = NOW()
     WHERE id = $1 RETURNING *`, values
  );
  return result.rows[0] || null;
}

async function saveMachine(machine) {
  const result = await query(
    `INSERT INTO devora_machines
      (machine_id, machine_name, template, state, metadata)
     VALUES ($1,$2,$3,$4,$5::jsonb)
     ON CONFLICT (machine_id) DO UPDATE SET
       state = EXCLUDED.state, metadata = EXCLUDED.metadata, updated_at = NOW()
     RETURNING *`,
    [machine.machineId, machine.name, machine.template || null,
      machine.state || "unknown", JSON.stringify(machine.metadata || {})]
  );
  return result.rows[0];
}

async function getActiveMachine() {
  const result = await query(
    `SELECT * FROM devora_machines
     WHERE state NOT IN ('gone','deleted','error')
     ORDER BY updated_at DESC LIMIT 1`
  );
  return result.rows[0] || null;
}

async function addEvent(taskId, eventType, details = {}) {
  await query(
    "INSERT INTO devora_events (task_id, event_type, details) VALUES ($1,$2,$3::jsonb)",
    [taskId || null, eventType, JSON.stringify(details)]
  );
}

async function remember(scope, scopeId, key, value, importance = 3) {
  await query(
    `INSERT INTO devora_memories (scope, scope_id, memory_key, memory_value, importance)
     VALUES ($1,$2,$3,$4::jsonb,$5)
     ON CONFLICT (scope, scope_id, memory_key) DO UPDATE SET
       memory_value = EXCLUDED.memory_value,
       importance = EXCLUDED.importance,
       updated_at = NOW()`,
    [scope, scopeId, key, JSON.stringify(value), importance]
  );
}

async function recall(scope, scopeId, limit = 12) {
  const result = await query(
    `SELECT memory_key, memory_value, importance FROM devora_memories
     WHERE scope = $1 AND scope_id = $2
     ORDER BY importance DESC, updated_at DESC LIMIT $3`,
    [scope, scopeId, limit]
  );
  return result.rows;
}

module.exports = { createTask, updateTask, saveMachine, getActiveMachine, addEvent, remember, recall };
