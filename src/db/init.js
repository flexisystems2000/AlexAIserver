const fs = require("node:fs");
const path = require("node:path");
const { query } = require("./pool");

async function initializeDatabase() {
  for (const file of ["schema.sql", "whatsapp-auth.sql"]) {
    const schemaPath = path.join(__dirname, file);
    const schema = fs.readFileSync(schemaPath, "utf8");
    await query(schema);
  }
}

module.exports = { initializeDatabase };
