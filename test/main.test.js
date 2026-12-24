const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const {
  REPORT_REACTION,
  reactionListHasReport,
  messageHasLink,
  messageIsForwarded,
  parseReportThreshold,
  createBotApp,
  setupGracefulShutdown,
} = require("../main");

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

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createMockBot({ adminsByChat = {} } = {}) {
  const eventHandlers = new Map();
  const textHandlers = [];

  const calls = {
    setMyCommands: [],
    sendMessage: [],
    deleteMessage: [],
    restrictChatMember: [],
    getChatAdministrators: [],
  };

  const bot = {
    calls,
    adminsByChat,
    getChatAdministratorsImpl: null,

    on(event, handler) {
      if (!eventHandlers.has(event)) eventHandlers.set(event, []);
      eventHandlers.get(event).push(handler);
    },

    onText(regexp, handler) {
      textHandlers.push({ regexp, handler });
    },

    async setMyCommands(commands) {
      calls.setMyCommands.push(commands);
      return true;
    },

    async sendMessage(chatId, text, options) {
      calls.sendMessage.push({ chatId, text, options });
      return { message_id: calls.sendMessage.length };
    },

    async deleteMessage(chatId, messageId) {
      calls.deleteMessage.push({ chatId, messageId });
      return true;
    },

    async restrictChatMember(chatId, userId, options) {
      calls.restrictChatMember.push({ chatId, userId, options });
      return true;
    },

    async getChatAdministrators(chatId) {
      calls.getChatAdministrators.push(chatId);
      if (bot.getChatAdministratorsImpl) {
        return bot.getChatAdministratorsImpl(chatId);
      }
      const ids = adminsByChat[chatId] || [];
      return ids.map((id) => ({ user: { id } }));
    },

    async emit(event, payload) {
      const handlers = eventHandlers.get(event) || [];
      for (const handler of handlers) {
        await handler(payload);
      }
    },

    async dispatchText(msg) {
      for (const { regexp, handler } of textHandlers) {
        regexp.lastIndex = 0;
        const match = regexp.exec(msg.text || "");
        if (match) {
          await handler(msg, match);
        }
      }
    },
  };

  return bot;
}

test("helpers puros detectam links, encaminhamentos, reação de denúncia e threshold", () => {
  assert.equal(reactionListHasReport([{ type: "emoji", emoji: REPORT_REACTION }]), true);
  assert.equal(reactionListHasReport([{ type: "emoji", emoji: "👍" }]), false);
  assert.equal(reactionListHasReport(), false);

  assert.equal(messageHasLink({ entities: [{ type: "url" }] }), true);
  assert.equal(messageHasLink({ caption_entities: [{ type: "text_link" }] }), true);
  assert.equal(messageHasLink({ entities: [{ type: "mention" }] }), false);

  assert.equal(messageIsForwarded({ forward_origin: { type: "user" } }), true);
  assert.equal(messageIsForwarded({ forward_from: { id: 1 } }), true);
  assert.equal(messageIsForwarded({ forward_from_chat: { id: -1001 } }), true);
  assert.equal(messageIsForwarded({ forward_sender_name: "Alguém" }), true);
  assert.equal(messageIsForwarded({ forward_date: 1700000000 }), true);
  assert.equal(messageIsForwarded({ text: "normal" }), false);

  assert.equal(parseReportThreshold("3"), 3);
  assert.equal(parseReportThreshold("0"), 5);
  assert.equal(parseReportThreshold("invalido"), 5);
  assert.equal(parseReportThreshold(undefined), 5);
});

test("createBotApp registra comandos e ignora chats privados", async () => {
  const db = createMemoryDb();
  const bot = createMockBot();
  try {
    createBotApp({ bot, database: db });

    assert.equal(bot.calls.setMyCommands.length, 1);
    assert.deepEqual(
      bot.calls.setMyCommands[0].map((c) => c.command),
      ["report", "regras"],
    );

    await bot.emit("message", {
      chat: { id: 123, type: "private" },
      message_id: 1,
      from: { id: 123, username: "privado", is_bot: false },
      text: "https://spam.test",
      entities: [{ type: "url" }],
    });
    await flush();

    assert.equal(bot.calls.deleteMessage.length, 0);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM membros_conhecidos").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("handleGroupMessage modera encaminhamento, palavra proibida, link e respeita prioridade e isenções", async () => {
  const db = createMemoryDb();
  let currentNow = 1700000000000;
  const bot = createMockBot({ adminsByChat: { [-1001]: [999] } });

  try {
    db.prepare("INSERT INTO proibidas (value) VALUES (?)").run("golpe");
    createBotApp({ bot, database: db, now: () => currentNow });

    // Mensagens de entrada e saída são apagadas
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 10,
      from: { id: 50, username: "novato", is_bot: false },
      new_chat_members: [{ id: 50 }],
    });
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 11,
      from: { id: 50, username: "novato", is_bot: false },
      left_chat_member: { id: 50 },
    });
    await flush();
    assert.deepEqual(
      bot.calls.deleteMessage.map((c) => c.messageId),
      [10, 11],
    );

    // Admin (normal e anônimo) é isento de moderação
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 12,
      from: { id: 999, username: "admin", is_bot: false },
      text: "golpe https://site.test",
      entities: [{ type: "url" }],
      forward_date: 1700000000,
    });
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 13,
      from: { id: 1087968824, username: "GroupAnonymousBot", is_bot: true },
      sender_chat: { id: -1001 },
      text: "golpe",
    });
    await flush();
    assert.equal(bot.calls.sendMessage.length, 0);

    // Prioridade 1: encaminhamento (mesmo tendo palavra proibida e link, só aplica encaminhamento sem restringir)
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 20,
      from: { id: 101, username: "user1", is_bot: false },
      text: "golpe https://site.test",
      entities: [{ type: "url" }],
      forward_origin: { type: "channel" },
    });
    await flush();
    assert.equal(bot.calls.sendMessage.at(-1).text, "PROIBIDO ENCAMINHA MENSAGEM");
    assert.equal(bot.calls.restrictChatMember.length, 0);

    // Prioridade 2: palavra proibida (também em edited_message e com estilo Unicode)
    await bot.emit("edited_message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 21,
      from: { id: 102, username: "user2", is_bot: false },
      text: "isso é um 𝐠𝐨𝐥𝐩𝐞!",
      entities: [{ type: "url" }],
    });
    await flush();
    assert.equal(bot.calls.sendMessage.at(-1).text, "MENSAGEM APAGADA!");
    assert.equal(bot.calls.restrictChatMember.length, 1);
    assert.equal(bot.calls.restrictChatMember[0].userId, 102);
    assert.equal(
      bot.calls.restrictChatMember[0].options.until_date,
      Math.floor(currentNow / 1000) + 86400,
    );

    // Prioridade 3: link em caption_entities
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo Teste" },
      message_id: 22,
      from: { id: 103, username: "user3", is_bot: false },
      caption: "confira aqui",
      caption_entities: [{ type: "text_link", url: "https://site.test" }],
    });
    await flush();
    assert.equal(bot.calls.sendMessage.at(-1).text, "PROIBIDO LINKS NO GRUPO!");
    assert.equal(bot.calls.restrictChatMember.length, 2);
    assert.equal(
      bot.calls.restrictChatMember[1].options.until_date,
      Math.floor(currentNow / 1000) + 500000,
    );

    const actions = db
      .prepare("SELECT action FROM logs ORDER BY id ASC")
      .all()
      .map((r) => r.action);
    assert.deepEqual(actions, ["encaminhamento", "palavra_proibida", "link"]);

    const restricoes = db
      .prepare("SELECT user_id, reason FROM restricoes ORDER BY id ASC")
      .all();
    assert.equal(restricoes.length, 2);
    assert.equal(restricoes[0].user_id, 102);
    assert.match(restricoes[0].reason, /golpe/);
    assert.equal(restricoes[1].user_id, 103);
    assert.equal(restricoes[1].reason, "Envio de link proibido");
  } finally {
    db.close();
  }
});

test("caches de admins e palavras respeitam TTL, invalidação e fallback em erro", async () => {
  const db = createMemoryDb();
  let currentNow = 10000;
  const bot = createMockBot({ adminsByChat: { [-1001]: [1, 2] } });

  try {
    db.prepare("INSERT INTO proibidas (value) VALUES (?)").run("alpha");
    const app = createBotApp({
      bot,
      database: db,
      now: () => currentNow,
      adminsTtl: 1000,
      wordsTtl: 1000,
    });

    assert.deepEqual(app.getProibidas(), ["alpha"]);
    db.prepare("INSERT INTO proibidas (value) VALUES (?)").run("beta");
    // Ainda dentro do TTL
    assert.deepEqual(app.getProibidas(), ["alpha"]);
    app.invalidateWordsCache();
    assert.deepEqual(app.getProibidas(), ["alpha", "beta"]);

    // Cache de admins + fallback para cache expirado quando Telegram falha
    const first = await app.GetGroupAdmins({ chat: { id: -1001 } });
    const second = await app.GetGroupAdmins({ chat: { id: -1001 } });
    assert.deepEqual(first, [1, 2]);
    assert.deepEqual(second, [1, 2]);
    assert.equal(bot.calls.getChatAdministrators.length, 1);

    currentNow += 2000;
    bot.getChatAdministratorsImpl = async () => {
      throw new Error("timeout");
    };
    const fallback = await app.GetGroupAdmins({ chat: { id: -1001 } });
    assert.deepEqual(fallback, [1, 2]);
    assert.equal(bot.calls.getChatAdministrators.length, 2);
  } finally {
    db.close();
  }
});

test("cache de palavras sincroniza imediatamente via PRAGMA data_version quando outro processo altera o banco", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-words-cache-"));
  const dbFile = path.join(tempDir, "database.db");
  const previousDbPath = process.env.DB_PATH;
  let botDb;
  let panelDb;

  try {
    process.env.DB_PATH = dbFile;
    delete require.cache[DB_MODULE_PATH];
    botDb = require("../db");
    delete require.cache[DB_MODULE_PATH];

    panelDb = new DatabaseSync(dbFile);
    panelDb.exec("PRAGMA busy_timeout = 5000");

    const bot = createMockBot();
    const fixedNow = 10000;
    const app = createBotApp({
      bot,
      database: botDb,
      now: () => fixedNow,
      wordsTtl: 60 * 1000,
      enableCleanup: false,
    });

    assert.deepEqual(app.getProibidas(), []);

    // Outro processo (painel) adiciona uma palavra -> cache invalida na hora, sem avançar o relógio
    panelDb.prepare("INSERT INTO proibidas (value) VALUES (?)").run("fraude");
    assert.deepEqual(app.getProibidas(), ["fraude"]);

    // Outro processo remove a palavra -> cache invalida na hora novamente
    panelDb.prepare("DELETE FROM proibidas WHERE value = ?").run("fraude");
    assert.deepEqual(app.getProibidas(), []);
  } finally {
    if (previousDbPath === undefined) {
      delete process.env.DB_PATH;
    } else {
      process.env.DB_PATH = previousDbPath;
    }
    panelDb?.close();
    botDb?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("comandos /banir, /definirregras e /regras validam permissões e persistem no banco", async () => {
  const db = createMemoryDb();
  const bot = createMockBot({ adminsByChat: { [-1001]: [999] } });

  try {
    const app = createBotApp({ bot, database: db });

    // /banir por não-admin é ignorado
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 1,
      from: { id: 100, is_bot: false },
      text: "/banir spam",
    });
    assert.equal(bot.calls.sendMessage.length, 0);

    // /banir sem argumento
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 2,
      from: { id: 999, is_bot: false },
      text: "/banir",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /Use \/banir/);

    // /banir palavra curta demais
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 3,
      from: { id: 999, is_bot: false },
      text: "/banir a",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /curta demais/);

    // /banir com texto estilizado salva normalizado e invalida cache
    assert.deepEqual(app.getProibidas(), []);
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 4,
      from: { id: 999, is_bot: false },
      text: "/banir@MeuBot 𝐆𝐫𝐮𝐩𝐨 VIP",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /"grupo vip"/);
    assert.deepEqual(app.getProibidas(), ["grupo vip"]);

    // /banir duplicada
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 5,
      from: { id: 999, is_bot: false },
      text: "/banir grupo vip",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /já está na lista/);

    // /regras antes de definir
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 6,
      from: { id: 100, is_bot: false },
      text: "/regras",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /ainda não tem regras/);

    // /definirregras via mensagem respondida por admin
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 7,
      from: { id: 999, is_bot: false },
      text: "/definirregras",
      reply_to_message: { text: "1. Respeito\n2. Sem links" },
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /Regras do grupo atualizadas/);

    // /regras depois de definir
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 8,
      from: { id: 100, is_bot: false },
      text: "/regras@MeuBot",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /1\. Respeito/);
  } finally {
    db.close();
  }
});

test("/report e reação 🚨 combinam denúncias únicas e removem + restringem ao atingir o limite", async () => {
  const db = createMemoryDb();
  const bot = createMockBot({ adminsByChat: { [-1001]: [999] } });

  try {
    createBotApp({ bot, database: db, reportThreshold: 2 });

    // Mensagem alvo é registrada no grupo
    const targetMsg = {
      chat: { id: -1001, type: "supergroup", title: "Grupo" },
      message_id: 500,
      from: { id: 42, username: "alvo", is_bot: false },
      text: "conteúdo duvidoso",
      date: 1700000000,
    };
    await bot.emit("message", targetMsg);

    // /report sem reply
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 501,
      from: { id: 10, is_bot: false },
      text: "/report",
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /responda à postagem/);

    // /report na própria postagem
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 502,
      from: { id: 42, is_bot: false },
      text: "/report",
      reply_to_message: targetMsg,
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /própria postagem/);

    // /report em post de admin
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 503,
      from: { id: 10, is_bot: false },
      text: "/report",
      reply_to_message: {
        message_id: 499,
        from: { id: 999, username: "admin" },
      },
    });
    assert.match(bot.calls.sendMessage.at(-1).text, /administradores/);

    // 1ª denúncia via /report (usuário 10)
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 504,
      from: { id: 10, is_bot: false },
      text: "/report",
      reply_to_message: targetMsg,
    });
    await flush();
    assert.equal(bot.calls.sendMessage.at(-1).text, "Denúncia registrada (1/2).");
    assert.equal(bot.calls.deleteMessage.at(-1).messageId, 504);

    // Mesmo usuário (10) reage com 🚨: não deve dobrar a contagem (UNION por reporter_id)
    await bot.emit("message_reaction", {
      chat: { id: -1001, type: "supergroup" },
      message_id: 500,
      user: { id: 10, is_bot: false },
      old_reaction: [],
      new_reaction: [{ type: "emoji", emoji: "🚨" }],
    });
    assert.equal(bot.calls.sendMessage.at(-1).text, "🚨 Denúncia registrada (1/2).");

    // Usuário 10 remove a reação 🚨 -> limpa reaction_reports dele
    await bot.emit("message_reaction", {
      chat: { id: -1001, type: "supergroup" },
      message_id: 500,
      user: { id: 10, is_bot: false },
      old_reaction: [{ type: "emoji", emoji: "🚨" }],
      new_reaction: [],
    });
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM reaction_reports").get().n,
      0,
    );

    // 2ª denúncia única (usuário 11) via reação 🚨 -> atinge limite 2/2!
    await bot.emit("message_reaction", {
      chat: { id: -1001, type: "supergroup" },
      message_id: 500,
      user: { id: 11, is_bot: false },
      old_reaction: [],
      new_reaction: [{ type: "emoji", emoji: "🚨" }],
    });

    assert.equal(bot.calls.deleteMessage.at(-1).messageId, 500);
    assert.equal(bot.calls.restrictChatMember.length, 1);
    assert.equal(bot.calls.restrictChatMember[0].userId, 42);
    assert.match(
      bot.calls.sendMessage.at(-1).text,
      /Postagem removida após 2 denúncias/,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 0);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM reaction_reports").get().n,
      0,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM postagens_conhecidas WHERE message_id = 500").get().n,
      0,
    );

    const log = db.prepare("SELECT * FROM logs WHERE action = 'removida_por_reports'").get();
    assert.equal(log.user_id, 42);
    assert.equal(log.username, "alvo");

    const restricao = db.prepare("SELECT * FROM restricoes WHERE user_id = 42").get();
    assert.match(restricao.reason, /Limite de denúncias atingido/);
  } finally {
    db.close();
  }
});

test("graceful shutdown do bot para polling, limpeza e fecha SQLite em SIGTERM/SIGINT", async () => {
  const db = createMemoryDb();
  let stopPollingCalls = 0;
  let dbCloseCalls = 0;

  const originalClose = db.close.bind(db);
  db.close = () => {
    dbCloseCalls += 1;
    return originalClose();
  };

  const bot = createMockBot();
  bot.stopPolling = async () => {
    stopPollingCalls += 1;
  };

  const app = createBotApp({ bot, database: db, enableCleanup: true });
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

  const detach = setupGracefulShutdown(app, fakeProcess);
  try {
    fakeProcess.emit("SIGTERM", "SIGTERM");
    // Segundo sinal simultâneo deve ser ignorado (idempotente)
    fakeProcess.emit("SIGINT", "SIGINT");

    const code = await exited;
    assert.equal(code, 0);
    assert.deepEqual(exitCodes, [0]);
    assert.equal(stopPollingCalls, 1);
    assert.equal(dbCloseCalls, 1);
  } finally {
    detach();
    if (dbCloseCalls === 0) originalClose();
  }
});
