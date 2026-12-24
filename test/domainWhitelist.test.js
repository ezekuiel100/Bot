const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const {
  normalizeAllowedDomain,
  extractUrlDomain,
  isDomainAllowed,
  inspectMessageLinks,
  checkUrlAgainstWhitelist,
} = require("../domainWhitelist");
const { createBotApp } = require("../main");
const { buildServer } = require("../server");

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
    sendMessage: [],
    deleteMessage: [],
    restrictChatMember: [],
  };

  return {
    calls,
    on(event, handler) {
      if (!eventHandlers.has(event)) eventHandlers.set(event, []);
      eventHandlers.get(event).push(handler);
    },
    onText(regexp, handler) {
      textHandlers.push({ regexp, handler });
    },
    async setMyCommands() {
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
      return (adminsByChat[chatId] || []).map((id) => ({ user: { id } }));
    },
    async emit(event, payload) {
      for (const handler of eventHandlers.get(event) || []) {
        await handler(payload);
      }
    },
    async dispatchText(msg) {
      for (const { regexp, handler } of textHandlers) {
        regexp.lastIndex = 0;
        const match = regexp.exec(msg.text || "");
        if (match) await handler(msg, match);
      }
    },
  };
}

test("normalizeAllowedDomain normaliza domínios/URLs válidos e rejeita entradas inválidas", () => {
  assert.equal(normalizeAllowedDomain("youtube.com"), "youtube.com");
  assert.equal(normalizeAllowedDomain("  YouTube.COM  "), "youtube.com");
  assert.equal(normalizeAllowedDomain("www.instagram.com"), "instagram.com");
  assert.equal(
    normalizeAllowedDomain("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "youtube.com",
  );
  assert.equal(normalizeAllowedDomain("*.instagram.com"), "instagram.com");
  assert.equal(normalizeAllowedDomain("youtu.be."), "youtu.be");
  assert.equal(normalizeAllowedDomain("m.youtube.com"), "m.youtube.com");

  assert.equal(normalizeAllowedDomain(""), null);
  assert.equal(normalizeAllowedDomain("   "), null);
  assert.equal(normalizeAllowedDomain("com"), null);
  assert.equal(normalizeAllowedDomain("localhost"), null);
  assert.equal(normalizeAllowedDomain("127.0.0.1"), null);
  assert.equal(normalizeAllowedDomain("youtube.com evil.com"), null);
  assert.equal(normalizeAllowedDomain("https://youtube.com@evil.com"), null);
  assert.equal(normalizeAllowedDomain("javascript:alert(1)"), null);
  assert.equal(normalizeAllowedDomain("tg://join?invite=abc"), null);
});

test("isDomainAllowed e extractUrlDomain liberam subdomínios e bloqueiam tentativas de evasão", () => {
  const allowed = ["youtube.com", "youtu.be", "instagram.com"];

  assert.equal(
    checkUrlAgainstWhitelist("https://youtube.com/watch?v=1", allowed).allowed,
    true,
  );
  assert.equal(
    checkUrlAgainstWhitelist("https://www.youtube.com/shorts/abc", allowed).allowed,
    true,
  );
  assert.equal(
    checkUrlAgainstWhitelist("https://m.youtube.com/watch?v=1", allowed).allowed,
    true,
  );
  assert.equal(
    checkUrlAgainstWhitelist("youtu.be/abc123", allowed).allowed,
    true,
  );
  assert.equal(
    checkUrlAgainstWhitelist("https://www.instagram.com/p/XYZ/", allowed).allowed,
    true,
  );

  // Tentativas de bypass devem ser bloqueadas
  assert.equal(
    checkUrlAgainstWhitelist("https://youtube.com.evil.com/watch", allowed).allowed,
    false,
  );
  assert.equal(
    checkUrlAgainstWhitelist("https://evil-youtube.com/", allowed).allowed,
    false,
  );
  assert.equal(
    checkUrlAgainstWhitelist("https://youtube.com@evil.com/", allowed).allowed,
    false,
  );
  assert.equal(
    checkUrlAgainstWhitelist("https://evil.com/?ref=youtube.com", allowed).allowed,
    false,
  );
  assert.equal(
    checkUrlAgainstWhitelist("tg://join?invite=abc", allowed).allowed,
    false,
  );
  assert.equal(extractUrlDomain("https://youtube.com@evil.com"), null);
  assert.equal(isDomainAllowed("youtube.com.evil.com", allowed), false);
});

test("inspectMessageLinks avalia múltiplos links, text_link disfarçado, captions e falha fechada", () => {
  const allowed = ["youtube.com", "instagram.com"];

  // Somente link liberado no texto
  const ytText = "Veja esse vídeo: https://m.youtube.com/watch?v=123";
  const ytOnly = inspectMessageLinks(
    {
      text: ytText,
      entities: [
        {
          type: "url",
          offset: ytText.indexOf("https://"),
          length: "https://m.youtube.com/watch?v=123".length,
        },
      ],
    },
    allowed,
  );
  assert.equal(ytOnly.hasLinks, true);
  assert.equal(ytOnly.hasDisallowedLink, false);
  assert.equal(ytOnly.allowedLinks.length, 1);

  // Mistura de link permitido + link proibido -> bloqueia
  const mixedText = "https://youtube.com/watch?v=1 e https://golpe.xyz";
  const mixed = inspectMessageLinks(
    {
      text: mixedText,
      entities: [
        { type: "url", offset: 0, length: "https://youtube.com/watch?v=1".length },
        {
          type: "url",
          offset: mixedText.indexOf("https://golpe.xyz"),
          length: "https://golpe.xyz".length,
        },
      ],
    },
    allowed,
  );
  assert.equal(mixed.hasDisallowedLink, true);
  assert.equal(mixed.allowedLinks.length, 1);
  assert.equal(mixed.disallowedLinks.length, 1);
  assert.equal(mixed.disallowedLinks[0].domain, "golpe.xyz");

  // text_link com texto visível enganoso (parece youtube.com, mas aponta para evil.com)
  const deceptive = inspectMessageLinks(
    {
      text: "https://youtube.com",
      entities: [{ type: "text_link", offset: 0, length: 19, url: "https://evil.com/phish" }],
    },
    allowed,
  );
  assert.equal(deceptive.hasDisallowedLink, true);
  assert.equal(deceptive.disallowedLinks[0].domain, "evil.com");

  // link_preview_options com domínio não permitido
  const previewBlocked = inspectMessageLinks(
    {
      text: "olha isso",
      link_preview_options: { url: "https://t.me/canalspam" },
    },
    allowed,
  );
  assert.equal(previewBlocked.hasDisallowedLink, true);

  // Entidade de URL sem offset/length válidos -> falha fechada (bloqueia)
  const malformedEntity = inspectMessageLinks(
    { text: "https://youtube.com", entities: [{ type: "url" }] },
    allowed,
  );
  assert.equal(malformedEntity.hasDisallowedLink, true);
});

test("bot libera links de domínios na whitelist, bloqueia o resto e suporta /liberarlink e /bloquearlink", async () => {
  const db = createMemoryDb();
  const bot = createMockBot({ adminsByChat: { [-1001]: [999] } });

  try {
    const app = createBotApp({ bot, database: db, enableCleanup: false });

    // Sem whitelist: link do YouTube é bloqueado
    const ytMsg = {
      chat: { id: -1001, type: "supergroup", title: "Grupo" },
      message_id: 1,
      from: { id: 101, username: "membro", is_bot: false },
      text: "https://www.youtube.com/watch?v=abc",
      entities: [{ type: "url", offset: 0, length: 35 }],
    };
    await bot.emit("message", ytMsg);
    await flush();
    assert.equal(bot.calls.deleteMessage.length, 1);
    assert.equal(bot.calls.restrictChatMember.length, 1);

    // Não-admin tentando /liberarlink é ignorado
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 2,
      from: { id: 101, is_bot: false },
      text: "/liberarlink youtube.com",
    });
    assert.deepEqual(app.getAllowedDomains(), []);

    // Admin libera YouTube (passando URL completa) e Instagram
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 3,
      from: { id: 999, is_bot: false },
      text: "/liberarlink https://www.youtube.com/watch?v=123",
    });
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 4,
      from: { id: 999, is_bot: false },
      text: "/liberarlink instagram.com",
    });
    assert.deepEqual(app.getAllowedDomains(), ["instagram.com", "youtube.com"]);

    // Agora YouTube e Instagram passam livremente (sem apagar, sem restringir)
    await bot.emit("message", {
      ...ytMsg,
      message_id: 5,
    });
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo" },
      message_id: 6,
      from: { id: 101, username: "membro", is_bot: false },
      caption: "Meu post",
      caption_entities: [
        { type: "text_link", offset: 0, length: 8, url: "https://instagram.com/p/123" },
      ],
    });
    await flush();
    assert.equal(bot.calls.deleteMessage.length, 1);
    assert.equal(bot.calls.restrictChatMember.length, 1);

    // Link de outro domínio continua bloqueado
    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo" },
      message_id: 7,
      from: { id: 101, username: "membro", is_bot: false },
      text: "https://outrosite.com/promo",
      entities: [{ type: "url", offset: 0, length: 27 }],
    });
    await flush();
    assert.equal(bot.calls.deleteMessage.length, 2);
    assert.equal(bot.calls.restrictChatMember.length, 2);

    // Admin remove instagram.com da whitelist -> volta a bloquear
    await bot.dispatchText({
      chat: { id: -1001, type: "supergroup" },
      message_id: 8,
      from: { id: 999, is_bot: false },
      text: "/bloquearlink instagram.com",
    });
    assert.deepEqual(app.getAllowedDomains(), ["youtube.com"]);

    await bot.emit("message", {
      chat: { id: -1001, type: "supergroup", title: "Grupo" },
      message_id: 9,
      from: { id: 101, username: "membro", is_bot: false },
      text: "https://instagram.com/p/999",
      entities: [{ type: "url", offset: 0, length: 27 }],
    });
    await flush();
    assert.equal(bot.calls.deleteMessage.length, 3);
  } finally {
    db.close();
  }
});

test("whitelist sincroniza imediatamente entre processos via PRAGMA data_version", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-domains-sync-"));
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
    const app = createBotApp({ bot, database: botDb, enableCleanup: false });

    assert.deepEqual(app.getAllowedDomains(), []);

    panelDb
      .prepare("INSERT INTO dominios_permitidos (domain, created_at) VALUES (?, ?)")
      .run("youtube.com", Date.now());
    assert.deepEqual(app.getAllowedDomains(), ["youtube.com"]);

    panelDb
      .prepare("DELETE FROM dominios_permitidos WHERE domain = ?")
      .run("youtube.com");
    assert.deepEqual(app.getAllowedDomains(), []);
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

test("rotas /dominios e /dominios/testar no servidor gerenciam e testam a whitelist", async () => {
  const db = createMemoryDb();
  const app = buildServer({
    db,
    adminUsername: "admin",
    adminPassword: "secret",
    corsOrigin: "http://localhost:3333",
    logger: false,
  });
  const authHeaders = {
    authorization: `Basic ${Buffer.from("admin:secret").toString("base64")}`,
  };

  try {
    const emptyBody = await app.inject({
      method: "POST",
      url: "/dominios",
      headers: authHeaders,
    });
    assert.equal(emptyBody.statusCode, 400);

    const invalid = await app.inject({
      method: "POST",
      url: "/dominios",
      headers: authHeaders,
      payload: { domain: "nao-e-dominio" },
    });
    assert.equal(invalid.statusCode, 400);

    const addYt = await app.inject({
      method: "POST",
      url: "/dominios",
      headers: authHeaders,
      payload: { domain: "https://www.youtube.com/watch?v=123" },
    });
    assert.equal(addYt.statusCode, 200);
    assert.equal(addYt.json().domain, "youtube.com");

    const dup = await app.inject({
      method: "POST",
      url: "/dominios",
      headers: authHeaders,
      payload: { domain: "YOUTUBE.COM" },
    });
    assert.equal(dup.statusCode, 409);

    const list = await app.inject({
      method: "GET",
      url: "/dominios",
      headers: authHeaders,
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().total, 1);
    assert.equal(list.json().data[0].domain, "youtube.com");
    assert.ok(list.json().suggestions.includes("instagram.com"));

    const testAllowed = await app.inject({
      method: "POST",
      url: "/dominios/testar",
      headers: authHeaders,
      payload: { url: "https://m.youtube.com/watch?v=abc" },
    });
    assert.equal(testAllowed.statusCode, 200);
    assert.equal(testAllowed.json().allowed, true);
    assert.equal(testAllowed.json().domain, "m.youtube.com");

    const testBlocked = await app.inject({
      method: "POST",
      url: "/dominios/testar",
      headers: authHeaders,
      payload: { url: "https://youtube.com.evil.com" },
    });
    assert.equal(testBlocked.statusCode, 200);
    assert.equal(testBlocked.json().allowed, false);
    assert.equal(testBlocked.json().domain, "youtube.com.evil.com");

    const key = list.json().data[0].key;
    const delInvalid = await app.inject({
      method: "DELETE",
      url: "/dominios/abc",
      headers: authHeaders,
    });
    assert.equal(delInvalid.statusCode, 400);

    const delOk = await app.inject({
      method: "DELETE",
      url: `/dominios/${key}`,
      headers: authHeaders,
    });
    assert.equal(delOk.statusCode, 200);

    const delMissing = await app.inject({
      method: "DELETE",
      url: `/dominios/${key}`,
      headers: authHeaders,
    });
    assert.equal(delMissing.statusCode, 404);
  } finally {
    await app.close();
    db.close();
  }
});
