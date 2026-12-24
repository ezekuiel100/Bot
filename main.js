const TelegramBot = require("node-telegram-bot-api");
const {
  normalizeFancyText,
  compactForWordMatch,
  matchesBannedWord,
  isUsableBannedCompact,
} = require("./normalizeFancyText");
const { startCleanupScheduler } = require("./dbMaintenance");
const {
  ensureAllowedDomainsSchema,
  normalizeAllowedDomain,
  inspectMessageLinks,
  createAllowedDomainsReader,
} = require("./domainWhitelist");

const REPORT_REACTION = "🚨";

function reactionListHasReport(reactions = []) {
  return reactions.some(
    (reaction) => reaction.type === "emoji" && reaction.emoji === REPORT_REACTION,
  );
}

function messageHasLink(msg) {
  const linkTypes = new Set(["url", "text_link"]);
  const entities = [
    ...(msg.entities || []),
    ...(msg.caption_entities || []),
  ];
  return entities.some((entity) => linkTypes.has(entity.type));
}

function messageIsForwarded(msg) {
  return Boolean(
    msg.forward_origin ||
      msg.forward_from ||
      msg.forward_from_chat ||
      msg.forward_sender_name ||
      msg.forward_date,
  );
}

function parseReportThreshold(raw = process.env.REPORT_THRESHOLD) {
  const configured = Number.parseInt(raw || "5", 10);
  return Number.isInteger(configured) && configured > 0 ? configured : 5;
}

function createBotApp(options = {}) {
  const database = options.database || require("./db");
  const bot =
    options.bot ||
    new TelegramBot(options.token ?? process.env.TELEGRAM_BOT_TOKEN, {
      polling: {
        params: {
          allowed_updates: ["message", "edited_message", "message_reaction"],
        },
      },
    });
  const now = options.now || (() => Date.now());
  const cleanupScheduler =
    options.enableCleanup === false
      ? null
      : startCleanupScheduler(database, {
          now,
          intervalMs: options.cleanupIntervalMs,
          postagensRetentionMs: options.postagensRetentionMs,
          reportsRetentionMs: options.reportsRetentionMs,
          logsRetentionMs: options.logsRetentionMs,
          runOnStart: options.runCleanupOnStart ?? true,
        });

  bot.on("polling_error", (err) => console.error("Polling error:", err.message));

  bot
    .setMyCommands([
      {
        command: "report",
        description: "Denunciar a mensagem respondida",
      },
      {
        command: "regras",
        description: "Mostrar as regras do grupo",
      },
    ])
    .catch((err) => console.error("Erro ao cadastrar comando:", err.message));

  let linkAlert = "PROIBIDO LINKS NO GRUPO!";
  let forwardMessageAlert = "PROIBIDO ENCAMINHA MENSAGEM";

  const adminsCache = new Map();
  const ADMINS_TTL = options.adminsTtl ?? 5 * 60 * 1000;
  const REPORT_THRESHOLD =
    options.reportThreshold !== undefined
      ? parseReportThreshold(String(options.reportThreshold))
      : parseReportThreshold(process.env.REPORT_THRESHOLD);

  let wordsCache = null;
  let wordsCacheExpiresAt = 0;
  let wordsCacheDataVersion = null;
  const WORDS_TTL = options.wordsTtl ?? 60 * 1000;
  const getDataVersionStmt = database.prepare("PRAGMA data_version");
  const selectProibidasStmt = database.prepare("SELECT value FROM proibidas");

  function getDatabaseDataVersion() {
    return getDataVersionStmt.get()?.data_version ?? null;
  }

  function getProibidas() {
    const dataVersion = getDatabaseDataVersion();
    if (
      wordsCache &&
      now() < wordsCacheExpiresAt &&
      dataVersion === wordsCacheDataVersion
    ) {
      return wordsCache;
    }
    wordsCache = selectProibidasStmt.all().map((r) => r.value);
    wordsCacheDataVersion = dataVersion;
    wordsCacheExpiresAt = now() + WORDS_TTL;
    return wordsCache;
  }

  function invalidateWordsCache() {
    wordsCacheExpiresAt = 0;
    wordsCacheDataVersion = null;
  }

  ensureAllowedDomainsSchema(database);
  const allowedDomainsReader = createAllowedDomainsReader(database);
  const getAllowedDomains = () => allowedDomainsReader.getAllowedDomains();
  const invalidateAllowedDomainsCache = () => allowedDomainsReader.invalidate();

function trackReportableMessage(msg) {
  const isOtherBot = msg.from?.is_bot && msg.from.id !== 1087968824;
  if (
    (msg.chat.type !== "group" && msg.chat.type !== "supergroup") ||
    msg.new_chat_members ||
    msg.left_chat_member ||
    isOtherBot
  ) {
    return;
  }

  try {
    const username =
      msg.from?.username || msg.from?.first_name || "desconhecido";
    const text = (msg.text || msg.caption || "[mídia]").slice(0, 200);
    const timestamp = msg.date ? msg.date * 1000 : Date.now();
    database
      .prepare(
        `INSERT OR REPLACE INTO postagens_conhecidas
          (chat_id, message_id, user_id, sender_chat_id, username, message_text, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.chat.id,
        msg.message_id,
        msg.from?.id ?? null,
        msg.sender_chat?.id ?? null,
        username,
        text,
        timestamp,
      );
  } catch (err) {
    console.error("Erro ao registrar postagem:", err.message);
  }
}

function countMessageReports(chatId, messageId) {
  return database
    .prepare(
      `SELECT COUNT(*) AS total
       FROM (
         SELECT reporter_id FROM reports WHERE chat_id = ? AND message_id = ?
         UNION
         SELECT reporter_id FROM reaction_reports WHERE chat_id = ? AND message_id = ?
       )`,
    )
    .get(chatId, messageId, chatId, messageId).total;
}

function clearMessageReports(chatId, messageId) {
  database
    .prepare("DELETE FROM reports WHERE chat_id = ? AND message_id = ?")
    .run(chatId, messageId);
  database
    .prepare("DELETE FROM reaction_reports WHERE chat_id = ? AND message_id = ?")
    .run(chatId, messageId);
  database
    .prepare("DELETE FROM postagens_conhecidas WHERE chat_id = ? AND message_id = ?")
    .run(chatId, messageId);
}

async function restrictReportedUser(chatId, userId, username) {
  if (!userId) return false;

  const untilDate = Math.floor(Date.now() / 1000) + 60 * 60;
  await bot.restrictChatMember(chatId, userId, {
    can_send_messages: false,
    until_date: untilDate,
  });

  database
    .prepare(
      "INSERT INTO restricoes (timestamp, user_id, username, reason, chat_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      Date.now(),
      userId,
      username || "desconhecido",
      "Limite de denúncias atingido (1 hora)",
      chatId,
    );
  return true;
}

function insertReactionRemovalLog(post, chatId) {
  try {
    database
      .prepare(
        "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        Date.now(),
        "removida_por_reports",
        post.user_id,
        post.username,
        post.message_text,
        chatId,
      );
  } catch (err) {
    console.error("Erro ao inserir log de denúncia:", err.message);
  }
}

function trackKnownMember(msg) {
  if (
    (msg.chat.type !== "group" && msg.chat.type !== "supergroup") ||
    !msg.from ||
    msg.from.is_bot
  ) {
    return;
  }

  try {
    database
      .prepare(
        `INSERT INTO membros_conhecidos
          (chat_id, chat_title, user_id, username, first_name, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, user_id) DO UPDATE SET
          chat_title = excluded.chat_title,
          username = excluded.username,
          first_name = excluded.first_name,
          last_seen_at = excluded.last_seen_at`,
      )
      .run(
        msg.chat.id,
        msg.chat.title || "Grupo sem nome",
        msg.from.id,
        msg.from.username || null,
        msg.from.first_name || null,
        Date.now(),
      );
  } catch (err) {
    console.error("Erro ao registrar membro conhecido:", err.message);
  }
}

function insertLog(action, msg) {
  try {
    const username =
      msg.from?.username || msg.from?.first_name || "desconhecido";
    const text = (msg.text || msg.caption || "[mídia]").slice(0, 200);
    database
      .prepare(
        "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        Date.now(),
        action,
        msg.from?.id ?? null,
        username,
        text,
        msg.chat.id,
      );
  } catch (err) {
    console.error("Erro ao inserir log:", err.message);
  }
}

bot.onText(/^\/banir(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  const chatId = msg.chat.id;

  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") return;
  if (!(await isGroupAdmin(msg))) return;

  const replyOptions = { reply_to_message_id: msg.message_id };
  const palavra = normalizeFancyText(match[1] || "").trim();

  if (!palavra) {
    await bot
      .sendMessage(
        chatId,
        "Use /banir seguido da palavra ou frase que deseja proibir.",
        replyOptions,
      )
      .catch((err) => console.error("Erro ao responder /banir:", err.message));
    return;
  }

  if (!isUsableBannedCompact(compactForWordMatch(palavra))) {
    await bot
      .sendMessage(
        chatId,
        "Palavra curta demais ou inválida para banir (use ao menos 2 caracteres ou um emoji).",
        replyOptions,
      )
      .catch((err) => console.error("Erro ao responder /banir:", err.message));
    return;
  }

  try {
    const result = database
      .prepare("INSERT OR IGNORE INTO proibidas (value) VALUES (?)")
      .run(palavra);

    if (result.changes === 0) {
      await bot
        .sendMessage(
          chatId,
          `A palavra "${palavra}" já está na lista de proibidas.`,
          replyOptions,
        )
        .catch((err) =>
          console.error("Erro ao responder /banir:", err.message),
        );
      return;
    }

    invalidateWordsCache();
    console.log("Nova palavra proibida adicionada");
    await bot
      .sendMessage(
        chatId,
        `✅ Palavra proibida adicionada: "${palavra}"`,
        replyOptions,
      )
      .catch((err) => console.error("Erro ao responder /banir:", err.message));
  } catch (err) {
    console.error("Erro ao adicionar palavra proibida:", err.message);
    await bot
      .sendMessage(
        chatId,
        "Não foi possível adicionar a palavra proibida agora.",
        replyOptions,
      )
      .catch((sendErr) =>
        console.error("Erro ao responder /banir:", sendErr.message),
      );
  }
});

async function isGroupAdmin(msg) {
  if (msg.sender_chat && msg.sender_chat.id === msg.chat.id) return true;
  if (!msg.from?.id) return false;
  const admins = await GetGroupAdmins(msg);
  return admins.includes(msg.from.id);
}

async function isExemptFromModeration(msg) {
  if (!msg.from || msg.from.is_bot) return true;
  return isGroupAdmin(msg);
}

bot.onText(/^\/liberarlink(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  const chatId = msg.chat.id;

  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") return;
  if (!(await isGroupAdmin(msg))) return;

  const replyOptions = { reply_to_message_id: msg.message_id };
  const domain = normalizeAllowedDomain(match[1] || "");

  if (!domain) {
    await bot
      .sendMessage(
        chatId,
        "Use /liberarlink seguido de um domínio válido (ex.: /liberarlink youtube.com).",
        replyOptions,
      )
      .catch((err) => console.error("Erro ao responder /liberarlink:", err.message));
    return;
  }

  try {
    const result = database
      .prepare(
        "INSERT OR IGNORE INTO dominios_permitidos (domain, created_at) VALUES (?, ?)",
      )
      .run(domain, now());

    if (result.changes === 0) {
      await bot
        .sendMessage(
          chatId,
          `O domínio "${domain}" já está na whitelist de links.`,
          replyOptions,
        )
        .catch((err) =>
          console.error("Erro ao responder /liberarlink:", err.message),
        );
      return;
    }

    invalidateAllowedDomainsCache();
    await bot
      .sendMessage(
        chatId,
        `✅ Domínio "${domain}" liberado para envio de links no grupo.`,
        replyOptions,
      )
      .catch((err) => console.error("Erro ao responder /liberarlink:", err.message));
  } catch (err) {
    console.error("Erro ao liberar domínio:", err.message);
    await bot
      .sendMessage(
        chatId,
        "Não foi possível liberar o domínio agora.",
        replyOptions,
      )
      .catch((sendErr) =>
        console.error("Erro ao responder /liberarlink:", sendErr.message),
      );
  }
});

bot.onText(/^\/bloquearlink(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  const chatId = msg.chat.id;

  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") return;
  if (!(await isGroupAdmin(msg))) return;

  const replyOptions = { reply_to_message_id: msg.message_id };
  const domain = normalizeAllowedDomain(match[1] || "");

  if (!domain) {
    await bot
      .sendMessage(
        chatId,
        "Use /bloquearlink seguido do domínio que deseja remover (ex.: /bloquearlink youtube.com).",
        replyOptions,
      )
      .catch((err) => console.error("Erro ao responder /bloquearlink:", err.message));
    return;
  }

  try {
    const result = database
      .prepare("DELETE FROM dominios_permitidos WHERE domain = ?")
      .run(domain);
    invalidateAllowedDomainsCache();

    const response =
      result.changes > 0
        ? `🚫 Domínio "${domain}" removido da whitelist de links.`
        : `O domínio "${domain}" não estava na whitelist.`;
    await bot
      .sendMessage(chatId, response, replyOptions)
      .catch((err) => console.error("Erro ao responder /bloquearlink:", err.message));
  } catch (err) {
    console.error("Erro ao remover domínio:", err.message);
    await bot
      .sendMessage(
        chatId,
        "Não foi possível remover o domínio agora.",
        replyOptions,
      )
      .catch((sendErr) =>
        console.error("Erro ao responder /bloquearlink:", sendErr.message),
      );
  }
});

bot.onText(/^\/regras(?:@\w+)?(?:\s|$)/i, async (msg) => {
  const chatId = msg.chat.id;
  const regras = database
    .prepare("SELECT texto FROM regras WHERE chat_id = ?")
    .get(chatId);

  await bot
    .sendMessage(
      chatId,
      regras
        ? `📜 Regras do grupo:\n\n${regras.texto}`
        : "Este grupo ainda não tem regras cadastradas.",
      { reply_to_message_id: msg.message_id },
    )
    .catch((err) => console.error("Erro ao enviar regras:", err.message));
});

bot.onText(/^\/definirregras(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  const chatId = msg.chat.id;

  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") return;
  if (!(await isGroupAdmin(msg))) return;

  // Aceita o texto após o comando ou o texto da mensagem respondida.
  const texto = (match[1] || msg.reply_to_message?.text || "").trim();
  if (!texto) {
    await bot
      .sendMessage(
        chatId,
        "Use /definirregras seguido do texto das regras, ou responda a uma mensagem com as regras.",
      )
      .catch((err) => console.error("Erro ao responder regras:", err.message));
    return;
  }

  database
    .prepare(
      "INSERT OR REPLACE INTO regras (chat_id, texto, updated_at) VALUES (?, ?, ?)",
    )
    .run(chatId, texto, Date.now());

  await bot
    .sendMessage(chatId, "✅ Regras do grupo atualizadas. Use /regras para ver.")
    .catch((err) => console.error("Erro ao confirmar regras:", err.message));
});

bot.on("message_reaction", async (update) => {
  const chatId = update.chat.id;
  const reporter = update.user;
  const hadReport = reactionListHasReport(update.old_reaction);
  const hasReport = reactionListHasReport(update.new_reaction);

  if (!reporter || reporter.is_bot || hadReport === hasReport) return;

  if (!hasReport) {
    database
      .prepare(
        "DELETE FROM reaction_reports WHERE chat_id = ? AND message_id = ? AND reporter_id = ?",
      )
      .run(chatId, update.message_id, reporter.id);
    return;
  }

  const post = database
    .prepare(
      "SELECT * FROM postagens_conhecidas WHERE chat_id = ? AND message_id = ?",
    )
    .get(chatId, update.message_id);
  if (!post || post.user_id === reporter.id) return;

  const admins = await GetGroupAdmins({ chat: update.chat });
  const isAdminPost =
    post.sender_chat_id === chatId ||
    (post.user_id !== null && admins.includes(post.user_id));
  if (isAdminPost) return;

  try {
    const result = database
      .prepare(
        "INSERT OR IGNORE INTO reaction_reports (chat_id, message_id, reporter_id, target_user_id, timestamp) VALUES (?, ?, ?, ?, ?)",
      )
      .run(chatId, update.message_id, reporter.id, post.user_id, Date.now());
    if (result.changes === 0) return;

    const total = countMessageReports(chatId, update.message_id);
    if (total >= REPORT_THRESHOLD) {
      await bot.deleteMessage(chatId, update.message_id);
      const restricted = await restrictReportedUser(
        chatId,
        post.user_id,
        post.username,
      );
      clearMessageReports(chatId, update.message_id);
      insertReactionRemovalLog(post, chatId);
      await bot.sendMessage(
        chatId,
        restricted
          ? `Postagem removida após ${total} denúncias 🚨. O autor foi restringido por 1 hora.`
          : `Postagem removida após ${total} denúncias 🚨.`,
      );
      return;
    }

    await bot.sendMessage(
      chatId,
      `🚨 Denúncia registrada (${total}/${REPORT_THRESHOLD}).`,
      { reply_to_message_id: update.message_id },
    );
  } catch (err) {
    console.error("Erro ao processar reação de denúncia:", err.message);
  }
});

bot.onText(/\/report(?:@\w+)?(?:\s|$)/i, async (msg) => {
  const chatId = msg.chat.id;

  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") {
    await bot
      .sendMessage(chatId, "O comando /report só pode ser usado em grupos.")
      .catch((err) => console.error("Erro ao responder report:", err.message));
    return;
  }

  const target = msg.reply_to_message;
  if (!target) {
    await bot
      .sendMessage(
        chatId,
        "Para denunciar, responda à postagem com o comando /report.",
      )
      .catch((err) => console.error("Erro ao responder report:", err.message));
    return;
  }

  const reporterId = msg.from.id;
  const targetUserId = target.from?.id ?? null;

  if (targetUserId === reporterId) {
    await bot
      .sendMessage(chatId, "Você não pode denunciar a própria postagem.")
      .catch((err) => console.error("Erro ao responder report:", err.message));
    return;
  }

  const admins = await GetGroupAdmins(msg);
  const isAnonymousAdmin = target.sender_chat?.id === chatId;
  const isAdminPost =
    isAnonymousAdmin || (targetUserId !== null && admins.includes(targetUserId));

  if (isAdminPost) {
    await bot
      .sendMessage(chatId, "Postagens de administradores não podem ser removidas por denúncias.")
      .catch((err) => console.error("Erro ao responder report:", err.message));
    return;
  }

  try {
    const result = database
      .prepare(
        "INSERT OR IGNORE INTO reports (chat_id, message_id, reporter_id, target_user_id, timestamp) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        chatId,
        target.message_id,
        reporterId,
        targetUserId,
        Date.now(),
      );

    if (result.changes === 0) {
      await bot.sendMessage(chatId, "Você já denunciou esta postagem.");
      return;
    }

    const report = {
      total: countMessageReports(chatId, target.message_id),
    };

    if (report.total >= REPORT_THRESHOLD) {
      await bot.deleteMessage(chatId, target.message_id);
      const restricted = await restrictReportedUser(
        chatId,
        targetUserId,
        target.from?.username || target.from?.first_name,
      );
      clearMessageReports(chatId, target.message_id);
      insertLog("removida_por_reports", target);
      await bot.sendMessage(
        chatId,
        restricted
          ? `Postagem removida após ${report.total} denúncias. O autor foi restringido por 1 hora.`
          : `Postagem removida após ${report.total} denúncias.`,
      );
      return;
    }

    await bot.sendMessage(
      chatId,
      `Denúncia registrada (${report.total}/${REPORT_THRESHOLD}).`,
    );
  } catch (err) {
    console.error("Erro ao processar report:", err.message);
    await bot
      .sendMessage(chatId, "Não foi possível processar a denúncia agora.")
      .catch((sendErr) =>
        console.error("Erro ao responder report:", sendErr.message),
      );
  } finally {
    bot
      .deleteMessage(chatId, msg.message_id)
      .then(() => {
        database
          .prepare(
            "DELETE FROM postagens_conhecidas WHERE chat_id = ? AND message_id = ?",
          )
          .run(chatId, msg.message_id);
      })
      .catch((err) => console.error("Erro ao apagar comando report:", err.message));
  }
});

async function handleGroupMessage(msg) {
  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") {
    return;
  }

  const chatId = msg.chat.id;
  const messageId = msg.message_id;

  trackKnownMember(msg);
  trackReportableMessage(msg);

  if (msg.new_chat_members) {
    bot.deleteMessage(chatId, messageId).catch((err) => {
      console.error("Erro ao apagar mensagem:", err);
    });
    return;
  }

  if (msg.left_chat_member) {
    bot.deleteMessage(chatId, messageId).catch((err) => {
      console.error("Erro ao apagar mensagem de saída:", err);
    });
    return;
  }

  if (await isExemptFromModeration(msg)) {
    return;
  }

  // Cada mensagem segue apenas a primeira regra aplicável nesta prioridade:
  // encaminhamento, palavra proibida e link.
  if (messageIsForwarded(msg)) {
    insertLog("encaminhamento", msg);
    DeleteGroupMessage(msg, forwardMessageAlert);
    return;
  }

  const rawContent = msg.text || msg.caption || "";
  if (rawContent) {
    const proibidas = getProibidas();

    for (const palavra of proibidas) {
      const banned = matchesBannedWord(rawContent, palavra);
      if (banned) {
        console.log("Palavra proibida detectada:", banned);
        insertLog("palavra_proibida", msg);
        DeleteGroupMessage(msg, "MENSAGEM APAGADA!");
        restrictChatMember(msg, 86400, `Palavra proibida: ${banned}`);
        return;
      }
    }
  }

  const linkCheck = inspectMessageLinks(msg, getAllowedDomains());
  if (linkCheck.hasDisallowedLink) {
    insertLog("link", msg);
    DeleteGroupMessage(msg, linkAlert);
    restrictChatMember(msg, 500000, "Envio de link proibido");
  }
}

bot.on("message", handleGroupMessage);
bot.on("edited_message", handleGroupMessage);

function DeleteGroupMessage(msg, alertText) {
  bot
    .sendMessage(msg.chat.id, alertText)
    .catch((err) => console.error("Erro ao enviar alerta:", err.message));
  bot
    .deleteMessage(msg.chat.id, msg.message_id)
    .then(() => clearMessageReports(msg.chat.id, msg.message_id))
    .catch((err) => console.error("Erro ao apagar mensagem:", err.message));
}

async function GetGroupAdmins(msg) {
  const chatId = msg.chat.id;
  const cached = adminsCache.get(chatId);
  if (cached && now() < cached.expiresAt) return cached.ids;

  try {
    const admins = await bot.getChatAdministrators(chatId);
    const ids = admins.map((adm) => adm.user.id);
    adminsCache.set(chatId, { ids, expiresAt: now() + ADMINS_TTL });
    return ids;
  } catch (error) {
    console.error("Erro ao obter admins:", error.message);
    return cached?.ids ?? [];
  }
}

function restrictChatMember(msg, duration = 86400, reason = "Motivo não informado") {
  if (!msg.from?.id) return;

  const seconds = Math.floor(now() / 1000);

  bot
    .restrictChatMember(msg.chat.id, msg.from.id, {
      can_send_messages: false,
      until_date: seconds + duration,
    })
    .then(() => {
      const username =
        msg.from?.username || msg.from?.first_name || "desconhecido";
      database
        .prepare(
          "INSERT INTO restricoes (timestamp, user_id, username, reason, chat_id) VALUES (?, ?, ?, ?, ?)",
        )
        .run(now(), msg.from.id, username, reason, msg.chat.id);
    })
    .catch((err) => console.error("Erro ao restringir membro:", err.message));
}

  let shutdownPromise = null;
  async function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        cleanupScheduler?.stop();
      } catch (err) {
        console.error("Erro ao parar limpeza periódica:", err.message);
      }

      if (typeof bot.stopPolling === "function") {
        try {
          await bot.stopPolling();
        } catch (err) {
          console.error("Erro ao parar polling do bot:", err.message);
        }
      }

      if (typeof database.close === "function") {
        try {
          database.close();
        } catch (err) {
          console.error("Erro ao fechar banco SQLite:", err.message);
        }
      }
    })();
    return shutdownPromise;
  }

  return {
    bot,
    database,
    getProibidas,
    invalidateWordsCache,
    getAllowedDomains,
    invalidateAllowedDomainsCache,
    trackReportableMessage,
    trackKnownMember,
    countMessageReports,
    clearMessageReports,
    restrictReportedUser,
    isGroupAdmin,
    isExemptFromModeration,
    GetGroupAdmins,
    handleGroupMessage,
    DeleteGroupMessage,
    restrictChatMember,
    cleanupScheduler,
    stopCleanup: () => cleanupScheduler?.stop(),
    shutdown,
  };
}

function setupGracefulShutdown(app, processObj = process) {
  let shuttingDown = false;

  const handleSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Sinal ${signal} recebido. Encerrando bot com segurança...`);
    try {
      await app.shutdown();
      processObj.exit(0);
    } catch (err) {
      console.error("Erro durante encerramento do bot:", err);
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

if (require.main === module || Boolean(process.env.pm_id)) {
  const app = createBotApp();
  setupGracefulShutdown(app);
}

module.exports = {
  REPORT_REACTION,
  reactionListHasReport,
  messageHasLink,
  messageIsForwarded,
  parseReportThreshold,
  createBotApp,
  setupGracefulShutdown,
};
