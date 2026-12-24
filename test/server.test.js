const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const {
  buildServer,
  parseCorsOrigin,
  safeEqual,
  setupGracefulShutdown,
} = require("../server");

const DB_MODULE_PATH = require.resolve("../db");

function createMemoryDb() {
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

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function createTestApp(overrides = {}) {
  const db = overrides.db || createMemoryDb();
  const app = buildServer({
    db,
    adminUsername: "admin",
    adminPassword: "super:secret",
    corsOrigin: "http://localhost:3333",
    telegramBotToken: "TEST_BOT_TOKEN",
    logger: false,
    ...overrides,
  });

  return {
    app,
    db,
    authHeaders: { authorization: basicAuth("admin", "super:secret") },
    async close() {
      await app.close();
      db.close();
    },
  };
}

test("buildServer exige ADMIN_PASSWORD e helpers validam CORS e safeEqual", () => {
  const db = createMemoryDb();
  try {
    assert.throws(
      () => buildServer({ db, adminPassword: "", logger: false }),
      /ADMIN_PASSWORD não configurada/,
    );
  } finally {
    db.close();
  }

  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);

  assert.equal(
    parseCorsOrigin("http://localhost:3333"),
    "http://localhost:3333",
  );
  assert.deepEqual(
    parseCorsOrigin("http://a.test, https://b.test , "),
    ["http://a.test", "https://b.test"],
  );
  assert.match(parseCorsOrigin(""), /^http:\/\//);
});

test("autenticação Basic protege rotas e libera preflight OPTIONS", async () => {
  const ctx = createTestApp();
  try {
    const noAuth = await ctx.app.inject({ method: "GET", url: "/palavras" });
    assert.equal(noAuth.statusCode, 401);
    assert.match(noAuth.headers["www-authenticate"], /^Basic /);
    assert.equal(noAuth.json().error, "Autenticação obrigatória");

    const wrongPass = await ctx.app.inject({
      method: "GET",
      url: "/palavras",
      headers: { authorization: basicAuth("admin", "errada") },
    });
    assert.equal(wrongPass.statusCode, 401);
    assert.equal(wrongPass.json().error, "Credenciais inválidas");

    const preflight = await ctx.app.inject({
      method: "OPTIONS",
      url: "/palavras",
      headers: {
        origin: "http://localhost:3333",
        "access-control-request-method": "GET",
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(
      preflight.headers["access-control-allow-origin"],
      "http://localhost:3333",
    );

    const ok = await ctx.app.inject({
      method: "GET",
      url: "/palavras",
      headers: ctx.authHeaders,
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { success: true, total: 0, data: [] });
  } finally {
    await ctx.close();
  }
});

test("rate limit bloqueia força bruta no Basic Auth com 429 e libera OPTIONS", async () => {
  const ctx = createTestApp({
    rateLimit: { max: 3, timeWindow: "1 minute" },
  });
  try {
    for (let i = 0; i < 3; i += 1) {
      const attempt = await ctx.app.inject({
        method: "GET",
        url: "/palavras",
        headers: { authorization: basicAuth("admin", `errada-${i}`) },
      });
      assert.equal(attempt.statusCode, 401);
    }

    const blockedWrong = await ctx.app.inject({
      method: "GET",
      url: "/palavras",
      headers: { authorization: basicAuth("admin", "errada-3") },
    });
    assert.equal(blockedWrong.statusCode, 429);
    assert.equal(blockedWrong.json().success, false);
    assert.match(blockedWrong.json().error, /Muitas requisições/);
    assert.ok(blockedWrong.headers["retry-after"]);

    // Mesmo com credenciais válidas, o IP bloqueado continua em 429 até a janela expirar.
    const blockedValid = await ctx.app.inject({
      method: "GET",
      url: "/palavras",
      headers: ctx.authHeaders,
    });
    assert.equal(blockedValid.statusCode, 429);

    // Preflight OPTIONS continua liberado mesmo após atingir o limite.
    const preflight = await ctx.app.inject({
      method: "OPTIONS",
      url: "/palavras",
      headers: {
        origin: "http://localhost:3333",
        "access-control-request-method": "GET",
      },
    });
    assert.equal(preflight.statusCode, 204);
  } finally {
    await ctx.close();
  }
});

test("CRUD de /palavras e /palavras/count normaliza, valida e evita duplicatas", async () => {
  const ctx = createTestApp();
  try {
    const missingBody = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
    });
    assert.equal(missingBody.statusCode, 400);

    const nonStringValue = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
      payload: { value: 123 },
    });
    assert.equal(nonStringValue.statusCode, 400);

    const emptyBody = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
      payload: { value: "   " },
    });
    assert.equal(emptyBody.statusCode, 400);

    const tooShort = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
      payload: { value: "a" },
    });
    assert.equal(tooShort.statusCode, 400);

    const addFancy = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
      payload: { value: "𝐆𝐫𝐮𝐩𝐨 VIP" },
    });
    assert.equal(addFancy.statusCode, 200);
    assert.match(addFancy.json().message, /"grupo vip"/);

    const duplicate = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
      payload: { value: "GRUPO VIP" },
    });
    assert.equal(duplicate.statusCode, 409);

    const addEmoji = await ctx.app.inject({
      method: "POST",
      url: "/palavras",
      headers: ctx.authHeaders,
      payload: { value: "👶" },
    });
    assert.equal(addEmoji.statusCode, 200);

    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/palavras",
      headers: ctx.authHeaders,
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().total, 2);

    const countRes = await ctx.app.inject({
      method: "GET",
      url: "/palavras/count",
      headers: ctx.authHeaders,
    });
    assert.deepEqual(countRes.json(), { total: 2 });

    const targetKey = listRes.json().data[0].key;
    const delOk = await ctx.app.inject({
      method: "DELETE",
      url: `/palavras/${targetKey}`,
      headers: ctx.authHeaders,
    });
    assert.equal(delOk.statusCode, 200);

    const delMissing = await ctx.app.inject({
      method: "DELETE",
      url: `/palavras/${targetKey}`,
      headers: ctx.authHeaders,
    });
    assert.equal(delMissing.statusCode, 404);
  } finally {
    await ctx.close();
  }
});

test("rotas de /regras listam grupos conhecidos, validam e salvam/removem regras", async () => {
  const ctx = createTestApp();
  try {
    ctx.db
      .prepare(
        "INSERT INTO membros_conhecidos (chat_id, chat_title, user_id, username, first_name, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(-10010, "Grupo Alpha", 1, "alice", "Alice", 1700000000000);

    const invalidChat = await ctx.app.inject({
      method: "PUT",
      url: "/regras/abc",
      headers: ctx.authHeaders,
      payload: { texto: "Regra 1" },
    });
    assert.equal(invalidChat.statusCode, 400);

    const emptyText = await ctx.app.inject({
      method: "PUT",
      url: "/regras/-10010",
      headers: ctx.authHeaders,
      payload: { texto: "   " },
    });
    assert.equal(emptyText.statusCode, 400);

    const tooLong = await ctx.app.inject({
      method: "PUT",
      url: "/regras/-10010",
      headers: ctx.authHeaders,
      payload: { texto: "x".repeat(4001) },
    });
    assert.equal(tooLong.statusCode, 400);

    const saveRes = await ctx.app.inject({
      method: "PUT",
      url: "/regras/-10010",
      headers: ctx.authHeaders,
      payload: { texto: "Sem spam no grupo" },
    });
    assert.equal(saveRes.statusCode, 200);

    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/regras",
      headers: ctx.authHeaders,
    });
    assert.equal(listRes.statusCode, 200);
    const body = listRes.json();
    assert.equal(body.total, 1);
    assert.equal(body.data[0].chat_id, -10010);
    assert.equal(body.data[0].chat_title, "Grupo Alpha");
    assert.equal(body.data[0].texto, "Sem spam no grupo");

    const delOk = await ctx.app.inject({
      method: "DELETE",
      url: "/regras/-10010",
      headers: ctx.authHeaders,
    });
    assert.equal(delOk.statusCode, 200);

    const delAgain = await ctx.app.inject({
      method: "DELETE",
      url: "/regras/-10010",
      headers: ctx.authHeaders,
    });
    assert.equal(delAgain.statusCode, 404);
  } finally {
    await ctx.close();
  }
});

test("GET /mensagens filtra por chat_id, termo q e limite, retornando grupos", async () => {
  const ctx = createTestApp();
  try {
    ctx.db
      .prepare(
        "INSERT INTO membros_conhecidos (chat_id, chat_title, user_id, username, first_name, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(-1001, "Grupo Um", 10, "joao", "João", 1700000000000);
    ctx.db
      .prepare(
        "INSERT INTO membros_conhecidos (chat_id, chat_title, user_id, username, first_name, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(-1002, "Grupo Dois", 11, "maria", "Maria", 1700000000000);

    const insertPost = ctx.db.prepare(
      `INSERT INTO postagens_conhecidas
        (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPost.run(-1001, 1, 10, null, "joao", "olá pessoal", 1000);
    insertPost.run(-1001, 2, 10, null, "joao", "promoção suspeita", 3000);
    insertPost.run(-1002, 3, 11, null, "maria", "bom dia", 2000);

    const invalidChat = await ctx.app.inject({
      method: "GET",
      url: "/mensagens?chat_id=invalido",
      headers: ctx.authHeaders,
    });
    assert.equal(invalidChat.statusCode, 400);

    const allRes = await ctx.app.inject({
      method: "GET",
      url: "/mensagens?limit=2",
      headers: ctx.authHeaders,
    });
    assert.equal(allRes.statusCode, 200);
    const allBody = allRes.json();
    assert.equal(allBody.total, 2);
    assert.deepEqual(
      allBody.data.map((m) => m.message_id),
      [2, 3],
    );
    assert.equal(allBody.groups.length, 2);

    const filteredRes = await ctx.app.inject({
      method: "GET",
      url: "/mensagens?chat_id=-1001&q=suspeita",
      headers: ctx.authHeaders,
    });
    assert.equal(filteredRes.statusCode, 200);
    assert.equal(filteredRes.json().total, 1);
    assert.equal(filteredRes.json().data[0].message_id, 2);
    assert.equal(filteredRes.json().data[0].chat_title, "Grupo Um");
  } finally {
    await ctx.close();
  }
});

test("POST /mensagens/restringir valida payload, token e executa moderação via API", async () => {
  const calls = [];
  const ctx = createTestApp({
    fetchImpl: async (url, options) => {
      calls.push({
        method: url.split("/").pop(),
        body: JSON.parse(options.body),
      });
      return { json: async () => ({ ok: true, result: true }) };
    },
  });

  try {
    ctx.db
      .prepare(
        `INSERT INTO postagens_conhecidas
          (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(-10050, 55, 777, null, "spammer", "compre agora", 1700000000000);

    const badPayload = await ctx.app.inject({
      method: "POST",
      url: "/mensagens/restringir",
      headers: ctx.authHeaders,
      payload: { chat_id: "x", message_id: 0 },
    });
    assert.equal(badPayload.statusCode, 400);

    const res = await ctx.app.inject({
      method: "POST",
      url: "/mensagens/restringir",
      headers: ctx.authHeaders,
      payload: {
        chat_id: -10050,
        message_id: 55,
        duration_seconds: 3600,
        alert_text: "MENSAGEM APAGADA!",
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.success, true);
    assert.equal(body.deleted, true);
    assert.equal(body.restricted, true);
    assert.equal(body.alertSent, true);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["restrictChatMember", "deleteMessage", "sendMessage"],
    );
  } finally {
    await ctx.close();
  }

  const noTokenCtx = createTestApp({ telegramBotToken: "" });
  try {
    const res = await noTokenCtx.app.inject({
      method: "POST",
      url: "/mensagens/restringir",
      headers: noTokenCtx.authHeaders,
      payload: { chat_id: -10050, message_id: 55 },
    });
    assert.equal(res.statusCode, 500);
    assert.match(res.json().error, /Token do bot não configurado/);
  } finally {
    await noTokenCtx.close();
  }
});

test("rotas de /logs e /restricoes listam e limpam histórico", async () => {
  const ctx = createTestApp();
  try {
    ctx.db
      .prepare(
        "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(1000, "link", 1, "u1", "http://x.com", -1001);
    ctx.db
      .prepare(
        "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(2000, "palavra_proibida", 2, "u2", "palavra", -1001);

    ctx.db
      .prepare(
        "INSERT INTO restricoes (timestamp, user_id, username, reason, chat_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(1500, 2, "u2", "Palavra proibida", -1001);

    const logsRes = await ctx.app.inject({
      method: "GET",
      url: "/logs",
      headers: ctx.authHeaders,
    });
    assert.equal(logsRes.statusCode, 200);
    assert.deepEqual(
      logsRes.json().data.map((l) => l.action),
      ["palavra_proibida", "link"],
    );

    const delLogs = await ctx.app.inject({
      method: "DELETE",
      url: "/logs",
      headers: ctx.authHeaders,
    });
    assert.equal(delLogs.statusCode, 200);

    const logsAfter = await ctx.app.inject({
      method: "GET",
      url: "/logs",
      headers: ctx.authHeaders,
    });
    assert.equal(logsAfter.json().total, 0);

    const restricoesRes = await ctx.app.inject({
      method: "GET",
      url: "/restricoes",
      headers: ctx.authHeaders,
    });
    assert.equal(restricoesRes.statusCode, 200);
    assert.equal(restricoesRes.json().total, 1);
    assert.equal(restricoesRes.json().data[0].reason, "Palavra proibida");
  } finally {
    await ctx.close();
  }
});

test("POST /ban e POST /unrestrict validam entradas, chamam Telegram API e tratam erros", async () => {
  let nextResponse = { ok: true, result: true };
  let shouldThrow = false;
  const calls = [];

  const ctx = createTestApp({
    fetchImpl: async (url, options) => {
      if (shouldThrow) throw new Error("falha de rede");
      calls.push({
        url,
        body: JSON.parse(options.body),
      });
      return { json: async () => nextResponse };
    },
  });

  try {
    ctx.db
      .prepare(
        "INSERT INTO membros_conhecidos (chat_id, chat_title, user_id, username, first_name, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(-1001, "Grupo Teste", 42, "fulano", "Fulano", 1700000000000);

    const emptyBanBody = await ctx.app.inject({
      method: "POST",
      url: "/ban",
      headers: ctx.authHeaders,
    });
    assert.equal(emptyBanBody.statusCode, 400);

    const emptyUnrestrictBody = await ctx.app.inject({
      method: "POST",
      url: "/unrestrict",
      headers: ctx.authHeaders,
    });
    assert.equal(emptyUnrestrictBody.statusCode, 400);

    const missingBan = await ctx.app.inject({
      method: "POST",
      url: "/ban",
      headers: ctx.authHeaders,
      payload: { chat_id: -1001 },
    });
    assert.equal(missingBan.statusCode, 400);

    const banOk = await ctx.app.inject({
      method: "POST",
      url: "/ban",
      headers: ctx.authHeaders,
      payload: { chat_id: -1001, user_id: 42 },
    });
    assert.equal(banOk.statusCode, 200);
    assert.match(calls[0].url, /\/banChatMember$/);
    assert.deepEqual(calls[0].body, { chat_id: -1001, user_id: 42 });

    const unrestrictOk = await ctx.app.inject({
      method: "POST",
      url: "/unrestrict",
      headers: ctx.authHeaders,
      payload: { chat_id: -1001, user_id: 42 },
    });
    assert.equal(unrestrictOk.statusCode, 200);
    assert.match(calls[1].url, /\/restrictChatMember$/);
    assert.equal(calls[1].body.permissions.can_send_messages, true);
    assert.equal(calls[1].body.permissions.can_add_web_page_previews, true);

    const auditLogs = ctx.db
      .prepare("SELECT action, user_id, username, message_text, chat_id FROM logs ORDER BY id ASC")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(auditLogs, [
      {
        action: "ban_painel",
        user_id: 42,
        username: "fulano",
        message_text: "Banido pelo painel",
        chat_id: -1001,
      },
      {
        action: "unrestrict_painel",
        user_id: 42,
        username: "fulano",
        message_text: "Restrição removida pelo painel",
        chat_id: -1001,
      },
    ]);

    nextResponse = { ok: false, description: "Bad Request: user not found" };
    const telegramErr = await ctx.app.inject({
      method: "POST",
      url: "/ban",
      headers: ctx.authHeaders,
      payload: { chat_id: -1001, user_id: 99 },
    });
    assert.equal(telegramErr.statusCode, 400);
    assert.equal(telegramErr.json().error, "Bad Request: user not found");

    // Ações recusadas pelo Telegram não devem entrar no histórico de auditoria.
    assert.equal(
      ctx.db.prepare("SELECT COUNT(*) as total FROM logs").get().total,
      2,
    );

    shouldThrow = true;
    const networkErr = await ctx.app.inject({
      method: "POST",
      url: "/unrestrict",
      headers: ctx.authHeaders,
      payload: { chat_id: -1001, user_id: 99 },
    });
    assert.equal(networkErr.statusCode, 500);
    assert.equal(networkErr.json().error, "falha de rede");
  } finally {
    await ctx.close();
  }
});

test("graceful shutdown do painel fecha Fastify e SQLite em SIGTERM/SIGINT", async () => {
  const ctx = createTestApp();
  let fastifyCloseCalls = 0;
  let dbCloseCalls = 0;

  const originalFastifyClose = ctx.app.close.bind(ctx.app);
  ctx.app.close = async () => {
    fastifyCloseCalls += 1;
    return originalFastifyClose();
  };

  const originalDbClose = ctx.db.close.bind(ctx.db);
  ctx.db.close = () => {
    dbCloseCalls += 1;
    return originalDbClose();
  };

  const fakeProcess = new EventEmitter();
  const exitCodes = [];
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  fakeProcess.exit = (code) => {
    exitCodes.push(code);
    resolveExit(code);
  };

  const detach = setupGracefulShutdown(ctx.app, ctx.db, fakeProcess);
  try {
    fakeProcess.emit("SIGINT", "SIGINT");
    fakeProcess.emit("SIGTERM", "SIGTERM");

    const code = await exited;
    assert.equal(code, 0);
    assert.deepEqual(exitCodes, [0]);
    assert.equal(fastifyCloseCalls, 1);
    assert.equal(dbCloseCalls, 1);
  } finally {
    detach();
    if (fastifyCloseCalls === 0) await originalFastifyClose();
    if (dbCloseCalls === 0) originalDbClose();
  }
});
