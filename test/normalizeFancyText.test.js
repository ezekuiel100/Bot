const test = require("node:test");
const assert = require("node:assert/strict");

const {
  MIN_BANNED_WORD_LENGTH,
  compactForWordMatch,
  isUsableBannedCompact,
  matchesBannedWord,
  normalizeFancyText,
} = require("../normalizeFancyText");

test("normalizeFancyText converte estilos Unicode e caixa", () => {
  const cases = [
    ["𝐠𝐫𝐮𝐩𝐨", "grupo"],
    ["𝙂𝙍𝙐𝙋𝙊", "grupo"],
    ["ＧＲＵＰＯ", "grupo"],
    ["Grupo VIP", "grupo vip"],
    ["ℂℍℕℙℚℝℤ", "chnpqrz"],
  ];

  for (const [input, expected] of cases) {
    assert.equal(normalizeFancyText(input), expected, input);
  }
});

test("normalizeFancyText preserva emojis e sequências relacionadas", () => {
  const cases = ["👶", "🇧🇷", "©️", "👨‍👩‍👧‍👦", "🅿️"];

  for (const value of cases) {
    assert.equal(normalizeFancyText(value), value, value);
  }
});

test("normalizeFancyText faz coerção segura de entradas não string", () => {
  assert.equal(normalizeFancyText(null), "null");
  assert.equal(normalizeFancyText(undefined), "undefined");
  assert.equal(normalizeFancyText(123), "123");
});

test("compactForWordMatch remove separadores e caracteres invisíveis", () => {
  const cases = [
    ["g.r.u.p.o", "grupo"],
    ["g r u p o", "grupo"],
    ["g\nr\nu\np\no", "grupo"],
    ["g\u200Br\u200Cu\u200Dp\u2060o", "grupo"],
    ["𝐠-𝐫_𝐮/𝐩.𝐨", "grupo"],
  ];

  for (const [input, expected] of cases) {
    assert.equal(compactForWordMatch(input), expected, input);
  }
});

test("compactForWordMatch preserva emojis relevantes", () => {
  assert.equal(compactForWordMatch("oi 👨‍👩‍👧‍👦!"), "oi👨‍👩‍👧‍👦");
  assert.equal(compactForWordMatch("🇧🇷"), "🇧🇷");
  assert.equal(compactForWordMatch("©️"), "©");
});

test("isUsableBannedCompact rejeita regras vazias ou curtas", () => {
  assert.equal(MIN_BANNED_WORD_LENGTH, 2);
  assert.equal(isUsableBannedCompact(""), false);
  assert.equal(isUsableBannedCompact("a"), false);
  assert.equal(isUsableBannedCompact("ab"), true);
  assert.equal(isUsableBannedCompact("👶"), true);
});

test("matchesBannedWord encontra palavras completas", () => {
  const cases = [
    ["entre no grupo", "grupo"],
    ["GRUPO", "grupo"],
    ["acesse o 𝐠𝐫𝐮𝐩𝐨!", "grupo"],
    ["(grupo)", "grupo"],
    ["um grupo, por favor", "grupo"],
  ];

  for (const [message, banned] of cases) {
    assert.equal(matchesBannedWord(message, banned), "grupo", message);
  }
});

test("matchesBannedWord não confunde palavra com substring", () => {
  const messages = ["grupos", "subgrupo", "agrupou", "meugrupo"];

  for (const message of messages) {
    assert.equal(matchesBannedWord(message, "grupo"), null, message);
  }
});

test("matchesBannedWord detecta evasão com letras separadas", () => {
  const messages = [
    "g.r.u.p.o",
    "g r u p o",
    "g\nr\nu\np\no",
    "g\u200Br\u200Cu\u200Dp\u2060o",
    "𝐠.𝐫.𝐮.𝐩.𝐨",
  ];

  for (const message of messages) {
    assert.equal(matchesBannedWord(message, "grupo"), "grupo", message);
  }
});

test("matchesBannedWord exige a sequência completa na evasão", () => {
  assert.equal(matchesBannedWord("g.r.u.p", "grupo"), null);
  assert.equal(matchesBannedWord("g.r.u.p.o.s", "grupo"), null);
  assert.equal(matchesBannedWord("g.x.r.u.p.o", "grupo"), null);
});

test("matchesBannedWord encontra frases por sequência de tokens", () => {
  const messages = [
    "entre no grupo vip agora",
    "GRUPO   VIP",
    "grupo\nvip",
    "grupo - vip",
    "um 𝐠𝐫𝐮𝐩𝐨, 𝐯𝐢𝐩 exclusivo",
  ];

  for (const message of messages) {
    assert.equal(matchesBannedWord(message, "grupo vip"), "grupo vip", message);
  }
});

test("matchesBannedWord preserva os limites e a ordem de frases", () => {
  const messages = [
    "grupos vip",
    "subgrupo vip",
    "grupo muito vip",
    "vip grupo",
    "grupo",
  ];

  for (const message of messages) {
    assert.equal(matchesBannedWord(message, "grupo vip"), null, message);
  }
});

test("matchesBannedWord encontra emojis e sequências exatas", () => {
  const cases = [
    ["não envie 👶 aqui", "👶", "👶"],
    ["bandeira 🇧🇷 detectada", "🇧🇷", "🇧🇷"],
    ["família 👨‍👩‍👧‍👦", "👨‍👩‍👧‍👦", "👨‍👩‍👧‍👦"],
    ["copyright ©️", "©️", "©"],
  ];

  for (const [message, banned, expected] of cases) {
    assert.equal(matchesBannedWord(message, banned), expected, message);
  }
});

test("matchesBannedWord não encontra emoji ausente ou sequência parcial", () => {
  assert.equal(matchesBannedWord("somente texto", "👶"), null);
  assert.equal(matchesBannedWord("👨‍👩‍👧", "👨‍👩‍👧‍👦"), null);
  assert.equal(matchesBannedWord("🇵🇹", "🇧🇷"), null);
});

test("matchesBannedWord ignora regras inválidas", () => {
  const invalidRules = ["", " ", "!!!", "a", ".a.", null];

  for (const banned of invalidRules) {
    assert.equal(matchesBannedWord("a null !!!", banned), null, String(banned));
  }
});

test("normalizeFancyText remove diacríticos e normaliza homóglifos", () => {
  const cases = [
    ["código", "codigo"],
    ["pútà", "puta"],
    ["coração", "coracao"],
    ["p\u0075\u0301t\u0061\u0300", "puta"],
    ["\u0440ut\u0430", "puta"], // cirílico р, а
    ["\u0441\u043edig\u043e", "codigo"], // cirílico с, о
    ["\u0410\u0415\u041e\u0420\u0421", "aeopc"], // cirílico maiúsculo
    ["\u03b1\u03b5\u03bf\u03c1", "aeop"], // grego
  ];

  for (const [input, expected] of cases) {
    assert.equal(normalizeFancyText(input), expected, input);
  }
});

test("matchesBannedWord detecta evasão com acentos e homóglifos", () => {
  assert.equal(matchesBannedWord("use o código aqui", "codigo"), "codigo");
  assert.equal(matchesBannedWord("use o codigo aqui", "código"), "codigo");
  assert.equal(matchesBannedWord("pútà", "puta"), "puta");
  assert.equal(matchesBannedWord("\u0440ut\u0430", "puta"), "puta");
  assert.equal(matchesBannedWord("gr\u0443p\u043e", "grypo"), "grypo");
  assert.equal(matchesBannedWord("grup\u043e", "grupo"), "grupo");
});

test("matchesBannedWord detecta evasão com leetspeak básico", () => {
  const cases = [
    ["grup0", "grupo", "grupo"],
    ["c0d1g0", "codigo", "codigo"],
    ["m3rd4", "merda", "merda"],
    ["p3n1s", "penis", "penis"],
    ["b05t4", "bosta", "bosta"],
    ["pu74", "puta", "puta"],
    ["put@", "puta", "puta"],
    ["$exo", "sexo", "sexo"],
    ["g.r.u.p.0", "grupo", "grupo"],
    ["entre no grup0 v1p", "grupo vip", "grupo vip"],
  ];

  for (const [message, banned, expected] of cases) {
    assert.equal(matchesBannedWord(message, banned), expected, message);
  }
});

test("matchesBannedWord não gera falso positivo em números puros com leetspeak", () => {
  assert.equal(matchesBannedWord("dia 01", "oi"), null);
  assert.equal(matchesBannedWord("custa 53 reais", "se"), null);
  assert.equal(matchesBannedWord("numero 123", "123"), "123");
});
