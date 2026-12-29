"use strict";

const crypto = require("node:crypto");
const { BufferJSON, initAuthCreds, proto } = require("@whiskeysockets/baileys");
const { Client } = require("pg");
const config = require("../config");
const { pool } = require("../db/pool");
const logger = require("pino")({ level: process.env.LOG_LEVEL || "info" });

let writeQueue = Promise.resolve();
let generation = 0;
let leaseClient = null;

function getKey() {
  const encoded = process.env.WHATSAPP_AUTH_ENCRYPTION_KEY;
  if (!encoded) throw new Error("WHATSAPP_AUTH_ENCRYPTION_KEY is required.");
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("WHATSAPP_AUTH_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return key;
}
function serialize(value) { return JSON.stringify(value, BufferJSON.replacer); }
function deserialize(value) { return JSON.parse(value, BufferJSON.reviver); }
function seal(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(serialize(value), "utf8"), cipher.final()]);
  return { encrypted, iv, tag: cipher.getAuthTag() };
}
function unseal(row, column) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), row.encryption_iv);
  decipher.setAuthTag(row.encryption_auth_tag);
  const plain = Buffer.concat([decipher.update(row[column]), decipher.final()]).toString("utf8");
  return deserialize(plain);
}
function serial(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

// Session-level advisory locks must use a real PostgreSQL session. DATABASE_URL
// may point at Neon PgBouncer's transaction pooler, which can move each query to
// a different backend and leave session locks orphaned when a client is returned.
// Derive Neon's direct endpoint for this one long-lived lease connection; keep
// ordinary application queries on the existing pooled connection.
function directDatabaseUrl() {
  const url = new URL(config.databaseUrl);
  if (url.hostname.includes("-pooler.")) {
    url.hostname = url.hostname.replace("-pooler.", ".");
  }
  return url.toString();
}

function createLeaseClient() {
  const connectionString = directDatabaseUrl();
  const url = new URL(connectionString);
  return new Client({
    connectionString,
    ssl: url.hostname === "localhost" ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    keepAlive: true
  });
}

// Hold this dedicated direct PostgreSQL session for the full WhatsApp socket
// lifetime. Never return it to a PgBouncer-backed pool while its advisory lock
// is held.
async function acquireConnectionLease() {
  if (leaseClient) return true;
  const client = createLeaseClient();
  try {
    await client.connect();
    const result = await client.query(
      "SELECT pg_try_advisory_lock(19021, 1) AS acquired, pg_backend_pid() AS backend_pid"
    );
    if (!result.rows[0]?.acquired) {
      logger.warn({ backendPid: result.rows[0]?.backend_pid ?? null },
        "WhatsApp connection lease is owned by another PostgreSQL session.");
      await client.end();
      return false;
    }
    leaseClient = client;
    logger.info({ backendPid: result.rows[0]?.backend_pid ?? null, processId: process.pid },
      "WhatsApp connection lease acquired on dedicated direct PostgreSQL session.");
    return true;
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
}

async function releaseConnectionLease() {
  if (!leaseClient) return;
  const client = leaseClient;
  leaseClient = null;
  try {
    const result = await client.query("SELECT pg_advisory_unlock(19021, 1) AS released");
    logger.info({ released: result.rows[0]?.released ?? null, processId: process.pid },
      "WhatsApp connection lease released on its owning PostgreSQL session.");
  } finally {
    await client.end();
  }
}

async function loadAuthState() {
  const currentGeneration = generation;
  const credsResult = await pool.query(
    "SELECT encrypted_creds,encryption_iv,encryption_auth_tag FROM devora_whatsapp_auth WHERE account_id='primary'"
  );
  const creds = credsResult.rowCount ? unseal(credsResult.rows[0], "encrypted_creds") : initAuthCreds();

  const state = {
    creds,
    keys: {
      get: async (type, ids) => {
        if (!ids.length) return {};
        // Do not let a Signal read overtake key writes that are still queued
        // for commit. A stale/missing session at this boundary causes
        // libsignal SessionNotFound during decrypt or message encryption.
        await writeQueue;
        const result = await pool.query(
          "SELECT key_id,encrypted_value,encryption_iv,encryption_auth_tag FROM devora_whatsapp_keys WHERE account_id='primary' AND key_type=$1 AND key_id=ANY($2::text[])",
          [type, ids]
        );
        const values = {};
        for (const row of result.rows) {
          let value = unseal(row, "encrypted_value");
          if (type === "app-state-sync-key" && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          values[row.key_id] = value;
        }
        if (result.rowCount !== ids.length) {
          logger.warn({ keyType: type, requested: ids.length, found: result.rowCount, missing: ids.length - result.rowCount },
            "WhatsApp Signal key lookup returned fewer rows than requested");
        } else {
          logger.debug({ keyType: type, requested: ids.length }, "WhatsApp Signal key lookup completed");
        }
        return values;
      },
      set: data => serial(async () => {
        if (currentGeneration !== generation) return;
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          for (const [type, entries] of Object.entries(data)) {
            for (const [keyId, value] of Object.entries(entries)) {
              if (value === null || value === undefined) {
                await client.query(
                  "DELETE FROM devora_whatsapp_keys WHERE account_id='primary' AND key_type=$1 AND key_id=$2",
                  [type, keyId]
                );
              } else {
                const sealed = seal(value);
                await client.query(
                  `INSERT INTO devora_whatsapp_keys(account_id,key_type,key_id,encrypted_value,encryption_iv,encryption_auth_tag)
                   VALUES('primary',$1,$2,$3,$4,$5)
                   ON CONFLICT(account_id,key_type,key_id) DO UPDATE SET encrypted_value=EXCLUDED.encrypted_value,
                   encryption_iv=EXCLUDED.encryption_iv,encryption_auth_tag=EXCLUDED.encryption_auth_tag,updated_at=now()`,
                  [type, keyId, sealed.encrypted, sealed.iv, sealed.tag]
                );
              }
            }
          }
          await client.query("COMMIT");
          const changed = Object.entries(data).map(([keyType, entries]) => ({
            keyType, count: Object.keys(entries).length
          }));
          logger.debug({ changed }, "WhatsApp Signal key batch committed to Neon");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally { client.release(); }
      })
    }
  };

  const saveCreds = () => serial(async () => {
    if (currentGeneration !== generation) return;
    const sealed = seal(state.creds);
    await pool.query(
      `INSERT INTO devora_whatsapp_auth(account_id,encrypted_creds,encryption_iv,encryption_auth_tag)
       VALUES('primary',$1,$2,$3)
       ON CONFLICT(account_id) DO UPDATE SET encrypted_creds=EXCLUDED.encrypted_creds,
       encryption_iv=EXCLUDED.encryption_iv,encryption_auth_tag=EXCLUDED.encryption_auth_tag,updated_at=now()`,
      [sealed.encrypted, sealed.iv, sealed.tag]
    );
  });

  if (!credsResult.rowCount) await saveCreds();
  return { state, saveCreds };
}

async function purgeAuthState(status = "logged_out") {
  return serial(async () => {
    // Invalidate callbacks from every socket created before this purge.
    generation += 1;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM devora_whatsapp_keys WHERE account_id='primary'");
      await client.query("DELETE FROM devora_whatsapp_auth WHERE account_id='primary'");
      // Devora is a single-owner installation: logout clears its saved memories,
      // task prompts/results and event history as well as WhatsApp session data.
      await client.query("DELETE FROM devora_events");
      await client.query("DELETE FROM devora_tasks");
      await client.query("DELETE FROM devora_memories");
      await client.query(
        "UPDATE devora_whatsapp_account SET status=$1,phone_number=NULL,updated_at=now() WHERE account_id='primary'",
        [status]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  });
}

async function setAccountStatus(status, phoneNumber = null) {
  await pool.query(
    `INSERT INTO devora_whatsapp_account(account_id,status,phone_number,updated_at)
     VALUES('primary',$1,$2,now())
     ON CONFLICT(account_id) DO UPDATE SET status=EXCLUDED.status,
     phone_number=COALESCE(EXCLUDED.phone_number,devora_whatsapp_account.phone_number),updated_at=now()`,
    [status, phoneNumber]
  );
}

async function getAccountStatus() {
  const result = await pool.query(
    "SELECT status,phone_number,updated_at FROM devora_whatsapp_account WHERE account_id='primary'"
  );
  return result.rows[0] || { status: "disconnected", phone_number: null };
}

module.exports = {
  loadAuthState,
  purgeAuthState,
  setAccountStatus,
  getAccountStatus,
  acquireConnectionLease,
  releaseConnectionLease
};
