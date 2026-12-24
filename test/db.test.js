const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DB_MODULE_PATH = require.resolve("../db");

function loadDbWithPath(dbPath) {
  const previousDbPath = process.env.DB_PATH;
  process.env.DB_PATH = dbPath;
  delete require.cache[DB_MODULE_PATH];

  try {
    return require("../db");
  } finally {
    delete require.cache[DB_MODULE_PATH];
    if (previousDbPath === undefined) {
      delete process.env.DB_PATH;
    } else {
      process.env.DB_PATH = previousDbPath;
    }
  }
}

test("db.js inicializa todas as tabelas esperadas e PRAGMA busy_timeout em memória", () => {
  const db = loadDbWithPath(":memory:");
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name);

    assert.deepEqual(tables, [
      "dominios_permitidos",
      "logs",
      "membros_conhecidos",
      "postagens_conhecidas",
      "proibidas",
      "reaction_reports",
      "regras",
      "reports",
      "restricoes",
    ]);

    const busyTimeout = db.prepare("PRAGMA busy_timeout").get();
    assert.equal(busyTimeout.timeout, 5000);

    const postagensColumns = db
      .prepare("PRAGMA table_info(postagens_conhecidas)")
      .all()
      .map((column) => column.name);
    assert.ok(postagensColumns.includes("timestamp"));
  } finally {
    db.close();
  }
});

test("db.js impõe unicidade, chaves compostas e tipagem STRICT nas tabelas", () => {
  const db = loadDbWithPath(":memory:");
  try {
    db.prepare("INSERT INTO proibidas (value) VALUES (?)").run("spam");
    assert.throws(
      () => db.prepare("INSERT INTO proibidas (value) VALUES (?)").run("spam"),
      /UNIQUE/i,
    );

    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO logs (timestamp, action, chat_id) VALUES (?, ?, ?)",
          )
          .run("nao-inteiro", "link", -1001),
      /cannot store TEXT value in INT(?:EGER)? column/i,
    );

    const insertReport = db.prepare(
      "INSERT OR IGNORE INTO reports (chat_id, message_id, reporter_id, target_user_id, timestamp) VALUES (?, ?, ?, ?, ?)",
    );
    assert.equal(insertReport.run(-1001, 10, 42, 99, 1700000000000).changes, 1);
    assert.equal(insertReport.run(-1001, 10, 42, 99, 1700000000001).changes, 0);

    const upsertMember = db.prepare(
      `INSERT INTO membros_conhecidos
        (chat_id, chat_title, user_id, username, first_name, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_id, user_id) DO UPDATE SET
        chat_title = excluded.chat_title,
        username = excluded.username,
        last_seen_at = excluded.last_seen_at`,
    );
    upsertMember.run(-1001, "Grupo A", 7, "joao", "João", 1000);
    upsertMember.run(-1001, "Grupo Renomeado", 7, "joao2", "João", 2000);

    const member = db
      .prepare(
        "SELECT chat_title, username, last_seen_at FROM membros_conhecidos WHERE chat_id = ? AND user_id = ?",
      )
      .get(-1001, 7);
    assert.deepEqual(
      { ...member },
      {
        chat_title: "Grupo Renomeado",
        username: "joao2",
        last_seen_at: 2000,
      },
    );
  } finally {
    db.close();
  }
});

test("db.js cria diretórios pai automaticamente e ativa WAL para banco em disco", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bot-db-test-"));
  const nestedDbPath = path.join(tempRoot, "nested", "data", "test.db");

  let db;
  try {
    db = loadDbWithPath(nestedDbPath);
    assert.equal(fs.existsSync(nestedDbPath), true);

    const journal = db.prepare("PRAGMA journal_mode").get();
    assert.equal(String(journal.journal_mode).toLowerCase(), "wal");
  } finally {
    if (db) db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
