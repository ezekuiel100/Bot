const MAX_ALERT_LENGTH = 4000;
const MIN_DURATION_SECONDS = 60;
const MAX_DURATION_SECONDS = 365 * 24 * 60 * 60;

const BOT_ALERT_PRESETS = {
  palavra_proibida: "MENSAGEM APAGADA!",
  link: "PROIBIDO LINKS NO GRUPO!",
  encaminhamento: "PROIBIDO ENCAMINHA MENSAGEM",
  silencioso: "",
};

function ensurePostagensSchema(db) {
  db.exec("PRAGMA busy_timeout = 5000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS postagens_conhecidas (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      user_id INTEGER,
      sender_chat_id INTEGER,
      username TEXT,
      message_text TEXT,
      timestamp INTEGER,
      PRIMARY KEY (chat_id, message_id)
    ) STRICT;
  `);

  const columns = db
    .prepare("PRAGMA table_info(postagens_conhecidas)")
    .all()
    .map((column) => column.name);

  if (!columns.includes("timestamp")) {
    try {
      db.exec("ALTER TABLE postagens_conhecidas ADD COLUMN timestamp INTEGER");
    } catch (err) {
      // Outro processo (main.js / server.js) pode ter adicionado a coluna ao mesmo tempo.
      if (!/duplicate column name/i.test(err.message)) {
        throw err;
      }
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_postagens_chat_timestamp
      ON postagens_conhecidas (chat_id, timestamp DESC, message_id DESC);
    CREATE INDEX IF NOT EXISTS idx_postagens_timestamp
      ON postagens_conhecidas (timestamp DESC, message_id DESC);
  `);
}

function validateStealthRestrictPayload(body = {}) {
  const chatId = Number(body.chat_id);
  const messageId = Number(body.message_id);
  const userId =
    body.user_id === undefined || body.user_id === null || body.user_id === ""
      ? null
      : Number(body.user_id);

  if (!Number.isSafeInteger(chatId)) {
    return { ok: false, error: "chat_id inválido" };
  }
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    return { ok: false, error: "message_id inválido" };
  }
  if (userId !== null && (!Number.isSafeInteger(userId) || userId <= 0)) {
    return { ok: false, error: "user_id inválido" };
  }

  const durationSeconds =
    body.duration_seconds === undefined || body.duration_seconds === null
      ? 86400
      : Number(body.duration_seconds);

  if (
    !Number.isInteger(durationSeconds) ||
    (durationSeconds !== 0 &&
      (durationSeconds < MIN_DURATION_SECONDS ||
        durationSeconds > MAX_DURATION_SECONDS))
  ) {
    return {
      ok: false,
      error: "duration_seconds deve ser 0 ou entre 60 segundos e 365 dias",
    };
  }

  const alertText =
    body.alert_text === undefined || body.alert_text === null
      ? BOT_ALERT_PRESETS.palavra_proibida
      : String(body.alert_text).trim();

  if (alertText.length > MAX_ALERT_LENGTH) {
    return {
      ok: false,
      error: `O aviso no grupo pode ter no máximo ${MAX_ALERT_LENGTH} caracteres`,
    };
  }

  const rawReason =
    body.reason === undefined || body.reason === null
      ? ""
      : String(body.reason).trim();

  const reason = rawReason
    ? rawReason.slice(0, 200)
    : durationSeconds > 0
      ? `Restrição via painel (${formatDurationLabel(durationSeconds)})`
      : "Mensagem removida via painel";

  return {
    ok: true,
    value: {
      chatId,
      messageId,
      userId,
      durationSeconds,
      alertText,
      reason,
    },
  };
}

function formatDurationLabel(seconds) {
  if (!seconds || seconds <= 0) return "sem restrição";
  if (seconds % 86400 === 0) {
    const days = seconds / 86400;
    return days === 1 ? "24 horas" : `${days} dias`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return hours === 1 ? "1 hora" : `${hours} horas`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? "1 minuto" : `${minutes} minutos`;
  }
  return `${seconds}s`;
}

async function callTelegramApi(token, method, payload, fetchImpl = fetch) {
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

function isMessageAlreadyGoneError(description = "") {
  return /message to delete not found/i.test(String(description));
}

function removeTrackedMessage(db, chatId, messageId) {
  db.prepare(
    "DELETE FROM postagens_conhecidas WHERE chat_id = ? AND message_id = ?",
  ).run(chatId, messageId);
  db.prepare(
    "DELETE FROM reports WHERE chat_id = ? AND message_id = ?",
  ).run(chatId, messageId);
  db.prepare(
    "DELETE FROM reaction_reports WHERE chat_id = ? AND message_id = ?",
  ).run(chatId, messageId);
}

async function executeStealthModeration({
  db,
  token,
  input,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  const post = db
    .prepare(
      "SELECT * FROM postagens_conhecidas WHERE chat_id = ? AND message_id = ?",
    )
    .get(input.chatId, input.messageId);

  const targetUserId = input.userId ?? post?.user_id ?? null;
  const username =
    post?.username || (targetUserId ? `#${targetUserId}` : "desconhecido");
  const messageText = post?.message_text || "[mensagem]";

  if (post?.sender_chat_id && post.sender_chat_id === input.chatId) {
    return {
      ok: false,
      statusCode: 400,
      error: "Não é possível restringir mensagens enviadas pelo próprio grupo/admin anônimo.",
    };
  }

  let restricted = false;
  let restrictError = null;
  if (input.durationSeconds > 0 && targetUserId) {
    const untilDate = Math.floor(now() / 1000) + input.durationSeconds;
    const restrictRes = await callTelegramApi(
      token,
      "restrictChatMember",
      {
        chat_id: input.chatId,
        user_id: targetUserId,
        permissions: {
          can_send_messages: false,
        },
        until_date: untilDate,
      },
      fetchImpl,
    );

    if (!restrictRes.ok) {
      restrictError = restrictRes.description || "Erro ao restringir usuário";
      return {
        ok: false,
        statusCode: 400,
        error: `Não foi possível restringir o usuário: ${restrictError}`,
      };
    }
    restricted = true;
  }

  const deleteRes = await callTelegramApi(
    token,
    "deleteMessage",
    {
      chat_id: input.chatId,
      message_id: input.messageId,
    },
    fetchImpl,
  );

  const deleted = Boolean(deleteRes.ok);
  const alreadyGone = !deleted && isMessageAlreadyGoneError(deleteRes.description);

  if (!deleted && !restricted) {
    if (alreadyGone) {
      removeTrackedMessage(db, input.chatId, input.messageId);
    }
    return {
      ok: false,
      statusCode: 400,
      error: `Não foi possível apagar a mensagem: ${deleteRes.description || "erro desconhecido"}`,
    };
  }

  let alertSent = false;
  let alertError = null;
  if (input.alertText) {
    const sendRes = await callTelegramApi(
      token,
      "sendMessage",
      {
        chat_id: input.chatId,
        text: input.alertText,
      },
      fetchImpl,
    );
    if (sendRes.ok) {
      alertSent = true;
    } else {
      alertError = sendRes.description || "Erro ao enviar aviso no grupo";
    }
  }

  if (deleted || alreadyGone) {
    removeTrackedMessage(db, input.chatId, input.messageId);
  }

  const timestamp = now();
  db.prepare(
    "INSERT INTO logs (timestamp, action, user_id, username, message_text, chat_id) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    timestamp,
    "restricao_como_bot",
    targetUserId,
    username,
    messageText,
    input.chatId,
  );

  if (restricted && targetUserId) {
    db.prepare(
      "INSERT INTO restricoes (timestamp, user_id, username, reason, chat_id) VALUES (?, ?, ?, ?, ?)",
    ).run(timestamp, targetUserId, username, input.reason, input.chatId);
  }

  const warnings = [];
  if (!deleted) {
    warnings.push(
      `Mensagem não pôde ser apagada (${deleteRes.description || "erro"})`,
    );
  }
  if (input.durationSeconds > 0 && !targetUserId) {
    warnings.push("Autor sem user_id: apenas a mensagem foi apagada");
  }
  if (alertError) {
    warnings.push(`Aviso não enviado (${alertError})`);
  }

  return {
    ok: true,
    statusCode: 200,
    deleted,
    restricted,
    alertSent,
    warnings,
    message: restricted
      ? deleted
        ? `Mensagem apagada e ${username} restringido como bot!`
        : `${username} restringido como bot (mensagem já havia sido removida ou expirou).`
      : "Mensagem apagada como bot!",
  };
}

module.exports = {
  BOT_ALERT_PRESETS,
  ensurePostagensSchema,
  validateStealthRestrictPayload,
  formatDurationLabel,
  executeStealthModeration,
};
