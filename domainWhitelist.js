const DOMAIN_LABEL_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const SUGGESTED_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "tiktok.com",
  "x.com",
  "twitter.com",
  "spotify.com",
];

function ensureAllowedDomainsSchema(db) {
  db.exec("PRAGMA busy_timeout = 5000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS dominios_permitidos (
      key INTEGER PRIMARY KEY,
      domain TEXT UNIQUE NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);
}

function isValidDomain(host) {
  if (!host || host.length > 253) return false;
  if (!DOMAIN_LABEL_REGEX.test(host)) return false;

  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (/^\d+$/.test(tld)) return false;

  return true;
}

function parseHttpHostname(raw, { allowWildcardPrefix = false } = {}) {
  if (raw === null || raw === undefined) return null;

  let value = String(raw).trim();
  if (!value || /\s/.test(value)) return null;

  if (allowWildcardPrefix && value.startsWith("*.")) {
    value = value.slice(2);
  }

  let candidate;
  if (SCHEME_REGEX.test(value)) {
    candidate = value;
  } else if (value.startsWith("//")) {
    candidate = `https:${value}`;
  } else {
    candidate = `https://${value}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  // Rejeita URLs com credenciais embutidas (ex.: https://youtube.com@evil.com)
  if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!isValidDomain(host)) return null;

  return host;
}

/**
 * Normaliza um domínio ou URL informada pelo administrador para salvar na whitelist.
 * Ex.: "https://www.youtube.com/watch?v=123" -> "youtube.com"
 *      "*.instagram.com" -> "instagram.com"
 */
function normalizeAllowedDomain(raw) {
  const host = parseHttpHostname(raw, { allowWildcardPrefix: true });
  if (!host) return null;

  if (host.startsWith("www.") && host.slice(4).includes(".")) {
    return host.slice(4);
  }

  return host;
}

/**
 * Extrai o domínio efetivo de uma URL enviada em mensagem.
 * Retorna null se não for uma URL HTTP/HTTPS válida ou contiver truques como user@host.
 */
function extractUrlDomain(rawUrl) {
  return parseHttpHostname(rawUrl, { allowWildcardPrefix: false });
}

function isDomainAllowed(host, allowedDomains = []) {
  if (!host) return false;
  const normalizedHost = String(host).toLowerCase().replace(/\.+$/, "");
  if (!normalizedHost) return false;

  for (const entry of allowedDomains) {
    const allowed = String(entry || "")
      .trim()
      .toLowerCase()
      .replace(/\.+$/, "");
    if (!allowed) continue;
    if (
      normalizedHost === allowed ||
      normalizedHost.endsWith(`.${allowed}`)
    ) {
      return true;
    }
  }

  return false;
}

function extractEntitiesLinks(text, entities) {
  if (!Array.isArray(entities) || entities.length === 0) return [];
  const source = typeof text === "string" ? text : "";
  const links = [];

  for (const entity of entities) {
    if (!entity) continue;
    if (entity.type === "url") {
      const start = Number(entity.offset);
      const length = Number(entity.length);
      if (Number.isInteger(start) && Number.isInteger(length) && length > 0) {
        const extracted = source.slice(start, start + length).trim();
        links.push(extracted);
      } else {
        // Entidade de URL sem offset/length válidos: falha fechada (não libera).
        links.push("");
      }
    } else if (entity.type === "text_link") {
      const url = typeof entity.url === "string" ? entity.url.trim() : "";
      links.push(url);
    }
  }

  return links;
}

function extractMessageLinks(msg = {}) {
  const links = [
    ...extractEntitiesLinks(msg.text, msg.entities),
    ...extractEntitiesLinks(msg.caption, msg.caption_entities),
  ];

  const previewUrl =
    typeof msg.link_preview_options?.url === "string"
      ? msg.link_preview_options.url.trim()
      : "";
  if (previewUrl && !links.includes(previewUrl)) {
    links.push(previewUrl);
  }

  return links;
}

function inspectMessageLinks(msg, allowedDomains = []) {
  const rawLinks = extractMessageLinks(msg);
  const allowedLinks = [];
  const disallowedLinks = [];

  for (const url of rawLinks) {
    const domain = extractUrlDomain(url);
    const allowed = Boolean(domain) && isDomainAllowed(domain, allowedDomains);
    const info = { url, domain };
    if (allowed) {
      allowedLinks.push(info);
    } else {
      disallowedLinks.push(info);
    }
  }

  return {
    hasLinks: rawLinks.length > 0,
    hasDisallowedLink: disallowedLinks.length > 0,
    allowedLinks,
    disallowedLinks,
  };
}

function checkUrlAgainstWhitelist(rawUrl, allowedDomains = []) {
  const url = String(rawUrl ?? "").trim();
  const domain = extractUrlDomain(url);
  const allowed = Boolean(domain) && isDomainAllowed(domain, allowedDomains);
  return { url, domain, allowed };
}

/**
 * Mantém cache em memória dos domínios liberados e invalida instantaneamente
 * quando outro processo (ex.: server.js) altera o SQLite via PRAGMA data_version.
 */
function createAllowedDomainsReader(db) {
  let cachedDomains = null;
  let lastDataVersion = null;

  function readDataVersion() {
    try {
      const row = db.prepare("PRAGMA data_version").get();
      return row ? row.data_version : null;
    } catch {
      return null;
    }
  }

  function getAllowedDomains() {
    const currentVersion = readDataVersion();
    if (
      cachedDomains !== null &&
      currentVersion !== null &&
      currentVersion === lastDataVersion
    ) {
      return cachedDomains;
    }

    cachedDomains = db
      .prepare("SELECT domain FROM dominios_permitidos ORDER BY domain ASC")
      .all()
      .map((row) => row.domain);
    lastDataVersion = currentVersion;
    return cachedDomains;
  }

  function invalidate() {
    cachedDomains = null;
    lastDataVersion = null;
  }

  return {
    getAllowedDomains,
    invalidate,
  };
}

module.exports = {
  SUGGESTED_DOMAINS,
  ensureAllowedDomainsSchema,
  normalizeAllowedDomain,
  extractUrlDomain,
  isDomainAllowed,
  extractMessageLinks,
  inspectMessageLinks,
  checkUrlAgainstWhitelist,
  createAllowedDomainsReader,
};
