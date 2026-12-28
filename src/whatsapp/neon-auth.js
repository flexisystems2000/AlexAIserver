"use strict";

const crypto = require("node:crypto");
const { BufferJSON, initAuthCreds, proto } = require("@whiskeysockets/baileys");
const { pool } = require("../db/pool");

let writeQueue = Promise.resolve();
let generation = 0;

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
    generation += 1;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM devora_whatsapp_keys WHERE account_id='primary'");
      await client.query("DELETE FROM devora_whatsapp_auth WHERE account_id='primary'");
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

module.exports = { loadAuthState, purgeAuthState, setAccountStatus, getAccountStatus };
