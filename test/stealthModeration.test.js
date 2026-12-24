const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");

const {
  BOT_ALERT_PRESETS,
  ensurePostagensSchema,
  validateStealthRestrictPayload,
  executeStealthModeration,
} = require("../stealthModeration");

function createTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE logs (
      id INTEGER PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      action TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      message_text TEXT,
      chat_id INTEGER
    ) STRICT;

    CREATE TABLE restricoes (
      id INTEGER PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      username TEXT,
      reason TEXT NOT NULL,
      chat_id INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE reports (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      reporter_id INTEGER NOT NULL,
      target_user_id INTEGER,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id, reporter_id)
    ) STRICT;

    CREATE TABLE reaction_reports (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      reporter_id INTEGER NOT NULL,
      target_user_id INTEGER,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id, reporter_id)
    ) STRICT;
  `);
  ensurePostagensSchema(db);
  return db;
}

test("ensurePostagensSchema migra tabela antiga sem coluna timestamp", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE postagens_conhecidas (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      user_id INTEGER,
      sender_chat_id INTEGER,
      username TEXT,
      message_text TEXT,
      PRIMARY KEY (chat_id, message_id)
    ) STRICT;
  `);

  ensurePostagensSchema(db);
  // Idempotente em chamadas repetidas
  ensurePostagensSchema(db);

  const columns = db
    .prepare("PRAGMA table_info(postagens_conhecidas)")
    .all()
    .map((c) => c.name);
  assert.ok(columns.includes("timestamp"));
});

test("ensurePostagensSchema ignora corrida de duplicate column name entre processos", () => {
  const fakeDb = {
    exec(sql) {
      if (/ALTER TABLE/i.test(sql)) {
        throw new Error("duplicate column name: timestamp");
      }
    },
    prepare() {
      return {
        all: () => [{ name: "chat_id" }, { name: "message_id" }],
      };
    },
  };

  assert.doesNotThrow(() => ensurePostagensSchema(fakeDb));
});

test("validateStealthRestrictPayload aplica padrões e valida campos", () => {
  const valid = validateStealthRestrictPayload({
    chat_id: -100123456,
    message_id: 42,
    user_id: 999,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.value.durationSeconds, 86400);
  assert.equal(valid.value.alertText, BOT_ALERT_PRESETS.palavra_proibida);
  assert.match(valid.value.reason, /24 horas/);

  const silent = validateStealthRestrictPayload({
    chat_id: -100123456,
    message_id: 42,
    duration_seconds: 0,
    alert_text: "",
  });
  assert.equal(silent.ok, true);
  assert.equal(silent.value.durationSeconds, 0);
  assert.equal(silent.value.alertText, "");

  assert.equal(
    validateStealthRestrictPayload({ chat_id: "abc", message_id: 1 }).ok,
    false,
  );
  assert.equal(
    validateStealthRestrictPayload({ chat_id: -1001, message_id: 0 }).ok,
    false,
  );
  assert.equal(
    validateStealthRestrictPayload({
      chat_id: -1001,
      message_id: 5,
      duration_seconds: 10,
    }).ok,
    false,
  );
  assert.equal(
    validateStealthRestrictPayload({
      chat_id: -1001,
      message_id: 5,
      alert_text: "a".repeat(4001),
    }).ok,
    false,
  );
});

test("executeStealthModeration restringe, apaga, avisa como bot e limpa registros", async () => {
  const db = createTestDb();
  db.prepare(
    `INSERT INTO postagens_conhecidas
      (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(-100500, 77, 12345, null, "fulano", "mensagem suspeita", 1700000000000);
  db.prepare(
    "INSERT INTO reports VALUES (?, ?, ?, ?, ?)",
  ).run(-100500, 77, 999, 12345, 1700000000000);

  const calls = [];
  const fakeFetch = async (url, options) => {
    const method = url.split("/").pop();
    const body = JSON.parse(options.body);
    calls.push({ method, body });
    return { json: async () => ({ ok: true, result: true }) };
  };

  const validation = validateStealthRestrictPayload({
    chat_id: -100500,
    message_id: 77,
    duration_seconds: 3600,
    alert_text: "MENSAGEM APAGADA!",
    reason: "Spam disfarçado",
  });

  const fixedNow = 1700001000000;
  const result = await executeStealthModeration({
    db,
    token: "TEST_TOKEN",
    input: validation.value,
    fetchImpl: fakeFetch,
    now: () => fixedNow,
  });

  assert.equal(result.ok, true);
  assert.equal(result.deleted, true);
  assert.equal(result.restricted, true);
  assert.equal(result.alertSent, true);
  assert.deepEqual(result.warnings, []);

  assert.deepEqual(
    calls.map((c) => c.method),
    ["restrictChatMember", "deleteMessage", "sendMessage"],
  );
  assert.equal(calls[0].body.user_id, 12345);
  assert.deepEqual(calls[0].body.permissions, { can_send_messages: false });
  assert.equal(calls[0].body.until_date, Math.floor(fixedNow / 1000) + 3600);
  assert.equal(calls[1].body.message_id, 77);
  assert.equal(calls[2].body.text, "MENSAGEM APAGADA!");

  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM postagens_conhecidas").get().n,
    0,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 0);

  const log = db.prepare("SELECT * FROM logs").get();
  assert.equal(log.action, "restricao_como_bot");
  assert.equal(log.username, "fulano");
  assert.equal(log.message_text, "mensagem suspeita");

  const restricao = db.prepare("SELECT * FROM restricoes").get();
  assert.equal(restricao.user_id, 12345);
  assert.equal(restricao.reason, "Spam disfarçado");
});

test("executeStealthModeration modo silencioso e só apagar não restringe nem envia alerta", async () => {
  const db = createTestDb();
  db.prepare(
    `INSERT INTO postagens_conhecidas
      (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(-100500, 88, 12345, null, "maria", "off-topic", 1700000000000);

  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ method: url.split("/").pop(), body: JSON.parse(options.body) });
    return { json: async () => ({ ok: true, result: true }) };
  };

  const validation = validateStealthRestrictPayload({
    chat_id: -100500,
    message_id: 88,
    duration_seconds: 0,
    alert_text: "",
  });

  const result = await executeStealthModeration({
    db,
    token: "TEST_TOKEN",
    input: validation.value,
    fetchImpl: fakeFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.deleted, true);
  assert.equal(result.restricted, false);
  assert.equal(result.alertSent, false);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["deleteMessage"],
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM restricoes").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM logs").get().n, 1);
});

test("executeStealthModeration aborta sem apagar nem avisar quando Telegram recusa restrição (ex.: admin)", async () => {
  const db = createTestDb();
  db.prepare(
    `INSERT INTO postagens_conhecidas
      (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(-100500, 99, 777, null, "admin_user", "aviso", 1700000000000);

  const calls = [];
  const fakeFetch = async (url) => {
    const method = url.split("/").pop();
    calls.push(method);
    return {
      json: async () => ({
        ok: false,
        description: "Bad Request: user is an administrator of the chat",
      }),
    };
  };

  const validation = validateStealthRestrictPayload({
    chat_id: -100500,
    message_id: 99,
    duration_seconds: 86400,
  });

  const result = await executeStealthModeration({
    db,
    token: "TEST_TOKEN",
    input: validation.value,
    fetchImpl: fakeFetch,
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /administrator/);
  assert.deepEqual(calls, ["restrictChatMember"]);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM postagens_conhecidas").get().n,
    1,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM logs").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM restricoes").get().n, 0);
});

test("executeStealthModeration bloqueia postagens de admin anônimo do grupo", async () => {
  const db = createTestDb();
  db.prepare(
    `INSERT INTO postagens_conhecidas
      (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(-100500, 101, 1087968824, -100500, "GroupAnonymousBot", "post", 1700000000000);

  const validation = validateStealthRestrictPayload({
    chat_id: -100500,
    message_id: 101,
  });

  const result = await executeStealthModeration({
    db,
    token: "TEST_TOKEN",
    input: validation.value,
    fetchImpl: async () => {
      throw new Error("não deveria chamar Telegram API");
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /admin anônimo/i);
});
