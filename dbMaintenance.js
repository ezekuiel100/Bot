const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_POSTAGENS_RETENTION_MS = 48 * HOUR_MS;
const DEFAULT_REPORTS_RETENTION_MS = 48 * HOUR_MS;
const DEFAULT_LOGS_RETENTION_MS = 30 * DAY_MS;
const DEFAULT_CLEANUP_INTERVAL_MS = DAY_MS;

function ensureDatabaseIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_postagens_chat_timestamp
      ON postagens_conhecidas (chat_id, timestamp DESC, message_id DESC);

    CREATE INDEX IF NOT EXISTS idx_postagens_timestamp
      ON postagens_conhecidas (timestamp DESC, message_id DESC);

    CREATE INDEX IF NOT EXISTS idx_logs_timestamp
      ON logs (timestamp DESC);

    CREATE INDEX IF NOT EXISTS idx_restricoes_timestamp
      ON restricoes (timestamp DESC);

    CREATE INDEX IF NOT EXISTS idx_reports_timestamp
      ON reports (timestamp);

    CREATE INDEX IF NOT EXISTS idx_reaction_reports_timestamp
      ON reaction_reports (timestamp);
  `);
}

function cleanupOldRecords(db, options = {}) {
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const postagensRetentionMs =
    options.postagensRetentionMs ?? DEFAULT_POSTAGENS_RETENTION_MS;
  const reportsRetentionMs =
    options.reportsRetentionMs ?? DEFAULT_REPORTS_RETENTION_MS;
  const logsRetentionMs = options.logsRetentionMs ?? DEFAULT_LOGS_RETENTION_MS;

  const postagensCutoff = now - postagensRetentionMs;
  const reportsCutoff = now - reportsRetentionMs;
  const logsCutoff = now - logsRetentionMs;

  const postagens = db
    .prepare(
      "DELETE FROM postagens_conhecidas WHERE timestamp IS NULL OR timestamp < ?",
    )
    .run(postagensCutoff).changes;

  const reports = db
    .prepare("DELETE FROM reports WHERE timestamp < ?")
    .run(reportsCutoff).changes;

  const reactionReports = db
    .prepare("DELETE FROM reaction_reports WHERE timestamp < ?")
    .run(reportsCutoff).changes;

  const logs = db
    .prepare("DELETE FROM logs WHERE timestamp < ?")
    .run(logsCutoff).changes;

  return {
    postagens,
    reports,
    reactionReports,
    logs,
    total: postagens + reports + reactionReports + logs,
  };
}

function startCleanupScheduler(db, options = {}) {
  const intervalMs = options.intervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
  const logger = options.logger ?? console;
  const runOnStart = options.runOnStart ?? true;

  function runCleanup() {
    try {
      const removed = cleanupOldRecords(db, options);
      if (removed.total > 0) {
        logger.log(
          `[manutenção] Limpeza concluída: ${removed.postagens} postagens, ${removed.reports} reports, ${removed.reactionReports} reaction_reports, ${removed.logs} logs removidos.`,
        );
      }
      return removed;
    } catch (err) {
      logger.error("[manutenção] Erro na limpeza automática:", err.message);
      return null;
    }
  }

  if (runOnStart) {
    runCleanup();
  }

  const timer = setInterval(runCleanup, intervalMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  return {
    runNow: runCleanup,
    stop() {
      clearInterval(timer);
    },
  };
}

module.exports = {
  HOUR_MS,
  DAY_MS,
  DEFAULT_POSTAGENS_RETENTION_MS,
  DEFAULT_REPORTS_RETENTION_MS,
  DEFAULT_LOGS_RETENTION_MS,
  DEFAULT_CLEANUP_INTERVAL_MS,
  ensureDatabaseIndexes,
  cleanupOldRecords,
  startCleanupScheduler,
};
