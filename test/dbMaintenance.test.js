const test = require("node:test");
const assert = require("node:assert/strict");

const {
  HOUR_MS,
  DAY_MS,
  cleanupOldRecords,
  startCleanupScheduler,
} = require("../dbMaintenance");

const DB_MODULE_PATH = require.resolve("../db");

function loadInMemoryDb() {
  const previousDbPath = process.env.DB_PATH;
  process.env.DB_PATH = ":memory:";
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

test("db.js cria todos os índices de filtro e ordenação esperados", () => {
  const db = loadInMemoryDb();
  try {
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name);

    assert.deepEqual(indexes, [
      "idx_logs_timestamp",
      "idx_postagens_chat_timestamp",
      "idx_postagens_timestamp",
      "idx_reaction_reports_timestamp",
      "idx_reports_timestamp",
      "idx_restricoes_timestamp",
    ]);
  } finally {
    db.close();
  }
});

test("consultas do painel usam os índices sem ordenação em B-tree temporária", () => {
  const db = loadInMemoryDb();
  try {
    const byChatPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM postagens_conhecidas
         WHERE chat_id = ?
         ORDER BY timestamp DESC, message_id DESC
         LIMIT 100`,
      )
      .all(-1001)
      .map((row) => row.detail)
      .join(" | ");
    assert.match(byChatPlan, /idx_postagens_chat_timestamp/);
    assert.doesNotMatch(byChatPlan, /TEMP B-TREE/i);

    const allPostsPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM postagens_conhecidas
         ORDER BY timestamp DESC, message_id DESC
         LIMIT 100`,
      )
      .all()
      .map((row) => row.detail)
      .join(" | ");
    assert.match(allPostsPlan, /idx_postagens_timestamp/);
    assert.doesNotMatch(allPostsPlan, /TEMP B-TREE/i);

    const logsPlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM logs ORDER BY timestamp DESC LIMIT 100")
      .all()
      .map((row) => row.detail)
      .join(" | ");
    assert.match(logsPlan, /idx_logs_timestamp/);
    assert.doesNotMatch(logsPlan, /TEMP B-TREE/i);

    const restricoesPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM restricoes ORDER BY timestamp DESC LIMIT 100",
      )
      .all()
      .map((row) => row.detail)
      .join(" | ");
    assert.match(restricoesPlan, /idx_restricoes_timestamp/);
    assert.doesNotMatch(restricoesPlan, /TEMP B-TREE/i);
  } finally {
    db.close();
  }
});

test("cleanupOldRecords remove postagens/reports > 48h, postagens sem timestamp e logs > 30 dias", () => {
  const db = loadInMemoryDb();
  try {
    const now = 1_800_000_000_000;

    // Postagens: 1 antiga (>48h), 1 legada (NULL), 1 recente (12h)
    const insertPost = db.prepare(
      `INSERT INTO postagens_conhecidas
        (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPost.run(-1001, 1, 10, null, "antigo", "msg antiga", now - 49 * HOUR_MS);
    insertPost.run(-1001, 2, 11, null, "legado", "sem data", null);
    insertPost.run(-1001, 3, 12, null, "recente", "msg recente", now - 12 * HOUR_MS);

    // Reports: 1 antigo (>48h), 1 recente (10h)
    const insertReport = db.prepare(
      "INSERT INTO reports (chat_id, message_id, reporter_id, target_user_id, timestamp) VALUES (?, ?, ?, ?, ?)",
    );
    insertReport.run(-1001, 1, 100, 10, now - 50 * HOUR_MS);
    insertReport.run(-1001, 3, 101, 12, now - 10 * HOUR_MS);

    // Reaction reports: 1 antigo (>48h), 1 recente (1h)
    const insertReactionReport = db.prepare(
      "INSERT INTO reaction_reports (chat_id, message_id, reporter_id, target_user_id, timestamp) VALUES (?, ?, ?, ?, ?)",
    );
    insertReactionReport.run(-1001, 1, 200, 10, now - 49 * HOUR_MS);
    insertReactionReport.run(-1001, 3, 201, 12, now - 1 * HOUR_MS);

    // Logs: 1 antigo (>30d), 1 recente (5d)
    const insertLog = db.prepare(
      "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertLog.run(now - 31 * DAY_MS, "link", 10, "antigo", "http://x", -1001);
    insertLog.run(now - 5 * DAY_MS, "link", 12, "recente", "http://y", -1001);

    const removed = cleanupOldRecords(db, { now: () => now });
    assert.deepEqual(removed, {
      postagens: 2,
      reports: 1,
      reactionReports: 1,
      logs: 1,
      total: 5,
    });

    const remainingPosts = db
      .prepare("SELECT message_id FROM postagens_conhecidas")
      .all()
      .map((r) => r.message_id);
    assert.deepEqual(remainingPosts, [3]);

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 1);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM reaction_reports").get().n,
      1,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM logs").get().n, 1);
  } finally {
    db.close();
  }
});

test("startCleanupScheduler executa na inicialização e para corretamente", () => {
  const db = loadInMemoryDb();
  const logged = [];
  const logger = {
    log: (msg) => logged.push(msg),
    error: (msg) => logged.push(msg),
  };

  try {
    const now = 1_800_000_000_000;
    db.prepare(
      `INSERT INTO postagens_conhecidas
        (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(-1001, 99, 10, null, "antigo", "velha", now - 72 * HOUR_MS);

    const scheduler = startCleanupScheduler(db, {
      now: () => now,
      intervalMs: DAY_MS,
      logger,
    });

    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM postagens_conhecidas").get().n,
        0,
      );
      assert.equal(logged.length, 1);
      assert.match(logged[0], /1 postagens/);
    } finally {
      scheduler.stop();
    }
  } finally {
    db.close();
  }
});
