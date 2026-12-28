const fs = require("node:fs");
const path = require("node:path");
const { query } = require("./pool");

async function initializeDatabase() {
  const schemaPath = path.join(__dirname, "schema.sql");
  const schema = fs.readFileSync(schemaPath, "utf8");
  await query(schema);
}

module.exports = { initializeDatabase };
