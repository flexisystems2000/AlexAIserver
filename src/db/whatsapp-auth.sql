-- Devora WhatsApp authentication state.
-- Payloads are encrypted by the application with AES-256-GCM before reaching Neon.
-- WHATSAPP_AUTH_ENCRYPTION_KEY must remain in the hosting provider's secret store.

CREATE TABLE IF NOT EXISTS devora_whatsapp_account (
  account_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'disconnected',
  phone_number TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS devora_whatsapp_auth (
  account_id TEXT PRIMARY KEY REFERENCES devora_whatsapp_account(account_id) ON DELETE CASCADE,
  encrypted_creds BYTEA NOT NULL,
  encryption_iv BYTEA NOT NULL,
  encryption_auth_tag BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS devora_whatsapp_keys (
  account_id TEXT NOT NULL REFERENCES devora_whatsapp_account(account_id) ON DELETE CASCADE,
  key_type TEXT NOT NULL,
  key_id TEXT NOT NULL,
  encrypted_value BYTEA NOT NULL,
  encryption_iv BYTEA NOT NULL,
  encryption_auth_tag BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(account_id,key_type,key_id)
);

CREATE INDEX IF NOT EXISTS devora_whatsapp_keys_account_idx
  ON devora_whatsapp_keys(account_id);

INSERT INTO devora_whatsapp_account(account_id,status)
VALUES('primary','disconnected')
ON CONFLICT(account_id) DO NOTHING;
