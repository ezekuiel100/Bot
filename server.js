const path = require("node:path");
const crypto = require("node:crypto");
const Fastify = require("fastify");
const cors = require("@fastify/cors");
const rateLimit = require("@fastify/rate-limit");
const {
  normalizeFancyText,
  compactForWordMatch,
  isUsableBannedCompact,
} = require("./normalizeFancyText");
const {
  validateStealthRestrictPayload,
  executeStealthModeration,
} = require("./stealthModeration");
const {
  SUGGESTED_DOMAINS,
  ensureAllowedDomainsSchema,
  normalizeAllowedDomain,
  checkUrlAgainstWhitelist,
} = require("./domainWhitelist");

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));

  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCorsOrigin(rawCorsOrigin = process.env.CORS_ORIGIN) {
  const trimmed = rawCorsOrigin?.trim();
  if (!trimmed) {
    return "http://tc0ccgks8swswkkccc0kwc8s.168.231.91.32.sslip.io";
  }
  return trimmed.includes(",")
    ? trimmed
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean)
    : trimmed;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getBodyObject(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function buildServer(options = {}) {
  // ====================== AUTENTICAÇÃO ======================
  const adminUsername =
    options.adminUsername ?? process.env.ADMIN_USERNAME ?? "admin";
  const adminPassword =
    options.adminPassword !== undefined
      ? options.adminPassword
      : process.env.ADMIN_PASSWORD;

  if (!adminPassword) {
    throw new Error(
      "ADMIN_PASSWORD não configurada. Defina uma senha forte para iniciar o painel.",
    );
  }

  const db = options.db || require("./db");
  ensureAllowedDomainsSchema(db);
  const fetchImpl = options.fetchImpl || fetch;
  const getTelegramBotToken = () =>
    options.telegramBotToken !== undefined
      ? options.telegramBotToken
      : process.env.TELEGRAM_BOT_TOKEN;

  function resolveKnownUsername(chatId, userId) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId)) {
      return null;
    }

    const member = db
      .prepare(
        "SELECT username, first_name FROM membros_conhecidos WHERE chat_id = ? AND user_id = ?",
      )
      .get(chatId, userId);
    if (member?.username) return member.username;
    if (member?.first_name) return member.first_name;

    const restriction = db
      .prepare(
        "SELECT username FROM restricoes WHERE chat_id = ? AND user_id = ? AND username IS NOT NULL ORDER BY timestamp DESC LIMIT 1",
      )
      .get(chatId, userId);
    if (restriction?.username) return restriction.username;

    return null;
  }

  function logAdminAction({ action, chatId, userId, messageText }) {
    const safeChatId = Number.isSafeInteger(Number(chatId)) ? Number(chatId) : null;
    const safeUserId = Number.isSafeInteger(Number(userId)) ? Number(userId) : null;
    const username = resolveKnownUsername(safeChatId, safeUserId);

    db.prepare(
      "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(Date.now(), action, safeUserId, username, messageText, safeChatId);
  }

  const fastify = Fastify({ logger: options.logger ?? true });

  // ====================== CORS ======================
  const corsOrigin =
    options.corsOrigin !== undefined
      ? options.corsOrigin
      : parseCorsOrigin(process.env.CORS_ORIGIN);

  fastify.register(cors, {
    origin: corsOrigin,
  });

  // ====================== RATE LIMIT ======================
  const rateLimitMax = parsePositiveInt(
    options.rateLimit?.max ?? process.env.RATE_LIMIT_MAX,
    30,
  );
  const rateLimitTimeWindow =
    options.rateLimit?.timeWindow ??
    process.env.RATE_LIMIT_TIME_WINDOW ??
    "1 minute";

  fastify.register(rateLimit, {
    global: false,
    max: rateLimitMax,
    timeWindow: rateLimitTimeWindow,
    allowList: (request) => request.method === "OPTIONS",
    errorResponseBuilder: (_request, context) => ({
      statusCode: context.statusCode,
      success: false,
      error: `Muitas requisições. Tente novamente em ${context.after}.`,
    }),
  });

  // Registrado em fastify.after() para aplicar o rate limit antes do Basic Auth no ciclo onRequest.
  fastify.after(() => {
    fastify.addHook("onRequest", fastify.rateLimit());

    fastify.addHook("onRequest", async (request, reply) => {
      // Preflight CORS não carrega credenciais e não executa ações administrativas.
      if (request.method === "OPTIONS") return;

      const authorization = request.headers.authorization;
      if (!authorization?.startsWith("Basic ")) {
        return reply
          .header("WWW-Authenticate", 'Basic realm="Painel administrativo", charset="UTF-8"')
          .code(401)
          .send({ success: false, error: "Autenticação obrigatória" });
      }

      let credentials;
      try {
        credentials = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      } catch {
        credentials = "";
      }

      const separatorIndex = credentials.indexOf(":");
      const username = separatorIndex >= 0 ? credentials.slice(0, separatorIndex) : "";
      const password = separatorIndex >= 0 ? credentials.slice(separatorIndex + 1) : "";

      if (!safeEqual(username, adminUsername) || !safeEqual(password, adminPassword)) {
        return reply
          .header("WWW-Authenticate", 'Basic realm="Painel administrativo", charset="UTF-8"')
          .code(401)
          .send({ success: false, error: "Credenciais inválidas" });
      }
    });
  });

  // Servir arquivos estáticos apenas da pasta public/ (css, imagens, html)
  fastify.register(require("@fastify/static"), {
    root: path.join(__dirname, "public"), // só o que for público
    prefix: "/", // acessível na raiz
  });

// Servir o frontend HTML
fastify.get("/", async (request, reply) => {
  console.log("📄 Alguém acessou a raiz /");
  try {
    return reply.sendFile("index.html"); // ← Mude aqui se o nome for diferente
  } catch (err) {
    console.error("❌ Erro ao enviar HTML:", err.message);
    return reply.code(404).send(`
      <h1>Arquivo HTML não encontrado</h1>
      <p>Tente acessar: <a href="/gerenciador.html">/gerenciador.html</a></p>
    `);
  }
});

// ====================== ROTAS ======================

// Listar todas
fastify.get("/palavras", async (request, reply) => {
  const stmt = db.prepare(
    "SELECT key, value FROM proibidas ORDER BY value ASC",
  );
  const palavras = stmt.all();
  return { success: true, total: palavras.length, data: palavras };
});

// Adicionar
fastify.post("/palavras", async (request, reply) => {
  const { value } = getBodyObject(request.body);

  if (typeof value !== "string" || !value.trim()) {
    reply.code(400);
    return { success: false, error: "Valor é obrigatório" };
  }

  const palavra = normalizeFancyText(value).trim();
  if (!isUsableBannedCompact(compactForWordMatch(palavra))) {
    reply.code(400);
    return {
      success: false,
      error: "Use pelo menos 2 letras/números, ou um emoji",
    };
  }

  try {
    const insert = db.prepare("INSERT INTO proibidas (value) VALUES (?)");
    insert.run(palavra);
    return { success: true, message: `Palavra "${palavra}" banida!` };
  } catch (err) {
    if (err.message.includes("UNIQUE")) {
      reply.code(409);
      return { success: false, error: "Essa palavra já está proibida" };
    }
    reply.code(500);
    return { success: false, error: err.message };
  }
});

// Deletar
fastify.delete("/palavras/:key", async (request, reply) => {
  const { key } = request.params;

  const del = db.prepare("DELETE FROM proibidas WHERE key = ?");
  const result = del.run(key);

  if (result.changes === 0) {
    reply.code(404);
    return { success: false, error: "Palavra não encontrada" };
  }

  return { success: true, message: "Palavra removida com sucesso" };
});

// Contagem
fastify.get("/palavras/count", async () => {
  const stmt = db.prepare("SELECT COUNT(*) as total FROM proibidas");
  return stmt.get();
});

// ====================== DOMÍNIOS PERMITIDOS (WHITELIST) ======================

// Listar domínios liberados
fastify.get("/dominios", async () => {
  const data = db
    .prepare(
      "SELECT key, domain, created_at FROM dominios_permitidos ORDER BY domain ASC",
    )
    .all();
  return {
    success: true,
    total: data.length,
    data,
    suggestions: SUGGESTED_DOMAINS,
  };
});

// Adicionar domínio à whitelist
fastify.post("/dominios", async (request, reply) => {
  const body = getBodyObject(request.body);
  const rawDomain = body.domain ?? body.value ?? "";
  const domain = normalizeAllowedDomain(rawDomain);

  if (!domain) {
    reply.code(400);
    return {
      success: false,
      error: "Informe um domínio válido (ex.: youtube.com ou instagram.com)",
    };
  }

  try {
    db.prepare(
      "INSERT INTO dominios_permitidos (domain, created_at) VALUES (?, ?)",
    ).run(domain, Date.now());
    return {
      success: true,
      domain,
      message: `Domínio "${domain}" liberado!`,
    };
  } catch (err) {
    if (err.message.includes("UNIQUE")) {
      reply.code(409);
      return { success: false, error: "Esse domínio já está liberado" };
    }
    reply.code(500);
    return { success: false, error: err.message };
  }
});

// Remover domínio da whitelist
fastify.delete("/dominios/:key", async (request, reply) => {
  const key = Number(request.params.key);
  if (!Number.isSafeInteger(key) || key <= 0) {
    reply.code(400);
    return { success: false, error: "Identificador de domínio inválido" };
  }

  const result = db
    .prepare("DELETE FROM dominios_permitidos WHERE key = ?")
    .run(key);

  if (result.changes === 0) {
    reply.code(404);
    return { success: false, error: "Domínio não encontrado" };
  }

  return { success: true, message: "Domínio removido da whitelist" };
});

// Testar se uma URL é permitida ou bloqueada pela whitelist atual
fastify.post("/dominios/testar", async (request, reply) => {
  const { url } = getBodyObject(request.body);
  const trimmed = typeof url === "string" ? url.trim() : "";

  if (!trimmed) {
    reply.code(400);
    return { success: false, error: "Informe uma URL para testar" };
  }

  const allowedDomains = db
    .prepare("SELECT domain FROM dominios_permitidos")
    .all()
    .map((row) => row.domain);

  const result = checkUrlAgainstWhitelist(trimmed, allowedDomains);
  return { success: true, ...result };
});

// ====================== REGRAS ======================

// Lista todos os grupos conhecidos pelo bot com as regras de cada um (se houver).
fastify.get("/regras", async () => {
  const data = db
    .prepare(
      `SELECT g.chat_id,
              (SELECT chat_title FROM membros_conhecidos m
                WHERE m.chat_id = g.chat_id AND m.chat_title IS NOT NULL LIMIT 1) AS chat_title,
              r.texto, r.updated_at
       FROM (SELECT chat_id FROM membros_conhecidos
             UNION SELECT chat_id FROM regras) g
       LEFT JOIN regras r ON r.chat_id = g.chat_id
       ORDER BY chat_title COLLATE NOCASE`,
    )
    .all();
  return { success: true, total: data.length, data };
});

fastify.put("/regras/:chatId", async (request, reply) => {
  const chatId = Number(request.params.chatId);
  const texto = String(request.body?.texto ?? "").trim();

  if (!Number.isSafeInteger(chatId)) {
    reply.code(400);
    return { success: false, error: "Grupo inválido" };
  }
  if (!texto) {
    reply.code(400);
    return { success: false, error: "O texto das regras é obrigatório" };
  }
  // Limite de tamanho de mensagem do Telegram, descontando o cabeçalho do /regras.
  if (texto.length > 4000) {
    reply.code(400);
    return { success: false, error: "As regras podem ter no máximo 4000 caracteres" };
  }

  db.prepare(
    "INSERT OR REPLACE INTO regras (chat_id, texto, updated_at) VALUES (?, ?, ?)",
  ).run(chatId, texto, Date.now());

  return { success: true, message: "Regras salvas" };
});

fastify.delete("/regras/:chatId", async (request, reply) => {
  const chatId = Number(request.params.chatId);

  if (!Number.isSafeInteger(chatId)) {
    reply.code(400);
    return { success: false, error: "Grupo inválido" };
  }

  const result = db.prepare("DELETE FROM regras WHERE chat_id = ?").run(chatId);
  if (result.changes === 0) {
    reply.code(404);
    return { success: false, error: "Esse grupo não tinha regras cadastradas" };
  }

  return { success: true, message: "Regras removidas" };
});

// ====================== MENSAGENS (MODERAÇÃO COMO BOT) ======================

// Listar mensagens recentes registradas pelo bot
fastify.get("/mensagens", async (request, reply) => {
  const { chat_id, q, limit } = request.query || {};
  const parsedLimit = Number.parseInt(limit ?? "100", 10);
  const safeLimit =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 200)
      : 100;

  const conditions = [];
  const params = [];

  if (chat_id !== undefined && chat_id !== "") {
    const parsedChatId = Number(chat_id);
    if (!Number.isSafeInteger(parsedChatId)) {
      reply.code(400);
      return { success: false, error: "chat_id inválido" };
    }
    conditions.push("p.chat_id = ?");
    params.push(parsedChatId);
  }

  if (q && String(q).trim()) {
    const term = `%${String(q).trim()}%`;
    conditions.push(
      "(COALESCE(p.username, '') LIKE ? OR COALESCE(p.message_text, '') LIKE ?)",
    );
    params.push(term, term);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const data = db
    .prepare(
      `SELECT p.chat_id,
              (SELECT chat_title FROM membros_conhecidos m
                WHERE m.chat_id = p.chat_id AND m.chat_title IS NOT NULL LIMIT 1) AS chat_title,
              p.message_id,
              p.user_id,
              p.sender_chat_id,
              p.username,
              p.message_text,
              p.timestamp
       FROM postagens_conhecidas p
       ${whereClause}
       ORDER BY p.timestamp DESC, p.message_id DESC
       LIMIT ?`,
    )
    .all(...params, safeLimit);

  const groups = db
    .prepare(
      `SELECT g.chat_id,
              (SELECT chat_title FROM membros_conhecidos m
                WHERE m.chat_id = g.chat_id AND m.chat_title IS NOT NULL LIMIT 1) AS chat_title
       FROM (SELECT DISTINCT chat_id FROM postagens_conhecidas
             UNION SELECT DISTINCT chat_id FROM membros_conhecidos) g
       ORDER BY chat_title COLLATE NOCASE`,
    )
    .all();

  return { success: true, total: data.length, data, groups };
});

// Apagar mensagem e restringir autor disfarçado como ação automática do bot
fastify.post("/mensagens/restringir", async (request, reply) => {
  const validation = validateStealthRestrictPayload(request.body);
  if (!validation.ok) {
    reply.code(400);
    return { success: false, error: validation.error };
  }

  const token = getTelegramBotToken();
  if (!token) {
    reply.code(500);
    return { success: false, error: "Token do bot não configurado no servidor" };
  }

  try {
    const result = await executeStealthModeration({
      db,
      token,
      input: validation.value,
      fetchImpl,
    });

    if (!result.ok) {
      reply.code(result.statusCode || 400);
      return { success: false, error: result.error };
    }

    return {
      success: true,
      message: result.message,
      deleted: result.deleted,
      restricted: result.restricted,
      alertSent: result.alertSent,
      warnings: result.warnings,
    };
  } catch (err) {
    reply.code(500);
    return { success: false, error: err.message };
  }
});

// ====================== LOGS ======================

// Listar logs
fastify.get("/logs", async () => {
  const data = db.prepare("SELECT * FROM logs ORDER BY timestamp DESC LIMIT 100").all();
  return { success: true, total: data.length, data };
});

// Limpar logs
fastify.delete("/logs", async () => {
  db.prepare("DELETE FROM logs").run();
  return { success: true, message: "Histórico limpo" };
});

// Histórico de restrições aplicadas pelo bot
fastify.get("/restricoes", async () => {
  const data = db
    .prepare(
      "SELECT id, timestamp, user_id, username, reason, chat_id FROM restricoes ORDER BY timestamp DESC LIMIT 100",
    )
    .all();
  return { success: true, total: data.length, data };
});

// Banir permanentemente um usuário via Telegram API
fastify.post("/ban", async (request, reply) => {
  const { chat_id, user_id } = getBodyObject(request.body);
  if (!chat_id || !user_id) {
    reply.code(400);
    return { success: false, error: "chat_id e user_id são obrigatórios" };
  }

  const token = getTelegramBotToken();
  if (!token) {
    reply.code(500);
    return { success: false, error: "Token do bot não configurado no servidor" };
  }

  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/banChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id, user_id }),
    });
    const data = await res.json();
    if (!data.ok) {
      reply.code(400);
      return { success: false, error: data.description };
    }
    logAdminAction({
      action: "ban_painel",
      chatId: chat_id,
      userId: user_id,
      messageText: "Banido pelo painel",
    });
    return { success: true, message: "Usuário banido com sucesso" };
  } catch (err) {
    reply.code(500);
    return { success: false, error: err.message };
  }
});

// Remover restrição de um usuário via Telegram API
fastify.post("/unrestrict", async (request, reply) => {
  const { chat_id, user_id } = getBodyObject(request.body);

  if (!chat_id || !user_id) {
    reply.code(400);
    return { success: false, error: "chat_id e user_id são obrigatórios" };
  }

  const token = getTelegramBotToken();
  if (!token) {
    reply.code(500);
    return { success: false, error: "Token do bot não configurado no servidor" };
  }

  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/restrictChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id,
        user_id,
        permissions: {
          can_send_messages: true,
          can_send_audios: true,
          can_send_documents: true,
          can_send_photos: true,
          can_send_videos: true,
          can_send_video_notes: true,
          can_send_voice_notes: true,
          can_send_polls: true,
          can_send_other_messages: true,
          can_add_web_page_previews: true,
        },
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      reply.code(400);
      return { success: false, error: data.description };
    }
    logAdminAction({
      action: "unrestrict_painel",
      chatId: chat_id,
      userId: user_id,
      messageText: "Restrição removida pelo painel",
    });
    return { success: true, message: "Restrição removida com sucesso" };
  } catch (err) {
    reply.code(500);
    return { success: false, error: err.message };
  }
});

  return fastify;
}

function setupGracefulShutdown(fastify, db, processObj = process) {
  let shuttingDown = false;

  const handleSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Sinal ${signal} recebido. Encerrando painel com segurança...`);
    try {
      await fastify.close();
      if (typeof db?.close === "function") {
        db.close();
      }
      processObj.exit(0);
    } catch (err) {
      console.error("Erro durante encerramento do painel:", err);
      processObj.exit(1);
    }
  };

  processObj.on("SIGINT", handleSignal);
  processObj.on("SIGTERM", handleSignal);

  return () => {
    processObj.off("SIGINT", handleSignal);
    processObj.off("SIGTERM", handleSignal);
  };
}

// ====================== INICIAR ======================
if (require.main === module || Boolean(process.env.pm_id)) {
  const db = require("./db");
  const fastify = buildServer({ db });
  setupGracefulShutdown(fastify, db);

  const configuredPort = Number.parseInt(process.env.PORT || "3333", 10);
  const port =
    Number.isInteger(configuredPort) && configuredPort > 0
      ? configuredPort
      : 3333;

  fastify.listen({ port, host: "0.0.0.0" }, (err, address) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
    console.log(`🚀 Servidor rodando em ${address}`);
    console.log(`🌐 Frontend: ${address}`);
    console.log(`🌐 API: ${address}/palavras`);
  });
}

module.exports = {
  buildServer,
  parseCorsOrigin,
  safeEqual,
  setupGracefulShutdown,
};
