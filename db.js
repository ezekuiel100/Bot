const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { ensurePostagensSchema } = require("./stealthModeration");
const { ensureAllowedDomainsSchema } = require("./domainWhitelist");
const { ensureDatabaseIndexes } = require("./dbMaintenance");

const dbPath =
  process.env.DB_PATH?.trim() || path.join(__dirname, "data", "database.db");

if (dbPath !== ":memory:") {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

const db = new DatabaseSync(dbPath);

db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS proibidas (
    key INTEGER PRIMARY KEY,
    value TEXT UNIQUE NOT NULL
  ) STRICT;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    action TEXT NOT NULL,
    user_id INTEGER,
    username TEXT,
    message_text TEXT,
    chat_id INTEGER
  ) STRICT;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS restricoes (
    id INTEGER PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    username TEXT,
    reason TEXT NOT NULL,
    chat_id INTEGER NOT NULL
  ) STRICT;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS membros_conhecidos (
    chat_id INTEGER NOT NULL,
    chat_title TEXT,
    user_id INTEGER NOT NULL,
    username TEXT,
    first_name TEXT,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, user_id)
  ) STRICT;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS regras (
    chat_id INTEGER PRIMARY KEY,
    texto TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS reports (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    reporter_id INTEGER NOT NULL,
    target_user_id INTEGER,
    timestamp INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id, reporter_id)
  ) STRICT;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS reaction_reports (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    reporter_id INTEGER NOT NULL,
    target_user_id INTEGER,
    timestamp INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id, reporter_id)
  ) STRICT;
`);

ensurePostagensSchema(db);
ensureAllowedDomainsSchema(db);
ensureDatabaseIndexes(db);

module.exports = db;
