// modules/consensus-spellcheck.js — Auctionet consensus-dictionary spellcheck.
//
// Pure ES module (no chrome.*): used by the publication scanner and by the
// offline replay in docs/consensus-dictionary/. Spec: docs/consensus-dictionary/BUILD-SPEC.md §3–4.
//
// Idea: a word that many auction houses use is a real word. The dictionary
// holds per-word counts from the public Auctionet API:
//   sv        { word: [occurrences, distinctHouses] }   Swedish-language houses
//   fx        { word: [occurrences, distinctHouses] }   non-Swedish houses
//   sas_local { word: lots }                            Stadsauktion's own lots

export const THRESHOLDS = {
  SV_MIN: 3,            // houses for an sv word to count as known
  LOCAL_MIN: 5,         // own-house lots for a local word to count as known
  NEIGHBOUR_RATIO: 20,  // a distance-1 sv neighbour this many times more common marks a likely typo
  TYPO_NEIGHBOUR_RATIO: 40, // step 6: a word many houses use is still a typo if a neighbour is this much more common.
                            // On 480 000 lots real typos sit at 48–24 000×; valid rare words at 21–26× (randskrift, pendyl).
  FX_MIN: 3,            // houses for a foreign word to count as known
  FX_NEIGHBOUR_MIN: 50, // a lone fx word is not known if an sv distance-1 neighbour has this many uses
  FIX_MIN_COUNT: 50,    // one-click fix: suggestion needs at least this many uses…
  FIX_RATIO: 20,        // …and must be this many times more common than the flagged word
  MIN_LETTERS: 3,       // shorter tokens are never checked
  MIN_UNKNOWN_LETTERS: 4, // an unknown word must be at least this long to be flagged
  CODE_MAX_LETTERS: 4,  // ALL-CAPS tokens (or joined parts) this short are treated as codes
  GENERIC_PAIR_HOUSES: 20, // log-only särskrivning: the joined word must be this widespread
};

// ─── Särskrivning (split compounds) ─────────────────────────────────────────
// Two known words written apart where Swedish writes one ("vit guld" →
// vitguld). Each half passes on its own, so pairs get their own step. Only
// these exact pairs are flagged; "sterling" alone stays fine (English text,
// "sterling, 925"). Shipped in the dictionary JSON as `compounds` (the Worker's
// compile copies this list); a served list with a higher version wins.
export const COMPOUNDS = {
  version: 2,
  pairs: {
    // metals
    'vit guld': 'vitguld', 'gul guld': 'gulguld', 'röd guld': 'rödguld', 'rosé guld': 'roséguld',
    'sterling silver': 'sterlingsilver', 'ny silver': 'nysilver',
    // materials
    'berg kristall': 'bergkristall', 'sötvattens pärla': 'sötvattenspärla', 'pärle mor': 'pärlemor',
    'valnöts fanér': 'valnötsfanér', 'mahogny fanér': 'mahognyfanér',
    // from the generic log (v2, 2026-12-13): house style is the compound
    'kaffe koppar': 'kaffekoppar', 'total vikt': 'totalvikt', 'total längd': 'totallängd',
  },
};
// "vit och rödguld" → "vit- och rödguld": the shared ending needs a hyphen.
const GOLD_COLOURS = new Set(['vit', 'gul', 'röd', 'rosé']);

// The pair list to use: a served one (dictionary JSON `compounds`, or the
// edit page's stored copy) wins when its version is higher than the bundled
// list. Keys are NFC lowercase, like token words.
export function compoundList(served) {
  const list = served && served.pairs && typeof served.pairs === 'object' && (served.version || 0) > COMPOUNDS.version ? served : COMPOUNDS;
  const map = new Map(Object.entries(list.pairs).map(([p, c]) => [String(p).normalize('NFC').toLowerCase(), String(c).normalize('NFC').toLowerCase()]));
  return { version: list.version, map };
}

// Bump when a change here can make an existing flag disappear: the scanner
// does not count spelling issues as fixed across a version change.
export const CHECK_VERSION = 3; // 3: step 6 needs a 40× neighbour (was 20×)

const LOWER_RE = /\p{Ll}/u;
const UPPER_RE = /\p{Lu}/u;
const LETTER_RE = /\p{L}/u;
const DIGIT_RE = /\p{N}/u;
// Combining marks (\p{M}) belong to the word: decomposed text writes "é" as
// e + U+0301. Token words are NFC; offsets and `raw` stay in the caller's string.
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:[-'’&.][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*\.?/gu;

// ─── Dictionary ─────────────────────────────────────────────────────────────

// Build lookup structures once per load. `excludeLocal` (optional
// { word: lots }) is subtracted from sas_local — the replay uses it to remove
// the fixture's own lots from the evidence (contamination).
export function buildDictionary(json, { excludeLocal = null } = {}) {
  const sv = new Map(Object.entries(json.sv || {}));
  const fx = new Map(Object.entries(json.fx || {}));
  const local = new Map();
  for (const [w, n] of Object.entries(json.sas_local || {})) {
    const left = n - ((excludeLocal && excludeLocal[w]) || 0);
    if (left > 0) local.set(w, left);
  }
  // Suggestion pool: solid sv words only, bucketed by length.
  const byLen = new Map();
  const alphabet = new Set();
  for (const [w, [occ, houses]] of sv) {
    for (const ch of w) alphabet.add(ch);
    if (houses < THRESHOLDS.SV_MIN || !LETTER_RE.test(w) || DIGIT_RE.test(w)) continue;
    const L = [...w].length;
    if (!byLen.has(L)) byLen.set(L, []);
    byLen.get(L).push([w, occ]);
  }
  for (const ch of [...alphabet]) if (!LETTER_RE.test(ch)) alphabet.delete(ch);
  const list = compoundList(json.compounds);
  return { sv, fx, local, byLen, alphabet: [...alphabet], compounds: list.map, compoundsVersion: list.version, version: json.version || 0 };
}

const svOcc = (d, w) => (d.sv.get(w) || [0, 0])[0];
const svHouses = (d, w) => (d.sv.get(w) || [0, 0])[1];

// ─── Edit distance ──────────────────────────────────────────────────────────

// Optimal-string-alignment Damerau-Levenshtein with an early-exit cap.
export function damerau(a, b, max = Infinity) {
  const A = [...a], B = [...b];
  const m = A.length, n = B.length;
  if (Math.abs(m - n) > max) return max + 1;
  let prev2 = null, prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = A[i - 1] === B[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && A[i - 1] === B[j - 2] && A[i - 2] === B[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[n];
}

// All strings at distance 1 (delete, transpose, replace, insert).
function edits1(word, alphabet) {
  const w = [...word], out = new Set();
  for (let i = 0; i <= w.length; i++) {
    if (i < w.length) out.add([...w.slice(0, i), ...w.slice(i + 1)].join(''));
    if (i < w.length - 1) out.add([...w.slice(0, i), w[i + 1], w[i], ...w.slice(i + 2)].join(''));
    for (const c of alphabet) {
      if (i < w.length && c !== w[i]) out.add([...w.slice(0, i), c, ...w.slice(i + 1)].join(''));
      out.add([...w.slice(0, i), c, ...w.slice(i)].join(''));
    }
  }
  out.delete(word);
  return out;
}

// Most common solid sv word at distance 1, or null.
function bestNeighbour1(d, word) {
  let best = null;
  for (const e of edits1(word, d.alphabet)) {
    const v = d.sv.get(e);
    if (!v || v[1] < THRESHOLDS.SV_MIN) continue;
    if (!best || v[0] > best.occ) best = { word: e, occ: v[0], dist: 1 };
  }
  return best;
}

// Ranked suggestions (distance ≤ 2, then by frequency).
export function suggest(d, word, limit = 3) {
  const out = [];
  for (const e of edits1(word, d.alphabet)) {
    const v = d.sv.get(e);
    if (v && v[1] >= THRESHOLDS.SV_MIN) out.push({ word: e, occ: v[0], dist: 1 });
  }
  if (out.length === 0) {
    const L = [...word].length;
    for (let len = L - 2; len <= L + 2; len++) {
      for (const [w, occ] of d.byLen.get(len) || []) {
        if (damerau(word, w, 2) <= 2) out.push({ word: w, occ, dist: 2 });
      }
    }
  }
  out.sort((a, b) => a.dist - b.dist || b.occ - a.occ);
  return out.slice(0, limit);
}

// ─── Tokenizer ──────────────────────────────────────────────────────────────

function caseOf(raw) {
  const letters = [...raw].filter(c => LETTER_RE.test(c));
  if (!letters.length) return 'none';
  if (letters.every(c => !LOWER_RE.test(c))) return letters.length === 1 ? 'title' : 'upper';
  if (letters.every(c => !UPPER_RE.test(c))) return 'lower';
  if (UPPER_RE.test(letters[0]) && letters.slice(1).every(c => !UPPER_RE.test(c))) return 'title';
  return 'mixed';
}

// Character ranges inside quotation marks ("…", ”…”, “…”, «…», „…“). Quoted
// text is verbatim (titles, inscriptions, foreign book names) — not the
// cataloguer's own spelling — so it is never checked. A stray mark must not
// hide the rest of the text, so:
//   - " or ” right after a digit never opens a quotation: it is an inch mark
//     (10" i diameter). It can still close one ("K&L 835", "Ariel 12-85");
//   - a quotation never spans a line break (a new field or paragraph);
//   - a quotation is at most QUOTE_MAX characters. A mark further away than
//     that from the open one closes nothing: it opens anew if a word follows.
//     (Real inscriptions run past 80 characters: "År 1899 den 20 Dec. blef …".)
const QUOTE_MAX = 120;
export function quotedRanges(text) {
  const ranges = [];
  const re = /["”“„«»\n]/g;
  let open = -1, m;
  while ((m = re.exec(text))) {
    const i = m.index, ch = m[0];
    if (ch === '\n') { open = -1; continue; }
    if (open < 0 && (ch === '"' || ch === '”') && i > 0 && DIGIT_RE.test(text[i - 1])) continue;
    if (open < 0) open = i;
    else if (i - open > QUOTE_MAX) open = /[\p{L}\p{N}]/u.test(text[i + 1] || '') ? i : -1;
    else { ranges.push([open, i]); open = -1; }
  }
  return ranges;
}

// Tokens with original form, case class, sentence-start flag and offset.
// `raw`, `index` and `end` refer to `text` exactly as given; `word` is NFC
// lowercase. `dot`: the token was followed by a full stop (respt., ungf.).
export function tokenize(text) {
  const tokens = [];
  const quotes = quotedRanges(text);
  // Linear: only the text since the previous token is looked at (plus that
  // token and the character before it, for "cm. Höjd" and "A. Morlon").
  let prevStart = -1, prevEnd = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0].replace(/\.$/, '');
    const gap = text.slice(prevEnd, m.index);
    const before = (prevStart < 0 ? gap : text.slice(Math.max(0, prevStart - 1), m.index)).trimEnd();
    prevStart = m.index; prevEnd = m.index + m[0].length;
    if (!raw) continue;
    // A new line (field or paragraph boundary) starts a sentence.
    // A single capital initial ("A. Morlon") does not end a sentence.
    const nl = gap.lastIndexOf('\n');
    const sentenceStart = before === '' || (nl >= 0 && /^[ \t]*$/.test(gap.slice(nl + 1))) ||
      (/[.!?:]["”»)]?$/.test(before) && !/(^|[\s.])\p{Lu}\.$/u.test(before));
    const quoted = quotes.some(([a, b]) => m.index > a && m.index < b);
    tokens.push({ raw, word: raw.normalize('NFC').toLowerCase(), case: caseOf(raw), sentenceStart, quoted, index: m.index, end: m.index + raw.length, dot: m[0].length > raw.length });
  }
  return tokens;
}

const letterCount = s => [...s].filter(c => LETTER_RE.test(c)).length;

// ─── Known predicate (spec §4 step 5) — also used by the compile sanity check ──

export function isKnown(d, w, { fxRun = false } = {}) {
  const T = THRESHOLDS;
  if (svHouses(d, w) >= T.SV_MIN) return true;
  const lots = d.local.get(w) || 0;
  if (lots >= T.LOCAL_MIN) {
    const nb = bestNeighbour1(d, w);
    const own = Math.max(lots, svOcc(d, w), 1);
    if (!nb || nb.occ < T.NEIGHBOUR_RATIO * own) return true;
  }
  const fx = d.fx.get(w);
  if (fx && fx[1] >= T.FX_MIN) {
    if (fxRun) return true;
    const nb = bestNeighbour1(d, w);
    if (!nb || nb.occ < T.FX_NEIGHBOUR_MIN) return true;
  }
  return false;
}

const isFxWord = (d, w) => { const v = d.fx.get(w); return !!v && v[1] >= THRESHOLDS.FX_MIN; };

// Swedish compound made of two solid sv words (optionally with a linking -s-),
// e.g. kast+mynt, års+fågel, rut+slipat. Rejected when a common word is one
// edit away, so knivarm (→ knivar) and innediameter (→ innerdiameter) still flag.
export function isCompound(d, w) {
  const T = THRESHOLDS;
  // Parts need less evidence than whole words (the neighbour guard below
  // protects real typos): 2 Swedish houses, or a known foreign word (hard+cover).
  const solid = p => [...p].length >= 3 && (svHouses(d, p) >= 2 || isFxWord(d, p));
  const chars = [...w];
  let ok = false;
  // A Swedish compound's first part may drop its final -a/-e (klock(a)+ask,
  // låd(a)+hållare, pojk(e)+…) or add a linking -s (bestick+s+…).
  const head_ok = h => solid(h) || solid(h + 'a') || solid(h + 'e') || (h.endsWith('s') && solid(h.slice(0, -1)));
  for (let i = 3; i <= chars.length - 3 && !ok; i++) {
    const head = chars.slice(0, i).join(''), tail = chars.slice(i).join('');
    if (head_ok(head) && solid(tail)) ok = true;
  }
  if (!ok) return false;
  const nb = bestNeighbour1(d, w);
  return !nb || nb.occ < T.NEIGHBOUR_RATIO;
}

// ─── Main check ─────────────────────────────────────────────────────────────

// Two neighbouring tokens with nothing but spaces between them: no punctuation,
// no line break (a new field or paragraph), no quotation.
const PLAIN_WORD_RE = /^\p{L}+$/u;
function adjacent(text, a, b) {
  return !a.quoted && !b.quoted && PLAIN_WORD_RE.test(a.word) && PLAIN_WORD_RE.test(b.word)
    && /^[ \t ]+$/.test(text.slice(a.end, b.index));
}
const oneSpace = s => s.replace(/\s+/g, ' ');

// Step 0 (spec: särskrivning). Runs before the single-word pass, because each
// half of "vit guld" is a known word and would otherwise never be looked at.
// Returns flags plus the token indexes they cover (skipped by the word pass).
// Each flag carries `start`/`end`: offsets into `text` of the exact words as
// written (two spaces, a tab or a no-break space included); `raw` is that text
// with its spaces collapsed, `word` the lowercase key (also the whitelist key).
// `pairLog` (optional array) collects log-only generic hits: any pair whose
// joined form is common in Swedish houses. They are measured, never shown.
export function checkPairs(text, tokens, d, { whitelist = new Set(), pairLog = null } = {}) {
  const flags = [], used = new Set();
  // Inside a phrase approved as written ("vit och röd guld"): its inner pairs
  // ("röd guld") are approved with it. The words themselves are still judged.
  const approved = new Set();
  const compounds = d.compounds || new Map();
  const flag = (word, correction, rule, from, to) => flags.push({
    word, correction, kind: 'spelling', reason: rule === 'compound_hyphen' ? 'compound-hyphen' : 'split-compound', rule,
    raw: oneSpace(text.slice(from.index, to.end)), start: from.index, end: to.end,
  });
  for (let i = 0; i < tokens.length - 1; i++) {
    if (used.has(i) || approved.has(i)) continue;
    const a = tokens[i], b = tokens[i + 1];
    if (!adjacent(text, a, b)) continue;

    // "vit och röd guld" → "vit- och rödguld": both mistakes, one fix.
    const c = tokens[i + 2], e = tokens[i + 3];
    if (GOLD_COLOURS.has(a.word) && b.word === 'och' && c && e && GOLD_COLOURS.has(c.word) && e.word === 'guld'
        && adjacent(text, b, c) && adjacent(text, c, e)) {
      const word = `${a.word} och ${c.word} guld`;
      if (!whitelist.has(word)) {
        flag(word, `${a.word}- och ${c.word}guld`, 'split_compound', a, e);
        for (let k = i; k <= i + 3; k++) used.add(k);
      } else {
        approved.add(i + 1); approved.add(i + 2);
      }
      continue;
    }

    // "vit och rödguld" → "vit- och rödguld"
    if (GOLD_COLOURS.has(a.word) && b.word === 'och' && c && adjacent(text, b, c)
        && c.word.endsWith('guld') && GOLD_COLOURS.has(c.word.slice(0, -4))) {
      const word = `${a.word} och ${c.word}`;
      if (!whitelist.has(word)) {
        flag(word, `${a.word}- och ${c.word}`, 'compound_hyphen', a, c);
        used.add(i); used.add(i + 1); used.add(i + 2);
      } else {
        approved.add(i + 1);
      }
      continue;
    }

    const pair = `${a.word} ${b.word}`;
    if (compounds.has(pair)) {
      if (!whitelist.has(pair)) {
        flag(pair, compounds.get(pair), 'split_compound', a, b);
        used.add(i); used.add(i + 1);
      }
      continue;
    }
    if (pairLog && [...a.word].length >= 2 && [...b.word].length >= 3 && !whitelist.has(pair)) {
      const joined = a.word + b.word;
      if (svHouses(d, joined) >= THRESHOLDS.GENERIC_PAIR_HOUSES) pairLog.push({ pair, candidate: joined, raw: oneSpace(text.slice(a.index, b.end)) });
    }
  }
  return { flags, used };
}

/**
 * Check one text. Returns flags:
 *   { word, correction, kind: 'spelling'|'check'|'formatting', reason, curated?, rule?, raw, start?, end? }
 * `rule` marks the pair rules ('split_compound', 'compound_hyphen'); their
 * `word` is the pair as written apart, lowercase ("vit guld"), and
 * `start`/`end` locate the exact words in `text` (see checkPairs).
 * Options:
 *   artist      artist field (tokens inside it are names, never flagged)
 *   whitelist   Set of lowercase words (and pairs) confirmed correct (house override)
 *   rejected    Set of lowercase words confirmed wrong (always flagged)
 *   curated     Map lowercase misspelling → correction (always flagged). A key
 *               ending in a full stop ("respt.") matches the word followed by one.
 *   ltRejects   Set of lowercase words the confirmer (LanguageTool) rejected,
 *               or null if no confirmer result is available
 *   pairLog     array to collect log-only generic särskrivning hits (see checkPairs)
 * Text in decomposed form (e + U+0301) is read as NFC; `raw` and the pair
 * offsets still refer to `text` as given.
 */
export function checkText(text, d, { artist = '', whitelist = new Set(), rejected = new Set(), curated = new Map(), ltRejects = null, pairLog = null } = {}) {
  const T = THRESHOLDS;
  text = text || '';
  const tokens = tokenize(text);
  const artistLower = (artist || '').normalize('NFC').toLowerCase();
  const flags = [];
  const seen = new Set();

  // fx runs: a foreign word next to another foreign word is part of a foreign phrase.
  const fxFlags = tokens.map(t => isFxWord(d, t.word) && svHouses(d, t.word) < T.SV_MIN);
  const inFxRun = i => fxFlags[i] && ((i > 0 && fxFlags[i - 1]) || (i < tokens.length - 1 && fxFlags[i + 1]));

  const add = f => { if (!seen.has(f.word)) { seen.add(f.word); flags.push(f); } };
  const ltAgrees = w => ltRejects === null || ltRejects.has(w);
  // The curated key for a word: "respt." only when the text has the stop.
  const curatedKey = (w, tok) => curated.has(w) ? w : tok.dot && curated.has(w + '.') ? w + '.' : null;

  // Decide one plain (non-glued) word. Returns a flag or null.
  const judge = (w, tok, i) => {
    if (letterCount(w) < T.MIN_LETTERS) return null;
    if (whitelist.has(w)) return null;
    if (rejected.has(w)) {
      const s = suggest(d, w, 1)[0];
      return { word: w, correction: s ? s.word : '', kind: 'spelling', reason: 'rejected', raw: tok.raw };
    }
    const ck = curatedKey(w, tok);
    if (ck) return { word: ck, correction: curated.get(ck), kind: 'spelling', reason: 'curated', curated: true, raw: ck === w ? tok.raw : tok.raw + '.' };
    if (artistLower && artistLower.includes(w)) return null;

    // ALL-CAPS words longer than a code are the object word of a Swedish
    // catalogue title (BYRÅ, STOLAR) — checked like ordinary words, not as names.
    const nameLike = (tok.case === 'title' && !tok.sentenceStart) || tok.case === 'mixed';

    if (isKnown(d, w, { fxRun: inFxRun(i) })) {
      // Step 6: shared typo that passes as known — needs LanguageTool agreement.
      if ([...w].length < 5 || nameLike || inFxRun(i) || ltRejects === null || !ltRejects.has(w)) return null;
      const nb = bestNeighbour1(d, w);
      if (!nb || nb.occ < T.TYPO_NEIGHBOUR_RATIO * Math.max(svOcc(d, w), 1)) return null;
      return { word: w, correction: nb.word, kind: fixKind(d, w, nb), reason: 'typo-neighbour', raw: tok.raw };
    }

    // Step 7: unknown to the corpus. Flag only if the confirmer agrees — the
    // corpus knows auction vocabulary, LanguageTool knows general Swedish;
    // a word one of them accepts is not reported.
    if (!ltAgrees(w)) return null;
    if ([...w].length < T.MIN_UNKNOWN_LETTERS) return null; // won, ami, fils — too short to judge
    if (isCompound(d, w)) return null;
    const sugg = suggest(d, w, 1)[0] || null;
    if (nameLike) {
      // Mid-sentence capitals are almost always names/brands. Only a long word
      // one edit from a common word with the same start is a probable misspelt
      // name (Uppslala→uppsala, Orammad→oramad) — and only as 'check'.
      const strong = sugg && sugg.dist === 1 && [...w].length >= 6 && sugg.occ >= T.FIX_MIN_COUNT && w.slice(0, 2) === sugg.word.slice(0, 2);
      return strong ? { word: w, correction: sugg.word, kind: 'check', reason: 'unknown-name', raw: tok.raw } : null;
    }
    return { word: w, correction: sugg ? sugg.word : '', kind: sugg ? fixKind(d, w, sugg) : 'check', reason: 'unknown', raw: tok.raw };
  };

  // Step 0: pairs first (särskrivning, missing hyphen).
  const pairs = checkPairs(text, tokens, d, { whitelist, pairLog });
  pairs.flags.forEach(add);

  tokens.forEach((tok, i) => {
    const w = tok.word;
    const letters = letterCount(w);
    if (letters === 0 || tok.quoted || pairs.used.has(i)) return;

    // Step 1: codes / model numbers. The curated and rejected lists are asked
    // first: a listed misspelling is still one in capitals (BYRÄ, HOJD).
    if (tok.case === 'upper') {
      const parts = tok.raw.split(/[-'’&.]|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u).filter(p => LETTER_RE.test(p));
      if (parts.every(p => letterCount(p) <= T.CODE_MAX_LETTERS)) {
        if (rejected.has(w) || curatedKey(w, tok)) { const f = judge(w, tok, i); if (f) add(f); }
        return;
      }
    }

    const glued = /[-'’&.]/.test(w) || (DIGIT_RE.test(w) && LETTER_RE.test(w));
    if (!glued) { const f = judge(w, tok, i); if (f) add(f); return; }

    // Glued token: known as a whole? A word run straight into a number
    // (längd18) is a missing space however many houses write it.
    const digitGlue = /^\p{L}{4,}\p{N}+$/u.test(w) || /^\p{N}+\p{L}{4,}$/u.test(w);
    if (whitelist.has(w) || (!digitGlue && isKnown(d, w))) return;
    const parts = w.split(/[-'’&.]|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u).filter(p => letterCount(p) > 0);
    const wordParts = parts.filter(p => !DIGIT_RE.test(p));
    if (DIGIT_RE.test(w) && !wordParts.some(p => letterCount(p) >= 4)) return; // code-like (sb26sub, 18cm)
    const partFlags = wordParts.map(p => judge(p, { ...tok, raw: p, word: p, dot: false }, i)).filter(Boolean);
    if (partFlags.length) { partFlags.forEach(add); return; }
    // Every part is fine. Only two shapes are a missing space: a dot between two
    // real words (slitage.ej, cm.Höjd — not abbreviations like e.Kr) and a word
    // run straight into a number (längd18). Hyphen/& joins are legitimate.
    const dotGlue = /\p{L}{2,}\.\p{L}{2,}/u.test(w) && !/[-'’&]/.test(w);
    if (dotGlue || digitGlue) {
      // Built from the token as written, so "cm.Bredd" → "cm. Bredd" keeps its
      // capital; a century runs on with a hyphen ("1800talet" → "1800-talet").
      // NFC like `w`: a decomposed accent (e + U+0301) must not sit between
      // the letter and the number the space goes between.
      const raw = tok.raw, cased = raw.normalize('NFC');
      const correction = /^\p{N}+tal/u.test(w) ? cased.replace(/^(\p{N}+)/u, '$1-')
        : cased.replace(/\./g, '. ').replace(/(\p{L})(\p{N})/u, '$1 $2').replace(/(\p{N})(\p{L})/u, '$1 $2');
      add({ word: w, correction, kind: 'formatting', reason: 'glued', raw });
    }
  });

  return flags;
}

// One-click fix only when the suggestion is clearly the intended word.
function fixKind(d, w, s) {
  const T = THRESHOLDS;
  const own = Math.max(svOcc(d, w), d.local.get(w) || 0, 1);
  return s.dist === 1 && s.occ >= T.FIX_MIN_COUNT && s.occ >= T.FIX_RATIO * own ? 'spelling' : 'check';
}

// ─── Text to check ──────────────────────────────────────────────────────────
// An item's fields (title, description, condition) as the one text checkText
// reads: tags out, spaces and tabs collapsed, line breaks kept, one field per
// line so each field starts a sentence. Identical to the clean step in the
// publication scanner's consensusSpellcheck (publication-scanner-bg.js); the
// Worker's published-lots scan (workers/spellcheck/src/published.js) uses it
// so both check exactly the same text.
export function joinCheckFields(fields) {
  return (fields || [])
    .filter(Boolean)
    .map(f => String(f).replace(/<[^>]*>/g, ' ').replace(/[ \t\r]+/g, ' ').replace(/ *\n */g, '\n').trim())
    .filter(Boolean)
    .join('\n');
}
