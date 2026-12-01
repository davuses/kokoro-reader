// Text normalisation + phonemisation for Kokoro.
// Uses official Misaki US/GB lexicons (hexgrad/misaki, Apache-2.0) with automatic E2M-mapped
// eSpeak-NG ("phonemizer") fallback for out-of-vocabulary words, proper nouns, and numbers.
import { phonemize as espeakng } from "phonemizer";
import { phonemizeClause, phonemizeEntries, espeakToMisaki, loadLexicon, setLexiconLoader } from "./misaki.js";
import { cleanSpeechSpans } from "../shared/chunker.js";
export { loadLexicon, setLexiconLoader };

function split(text, regex) {
  const result = [];
  let prev = 0;
  for (const match of text.matchAll(regex)) {
    const fullMatch = match[0];
    if (prev < match.index) result.push({ match: false, text: text.slice(prev, match.index) });
    if (fullMatch.length > 0) result.push({ match: true, text: fullMatch });
    prev = match.index + fullMatch.length;
  }
  if (prev < text.length) result.push({ match: false, text: text.slice(prev) });
  return result;
}

function split_num(match) {
  if (match.includes(".")) return match;
  if (match.includes(":")) {
    const [h, m] = match.split(":").map(Number);
    if (m === 0) return `${h} o'clock`;
    if (m < 10) return `${h} oh ${m}`;
    return `${h} ${m}`;
  }
  const year = parseInt(match.slice(0, 4), 10);
  if (year < 1100 || year % 1000 < 10) return match;
  const left = match.slice(0, 2);
  const right = parseInt(match.slice(2, 4), 10);
  const suffix = match.endsWith("s") ? "s" : "";
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return `${left} hundred${suffix}`;
    if (right < 10) return `${left} oh ${right}${suffix}`;
  }
  return `${left} ${right}${suffix}`;
}

function flip_money(match) {
  const bill = match[0] === "$" ? "dollar" : "pound";
  if (isNaN(Number(match.slice(1)))) return `${match.slice(1)} ${bill}s`;
  if (!match.includes(".")) {
    const suffix = match.slice(1) === "1" ? "" : "s";
    return `${match.slice(1)} ${bill}${suffix}`;
  }
  const [b, c] = match.slice(1).split(".");
  const d = parseInt(c.padEnd(2, "0"), 10);
  const coins = match[0] === "$" ? (d === 1 ? "cent" : "cents") : d === 1 ? "penny" : "pence";
  return `${b} ${bill}${b === "1" ? "" : "s"} and ${d} ${coins}`;
}

function point_num(match) {
  const [a, b] = match.split(".");
  return `${a} point ${b.split("").join(" ")}`;
}

const MONTH_ABBR = {
  Jan: "January",
  Feb: "February",
  Mar: "March",
  Apr: "April",
  Aug: "August",
  Sep: "September",
  Sept: "September",
  Oct: "October",
  Nov: "November",
  Dec: "December",
};

export function normalize_text(text) {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/«/g, "“")
    .replace(/»/g, "”")
    .replace(/[“”]/g, '"')
    .replace(/\(/g, "«")
    .replace(/\)/g, "»")
    .replace(/、/g, ", ")
    .replace(/。/g, ". ")
    .replace(/！/g, "! ")
    .replace(/，/g, ", ")
    .replace(/：/g, ": ")
    .replace(/；/g, "; ")
    .replace(/？/g, "? ")
    .replace(/[^\S \n]/g, " ")
    .replace(/  +/g, " ")
    .replace(/(?<=\n) +(?=\n)/g, "")
    .replace(/\bD[Rr]\.(?= [A-Z])/g, "Doctor")
    .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, "Mister")
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, "Miss")
    .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, "Mrs")
    .replace(/\b(Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.(?=\s+\d{1,2}\b)/g, (_, m) => MONTH_ABBR[m] || m)
    .replace(/\betc\.(?! [A-Z])/gi, "etc")
    .replace(/\b(y)eah?\b/gi, "$1e'a")
    .replace(/\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, split_num)
    .replace(/(?<=\d),(?=\d)/g, "")
    .replace(/[$£]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$£]\d+\.\d\d?\b/gi, flip_money)
    .replace(/\d*\.\d+/g, point_num)
    .replace(/(?<=\d)-(?=\d)/g, " to ")
    .replace(/(?<=\d)S/g, " S")
    .replace(/(?<=[BCDFGHJ-NP-TV-Z])'?s\b/g, "'S")
    .replace(/(?<=X')S\b/g, "s")
    .replace(/(?:[A-Za-z]\.){2,} [a-z]/g, (m) => m.replace(/\./g, "-"))
    .replace(/(?<=[A-Z])\.(?=[A-Z])/gi, "-")
    .trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PUNCTUATION = ';:,.!?¡¿—…"«»“”(){}[]';
const PUNCTUATION_PATTERN = new RegExp(`(\\s*[${escapeRegExp(PUNCTUATION)}]+\\s*)+`, "g");

async function espeakRaw(text, lang) {
  return (await espeakng(text, lang)).join(" ");
}

/**
 * @param {string} text
 * @param {"a"|"b"} language "a" = American English, "b" = British English
 */
export async function phonemize(text, language = "a", norm = true) {
  if (norm) text = normalize_text(text);
  const sections = split(text, PUNCTUATION_PATTERN);
  const british = language === "b";
  const lang = british ? "en" : "en-us";

  let useMisaki = true;
  try {
    await loadLexicon(language);
  } catch {
    useMisaki = false;
  }

  const ps = (
    await Promise.all(
      sections.map(async ({ match, text: seg }) => {
        if (match) return seg;
        if (useMisaki) return phonemizeClause(seg, language, espeakRaw);
        return espeakToMisaki(await espeakRaw(seg, lang), british);
      }),
    )
  ).join("");

  let processed = ps
    .replace(/kəkˈoːɹoʊ/g, "kˈOkəɹO")
    .replace(/kəkˈɔːɹəʊ/g, "kˈQkəɹQ")
    .replace(/ʲ/g, "j")
    .replace(/r/g, "ɹ")
    .replace(/x/g, "k")
    .replace(/ɬ/g, "l")
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z");
  if (language === "a") processed = processed.replace(/(?<=nˈIn)ti(?!ː)/g, "di");
  return processed.trim();
}

function postProcessPhonemes(ps, language) {
  let processed = ps
    .replace(/kəkˈoːɹoʊ/g, "kˈOkəɹO")
    .replace(/kəkˈɔːɹəʊ/g, "kˈQkəɹQ")
    .replace(/ʲ/g, "j")
    .replace(/r/g, "ɹ")
    .replace(/x/g, "k")
    .replace(/ɬ/g, "l")
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z");
  if (language === "a") processed = processed.replace(/(?<=nˈIn)ti(?!ː)/g, "di");
  return processed;
}

const RAW_SCAN_RE =
  /[$£]\d[\d,]*(?:\.\d+)?|\b(?:Dr|Mr|Mrs|Ms|Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.|[A-Za-z0-9]+(?:['’.:-][A-Za-z0-9]+)*|[;:,.!?¡¿—…"«»“”(){}\[\]]+/g;

/**
 * Phonemize raw chunk text while returning character-exact word spans in the original chunk string.
 * Applies citation/URL skipping cleanly without shifting DOM character offsets.
 * @param {string} text
 * @param {"a"|"b"} language
 * @param {{skipCitations?: boolean}} [opts]
 * @returns {Promise<{phonemes: string, wordSpans: {charStart:number, charEnd:number, psStart:number, psEnd:number}[]}>}
 */
export async function phonemizeWithWords(text, language = "a", { skipCitations = true } = {}) {
  const edits = cleanSpeechSpans(text, { skipCitations });
  const entries = [];

  const scanSlice = (from, to) => {
    const sub = text.slice(from, to);
    RAW_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = RAW_SCAN_RE.exec(sub)) !== null) {
      const tok = m[0];
      const charStart = from + m.index;
      const charEnd = charStart + tok.length;
      if (/^[;:,.!?¡¿—…"«»“”(){}\[\]]+$/.test(tok)) {
        // Preserve trailing space after punctuation for natural pauses
        const hasSpaceAfter = charEnd < to && /\s/.test(text[charEnd]);
        entries.push({ kind: "punct", text: tok + (hasSpaceAfter ? " " : ""), charStart, charEnd });
      } else {
        entries.push({ kind: "word", text: tok, charStart, charEnd });
      }
    }
  };

  let cursor = 0;
  for (const e of edits) {
    if (e.start > cursor) scanSlice(cursor, e.start);
    if (e.replace) {
      entries.push({ kind: "word", text: text.slice(e.start, e.end), spoken: e.replace, charStart: e.start, charEnd: e.end });
    }
    cursor = e.end;
  }
  if (cursor < text.length) scanSlice(cursor, text.length);

  // Normalize each word's spoken text cleanly (preserving context for Dr./Jan. before next word)
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind !== "word") continue;
    const raw = e.spoken ?? e.text;
    const nextWord = entries.slice(i + 1).find((x) => x.kind === "word")?.text || "";
    let norm = raw;
    if (/^D[Rr]\.$/.test(raw) && /^[A-Z]/.test(nextWord)) norm = "Doctor";
    else if (/^(?:Mr\.|MR\.)$/.test(raw)) norm = "Mister";
    else if (/^(?:Ms\.|MS\.)$/.test(raw)) norm = "Miss";
    else if (/^(?:Mrs\.|MRS\.)$/.test(raw)) norm = "Mrs";
    else if (/^(Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.$/.test(raw) && /^\d{1,2}\b/.test(nextWord)) {
      norm = MONTH_ABBR[raw.slice(0, -1)] || raw;
    } else {
      norm = normalize_text(raw);
    }
    e.spoken = norm;
  }

  // Ensure terminal punctuation closes prosody cleanly (matching toSpeechText behavior)
  if (entries.length > 0 && entries[entries.length - 1].kind === "word") {
    entries.push({ kind: "punct", text: ".", charStart: text.length, charEnd: text.length });
  }

  let useMisaki = true;
  try {
    await loadLexicon(language);
  } catch {
    useMisaki = false;
  }

  if (!useMisaki) {
    const fallbackPs = await phonemize(text, language, true);
    return { phonemes: fallbackPs, wordSpans: [] };
  }

  const { phonemes, wordSpans } = await phonemizeEntries(entries, language, espeakRaw);
  // Apply lightweight char-preserving replacements (length-safe so psStart/psEnd stay exact)
  const cleanPs = postProcessPhonemes(phonemes, language).trim();
  return { phonemes: cleanPs, wordSpans };
}
