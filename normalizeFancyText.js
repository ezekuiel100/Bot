function isEmojiRelated(char) {
  const cp = char.codePointAt(0);
  if (cp <= 0x7f) return false;
  if (
    cp === 0x200d ||
    cp === 0xfe0f ||
    cp === 0xfe0e ||
    cp === 0x20e3 ||
    cp === 0x00a9 ||
    cp === 0x00ae
  ) {
    return true;
  }
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return true;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return true;
  if (cp >= 0x1f170 && cp <= 0x1f18d) return true;
  return /\p{Extended_Pictographic}/u.test(char);
}

function hasEmoji(text) {
  return [...String(text)].some(
    (char) =>
      isEmojiRelated(char) &&
      char.codePointAt(0) !== 0xfe0f &&
      char.codePointAt(0) !== 0xfe0e &&
      char.codePointAt(0) !== 0x200d,
  );
}

function mapFancyChar(char) {
  const cp = char.codePointAt(0);

  const mathUpperStarts = [
    0x1d400, 0x1d434, 0x1d468, 0x1d49c, 0x1d4d0, 0x1d504, 0x1d56c, 0x1d5a0,
    0x1d5d4, 0x1d608, 0x1d63c, 0x1d670,
  ];
  const mathLowerStarts = [
    0x1d41a, 0x1d44e, 0x1d482, 0x1d4b6, 0x1d4ea, 0x1d51e, 0x1d552, 0x1d586,
    0x1d5ba, 0x1d5ee, 0x1d622, 0x1d656, 0x1d68a,
  ];

  for (const start of mathUpperStarts) {
    if (cp >= start && cp <= start + 25) {
      return String.fromCharCode(65 + (cp - start));
    }
  }
  for (const start of mathLowerStarts) {
    if (cp >= start && cp <= start + 25) {
      return String.fromCharCode(97 + (cp - start));
    }
  }

  const specials = {
    0x2102: "C",
    0x210d: "H",
    0x2115: "N",
    0x2119: "P",
    0x211a: "Q",
    0x211d: "R",
    0x2124: "Z",
    0x212c: "B",
    0x2130: "E",
    0x2131: "F",
    0x210b: "H",
    0x2110: "I",
    0x2112: "L",
    0x2133: "M",
    0x211b: "R",
    0x212f: "e",
    0x210a: "g",
    0x2113: "l",
    0x2134: "o",
    0x210e: "h",
    0x1d455: "h",
  };

  return specials[cp] || HOMOGLYPHS[char] || char;
}

const HOMOGLYPHS = {
  // Cirílico
  "\u0410": "A",
  "\u0430": "a",
  "\u0412": "B",
  "\u0432": "b",
  "\u0421": "C",
  "\u0441": "c",
  "\u0415": "E",
  "\u0435": "e",
  "\u041d": "H",
  "\u043d": "h",
  "\u0406": "I",
  "\u0456": "i",
  "\u0408": "J",
  "\u0458": "j",
  "\u041a": "K",
  "\u043a": "k",
  "\u041c": "M",
  "\u043c": "m",
  "\u041e": "O",
  "\u043e": "o",
  "\u0420": "P",
  "\u0440": "p",
  "\u0405": "S",
  "\u0455": "s",
  "\u0422": "T",
  "\u0442": "t",
  "\u0423": "Y",
  "\u0443": "y",
  "\u0425": "X",
  "\u0445": "x",
  // Grego
  "\u0391": "A",
  "\u03b1": "a",
  "\u0392": "B",
  "\u03b2": "b",
  "\u0395": "E",
  "\u03b5": "e",
  "\u0396": "Z",
  "\u03b6": "z",
  "\u0397": "H",
  "\u03b7": "h",
  "\u0399": "I",
  "\u03b9": "i",
  "\u039a": "K",
  "\u03ba": "k",
  "\u039c": "M",
  "\u03bc": "m",
  "\u039d": "N",
  "\u03bd": "n",
  "\u039f": "O",
  "\u03bf": "o",
  "\u03a1": "P",
  "\u03c1": "p",
  "\u03a4": "T",
  "\u03c4": "t",
  "\u03a5": "Y",
  "\u03c5": "y",
  "\u03a7": "X",
  "\u03c7": "x",
  // Latim especial
  "\u0131": "i",
};

const LEETSPEAK_MAP = {
  0: "o",
  1: "i",
  3: "e",
  4: "a",
  5: "s",
  7: "t",
  "@": "a",
  $: "s",
};

function decodeLeetspeak(text) {
  return String(text).replace(/[a-z0-9@$]+/g, (chunk) => {
    if (!/[a-z]/.test(chunk)) return chunk;
    return chunk.replace(/[013457@$]/g, (ch) => LEETSPEAK_MAP[ch] || ch);
  });
}

/**
 * Converte letras "bonitas" (bold/italic/fullwidth/etc.) para ASCII normal.
 * Ex.: "𝐠𝐫𝐮𝐩𝐨" -> "grupo"
 * Emojis (👶, 🇧🇷, ©️🅿️) são mantidos; NFKC não vira 🅿️ em "p".
 */
function normalizeFancyText(text) {
  let result = "";

  const chars = [...String(text)];

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];

    // Mantém o ZWJ apenas quando ele realmente conecta partes de um emoji.
    // Entre letras, ele é um caractere invisível usado para contornar filtros.
    if (char.codePointAt(0) === 0x200d) {
      const previous = chars[index - 1];
      const next = chars[index + 1];
      if (previous && next && isEmojiRelated(previous) && isEmojiRelated(next)) {
        result += char;
      }
      continue;
    }

    // Remove caracteres Unicode de formatação invisíveis (zero-width space,
    // zero-width non-joiner, word joiner etc.) para impedir evasões.
    if (/\p{Cf}/u.test(char)) continue;

    if (isEmojiRelated(char)) {
      result += char;
      continue;
    }
    const normalized = char
      .normalize("NFKC")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    for (const piece of normalized) {
      result += mapFancyChar(piece);
    }
  }

  return result.toLowerCase();
}

/**
 * Junta letras quebradas por espaço, linha, pontuação ou caracteres invisíveis.
 * Ex.: "G\\nR\\nU\\nP\\nO\\nS" e "g.r.u.p.o.s" -> "grupos"
 */
function isCompactChar(char) {
  const cp = char.codePointAt(0);
  if (cp === 0xfe0f || cp === 0xfe0e) return false;
  if (/\p{L}|\p{N}/u.test(char)) return true;
  return isEmojiRelated(char);
}

function compactForWordMatch(text) {
  let result = "";
  for (const char of normalizeFancyText(text)) {
    if (isCompactChar(char)) result += char;
  }
  return result;
}

const MIN_BANNED_WORD_LENGTH = 2;

function isUsableBannedCompact(compact) {
  if (!compact) return false;
  if (hasEmoji(compact)) return true;
  return compact.length >= MIN_BANNED_WORD_LENGTH;
}

function messageTokens(text) {
  const tokens = [];
  let current = "";
  const flush = () => {
    if (current) tokens.push(current);
    current = "";
  };
  for (const char of normalizeFancyText(text)) {
    if (isCompactChar(char)) current += char;
    else flush();
  }
  flush();
  return tokens;
}

function joinedSingleLetterRuns(tokens) {
  const runs = [];
  let run = "";
  const flush = () => {
    if (run.length >= MIN_BANNED_WORD_LENGTH) runs.push(run);
    run = "";
  };
  for (const tok of tokens) {
    if (tok.length === 1) run += tok;
    else flush();
  }
  flush();
  return runs;
}

function containsTokenSequence(tokens, expectedTokens) {
  if (expectedTokens.length > tokens.length) return false;

  for (let start = 0; start <= tokens.length - expectedTokens.length; start += 1) {
    const matches = expectedTokens.every(
      (expected, offset) => tokens[start + offset] === expected,
    );
    if (matches) return true;
  }

  return false;
}

function matchesBannedWord(text, palavra) {
  if (palavra === null || palavra === undefined) return null;

  const banned = compactForWordMatch(palavra);
  if (!isUsableBannedCompact(banned)) return null;

  const normalizedText = normalizeFancyText(text);
  const tokens = messageTokens(normalizedText);
  const bannedTokens = messageTokens(palavra);

  // Uma regra com mais de um termo é uma frase. A comparação por tokens
  // preserva seus limites e aceita espaços, quebras de linha ou pontuação.
  if (bannedTokens.length > 1) {
    if (containsTokenSequence(tokens, bannedTokens)) {
      return bannedTokens.join(" ");
    }
    const leetTokens = messageTokens(decodeLeetspeak(normalizedText));
    return containsTokenSequence(leetTokens, bannedTokens)
      ? bannedTokens.join(" ")
      : null;
  }

  if (hasEmoji(banned)) {
    return compactForWordMatch(normalizedText).includes(banned) ? banned : null;
  }

  if (tokens.some((tok) => tok === banned)) return banned;

  const singleRuns = joinedSingleLetterRuns(tokens);
  if (singleRuns.some((run) => run === banned)) {
    return banned;
  }

  const leetTokens = messageTokens(decodeLeetspeak(normalizedText));
  if (leetTokens.some((tok) => tok === banned)) return banned;

  if (singleRuns.some((run) => decodeLeetspeak(run) === banned)) {
    return banned;
  }

  return null;
}

module.exports = {
  normalizeFancyText,
  compactForWordMatch,
  matchesBannedWord,
  isUsableBannedCompact,
  MIN_BANNED_WORD_LENGTH,
};
