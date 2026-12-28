CREATE TABLE IF NOT EXISTS devora_machines (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'instabox',
  machine_id TEXT NOT NULL UNIQUE,
  machine_name TEXT NOT NULL,
  template TEXT,
  state TEXT NOT NULL DEFAULT 'unknown',
  last_snapshot_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS devora_tasks (
  id UUID PRIMARY KEY,
  whatsapp_jid TEXT,
  requester_jid TEXT,
  repository TEXT,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  machine_id TEXT,
  result TEXT,
  error TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS devora_tasks_requester_created_idx
  ON devora_tasks (requester_jid, created_at DESC);

CREATE TABLE IF NOT EXISTS devora_memories (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  memory_key TEXT NOT NULL,
  memory_value JSONB NOT NULL,
  importance SMALLINT NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (scope, scope_id, memory_key)
);

CREATE INDEX IF NOT EXISTS devora_memories_scope_idx
  ON devora_memories (scope, scope_id, importance DESC);

CREATE TABLE IF NOT EXISTS devora_events (
  id BIGSERIAL PRIMARY KEY,
  task_id UUID REFERENCES devora_tasks(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS devora_events_task_idx
  ON devora_events (task_id, created_at);
