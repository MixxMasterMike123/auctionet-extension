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
  FX_MIN: 3,            // houses for a foreign word to count as known
  FX_NEIGHBOUR_MIN: 50, // a lone fx word is not known if an sv distance-1 neighbour has this many uses
  FIX_MIN_COUNT: 50,    // one-click fix: suggestion needs at least this many uses…
  FIX_RATIO: 20,        // …and must be this many times more common than the flagged word
  MIN_LETTERS: 3,       // shorter tokens are never checked
  MIN_UNKNOWN_LETTERS: 4, // an unknown word must be at least this long to be flagged
  CODE_MAX_LETTERS: 4,  // ALL-CAPS tokens (or joined parts) this short are treated as codes
};

const LOWER_RE = /\p{Ll}/u;
const UPPER_RE = /\p{Lu}/u;
const LETTER_RE = /\p{L}/u;
const DIGIT_RE = /\p{N}/u;
const TOKEN_RE = /[\p{L}\p{N}]+(?:[-'’&.][\p{L}\p{N}]+)*\.?/gu;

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
  return { sv, fx, local, byLen, alphabet: [...alphabet], version: json.version || 0 };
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
// cataloguer's own spelling — so it is never checked.
function quotedRanges(text) {
  const ranges = [];
  const re = /["”“„«»]/g;
  let open = -1, m;
  while ((m = re.exec(text))) {
    if (open < 0) open = m.index;
    else { ranges.push([open, m.index]); open = -1; }
  }
  return ranges;
}

// Tokens with original form, case class, sentence-start flag and offset.
export function tokenize(text) {
  const tokens = [];
  const quotes = quotedRanges(text);
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0].replace(/\.$/, '');
    if (!raw) continue;
    const before = text.slice(0, m.index).replace(/\s+$/, '');
    // A new line (field or paragraph boundary) starts a sentence.
    // A single capital initial ("A. Morlon") does not end a sentence.
    const sentenceStart = before === '' || /\n[ \t]*$/.test(text.slice(0, m.index)) ||
      (/[.!?:]["”»)]?$/.test(before) && !/(^|[\s.])\p{Lu}\.$/u.test(before));
    const quoted = quotes.some(([a, b]) => m.index > a && m.index < b);
    tokens.push({ raw, word: raw.toLowerCase(), case: caseOf(raw), sentenceStart, quoted, index: m.index });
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

/**
 * Check one text. Returns flags:
 *   { word, correction, kind: 'spelling'|'check'|'formatting', reason, curated?, raw }
 * Options:
 *   artist      artist field (tokens inside it are names, never flagged)
 *   whitelist   Set of lowercase words confirmed correct (house override)
 *   rejected    Set of lowercase words confirmed wrong (always flagged)
 *   curated     Map lowercase misspelling → correction (always flagged)
 *   ltRejects   Set of lowercase words the confirmer (LanguageTool) rejected,
 *               or null if no confirmer result is available
 */
export function checkText(text, d, { artist = '', whitelist = new Set(), rejected = new Set(), curated = new Map(), ltRejects = null } = {}) {
  const T = THRESHOLDS;
  const tokens = tokenize(text || '');
  const artistLower = (artist || '').toLowerCase();
  const flags = [];
  const seen = new Set();

  // fx runs: a foreign word next to another foreign word is part of a foreign phrase.
  const fxFlags = tokens.map(t => isFxWord(d, t.word) && svHouses(d, t.word) < T.SV_MIN);
  const inFxRun = i => fxFlags[i] && ((i > 0 && fxFlags[i - 1]) || (i < tokens.length - 1 && fxFlags[i + 1]));

  const add = f => { if (!seen.has(f.word)) { seen.add(f.word); flags.push(f); } };
  const ltAgrees = w => ltRejects === null || ltRejects.has(w);

  // Decide one plain (non-glued) word. Returns a flag or null.
  const judge = (w, tok, i) => {
    if (letterCount(w) < T.MIN_LETTERS) return null;
    if (whitelist.has(w)) return null;
    if (rejected.has(w)) {
      const s = suggest(d, w, 1)[0];
      return { word: w, correction: s ? s.word : '', kind: 'spelling', reason: 'rejected', raw: tok.raw };
    }
    if (curated.has(w)) return { word: w, correction: curated.get(w), kind: 'spelling', reason: 'curated', curated: true, raw: tok.raw };
    if (artistLower && artistLower.includes(w)) return null;

    // ALL-CAPS words longer than a code are the object word of a Swedish
    // catalogue title (BYRÅ, STOLAR) — checked like ordinary words, not as names.
    const nameLike = (tok.case === 'title' && !tok.sentenceStart) || tok.case === 'mixed';

    if (isKnown(d, w, { fxRun: inFxRun(i) })) {
      // Step 6: shared typo that passes as known — needs LanguageTool agreement.
      if ([...w].length < 5 || nameLike || inFxRun(i) || ltRejects === null || !ltRejects.has(w)) return null;
      const nb = bestNeighbour1(d, w);
      if (!nb || nb.occ < T.NEIGHBOUR_RATIO * Math.max(svOcc(d, w), 1)) return null;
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

  tokens.forEach((tok, i) => {
    const w = tok.word;
    const letters = letterCount(w);
    if (letters === 0 || tok.quoted) return;

    // Step 1: codes / model numbers.
    if (tok.case === 'upper') {
      const parts = tok.raw.split(/[-'’&.]|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u).filter(p => LETTER_RE.test(p));
      if (parts.every(p => letterCount(p) <= T.CODE_MAX_LETTERS)) return;
    }

    const glued = /[-'’&.]/.test(w) || (DIGIT_RE.test(w) && LETTER_RE.test(w));
    if (!glued) { const f = judge(w, tok, i); if (f) add(f); return; }

    // Glued token: known as a whole?
    if (whitelist.has(w) || isKnown(d, w)) return;
    const parts = w.split(/[-'’&.]|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u).filter(p => letterCount(p) > 0);
    const wordParts = parts.filter(p => !DIGIT_RE.test(p));
    if (DIGIT_RE.test(w) && !wordParts.some(p => letterCount(p) >= 4)) return; // code-like (sb26sub, 18cm)
    const partFlags = wordParts.map(p => judge(p, { ...tok, raw: p, word: p }, i)).filter(Boolean);
    if (partFlags.length) { partFlags.forEach(add); return; }
    // Every part is fine. Only two shapes are a missing space: a dot between two
    // real words (slitage.ej, cm.Höjd — not abbreviations like e.Kr) and a word
    // run straight into a number (längd18). Hyphen/& joins are legitimate.
    const dotGlue = /\p{L}{2,}\.\p{L}{2,}/u.test(w) && !/[-'’&]/.test(w);
    const digitGlue = /^\p{L}{4,}\p{N}+$/u.test(w) || /^\p{N}+\p{L}{4,}$/u.test(w);
    if (dotGlue || digitGlue) {
      add({ word: w, correction: w.replace(/\./g, '. ').replace(/(\p{L})(\p{N})/u, '$1 $2').replace(/(\p{N})(\p{L})/u, '$1 $2'), kind: 'formatting', reason: 'glued', raw: tok.raw });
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
