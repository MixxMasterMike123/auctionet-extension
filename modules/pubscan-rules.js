// modules/pubscan-rules.js — Publiceringskontroll rules, severity and priority.
//
// Pure ES module (no chrome.*), shared by the background scanner
// (publication-scanner-bg.js) and the dashboard card (modules/pubscan-card.js)
// so both agree on what an issue is, how bad it is and when an item is done.
// Spec: PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md §1.2 and §2.
//
// Levels:  block — should not be published as it is (red)
//          fix   — should be improved before publishing (amber)
//          info  — nice to have; never stops an item from counting as done
//
// evaluateItem() records every rule at the FULL house standard. What actually
// blocks "Klar" is decided later by the shared rule level (levelIssues), so the
// bar can be raised for every machine at once, without a rescan or a release.
//
// Two queues (decision 2026-12-12, after the first live run: 48 of 55 items had
// a photo warning and buried the text problems):
//   text  — spelling, gold weight, description, title, artist: the reviewer's job.
//   photo — image counts and "photograph the stamp": the photographer's Fotokö.

export const HIGH_VALUE = 3000; // SEK
export const TOP_VALUE = 10000; // SEK — where new rules start before the bar is lowered
export const MID_VALUE = 1000;
export const LEVEL_WEIGHT = { block: 100, fix: 10, info: 1 };
export const LEVEL_ORDER = { block: 0, fix: 1, info: 2 };

// ─── Rule levels (decision 2026-12-12) ──────────────────────────────────────
// Start with what nobody can argue with, raise the bar step by step. The level
// is one shared setting in the Worker (GET /config → { ruleLevel }); every
// machine follows it. Rules not active yet are still shown quietly as tips and
// measured (measureTags), so each step can be argued with the house's own data.
//
//   level  blocks "Klar"                                  move on when
//   1      red spelling · published with errors            3–4 weeks cleared daily, spelling false alarms < 20 %
//   2      + gold without weight                           the valuers agree the weight rule
//   3      + short description from 10 000 kr              a written description standard is agreed
//   4      + photos from 10 000 kr with 3 or fewer         the photo routine and capacity are in place
//   5      thresholds lowered to 3 000 kr                  the earlier levels run without friction
export const RULE_LEVELS = [null,
  'Stavfel och publicerade med fel',
  'Guld utan vikt',
  'Kort beskrivning från 10 000 kr',
  'Bilder från 10 000 kr (högst 3 bilder)',
  'Gränserna sänks till 3 000 kr',
];
export const DEFAULT_RULE_LEVEL = 1;
export const clampLevel = v => Math.min(5, Math.max(1, Math.round(Number(v)) || DEFAULT_RULE_LEVEL));
export const valueBar = level => (level >= 5 ? HIGH_VALUE : TOP_VALUE);
const MAX_FEW_IMAGES = 3;

// Which queue an issue belongs to. stamp_photo was kind 'jewellery' before
// 2026-12-12, so cached scans are matched by id too.
export const isPhotoIssue = i => i.kind === 'images' || i.id === 'stamp_photo';

// Gold that should carry its weight (watches excluded: the case weight is not the point).
function goldIn(title, category, kind) {
  return GOLD_RE.test(`${title} ${category || ''}`) || ((kind === 'jewellery' || kind === 'coins') && GOLD_WORD_RE.test(title));
}
export function isGoldItem(title, category) {
  const t = String(title || '').replace(/^\d+\.\s*/, '');
  const kind = itemKind(t, category);
  return kind !== 'watch' && goldIn(t, category, kind);
}
export const textIssues = issues => issues.filter(i => !isPhotoIssue(i));
export const photoIssues = issues => issues.filter(isPhotoIssue);

const MIN_DESC = 40, MIN_TITLE = 15, MIN_COND = 15, CONTEXT_CHARS = 42;
const GOLD_RE = /\b(?:8|9|14|18|20|21|22|23|24)\s*k\b|\b(?:585|750)\b/i;
const GOLD_WORD_RE = /\bguld\b/i;
const WEIGHT_RE = /\d+(?:[,.]\d+)?\s*(?:g|gram)\b/i;
const STAMP_RE = /stämpl|stpl|\bmärkt/i;
const LOT_RE = /\b(\d+)\s*st\b\.?/i;
const VAGUE = ['bruksslitage', 'normalt slitage', 'vanligt slitage', 'åldersslitage', 'slitage förekommer'];

// ─── What kind of object is it? ─────────────────────────────────────────────
// Swedish catalogue titles start with the object word in capitals
// ("RING, 18k guld, …"); Auctionet's category name is used when present.
const KIND_PATTERNS = [
  ['coins', /\b(?:\w*mynt|myntset|sedlar|sedel|medalj(?:er)?|jeton|dukat(?:er)?|riksdaler)\b/i],
  ['stamps', /\bfrimärk\w*/i],
  ['watch', /\b(?:\w*armbandsur|fickur|damur|herrur|klocka)\b/i],
  ['jewellery', /\b(?:ring|ringar|klackring|armband|armring|halsband|collier|halskedja|kedja|hänge|hängen|brosch|örhängen?|berlock(?:er)?|manschettknappar|smycke(?:n)?|slipsnål|kråsnål|dräktsmycke|pärlhalsband)\b/i],
];

export function itemKind(title, category) {
  const head = String(title || '').split(',')[0];
  for (const [kind, re] of KIND_PATTERNS) if (re.test(head) || re.test(category || '')) return kind;
  return 'other';
}

// ─── Spelling issue with its sentence ───────────────────────────────────────
const FIELD_NAMES = ['title', 'description', 'condition'];
const cleanField = f => String(f || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Keep the writing's case: "KOMPOSTION" → "KOMPOSITION", "Kompostion" → "Komposition".
export function matchCase(found, replacement) {
  const f = String(found || ''), r = String(replacement || '');
  if (f.length > 1 && f === f.toUpperCase() && f !== f.toLowerCase()) return r.toUpperCase();
  if (f[0] && f[0] === f[0].toUpperCase() && f[0] !== f[0].toLowerCase()) return r.charAt(0).toUpperCase() + r.slice(1);
  return r;
}

// Where the word sits: { field, before, word, after, cutBefore, cutAfter }.
export function wordContext(fields, word) {
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${escapeRe(word)})(?=$|[^\\p{L}\\p{N}])`, 'iu');
  for (let i = 0; i < fields.length; i++) {
    const f = cleanField(fields[i]);
    const m = f && re.exec(f);
    if (!m) continue;
    const start = m.index + m[1].length, end = start + m[2].length;
    const cutBefore = start > CONTEXT_CHARS, cutAfter = end + CONTEXT_CHARS < f.length;
    let before = f.slice(Math.max(0, start - CONTEXT_CHARS), start);
    let after = f.slice(end, end + CONTEXT_CHARS);
    if (cutBefore) before = before.replace(/^\S*\s/, '');   // start on a whole word
    if (cutAfter) after = after.replace(/\s\S*$/, '');      // end on a whole word
    return { field: FIELD_NAMES[i], before, word: f.slice(start, end), after, cutBefore, cutAfter };
  }
  return null;
}

// One consensus-chain flag → one issue. Red "Stavfel" (and missing spaces)
// block; grey "Kontrollera" is info and never blocks (decision 2026-12-12).
export function spellIssue(flag, fields) {
  const tier = flag.kind === 'check' ? 'kontrollera' : flag.kind === 'formatting' ? 'format' : 'stavfel';
  return {
    id: tier === 'kontrollera' ? 'spell_kontrollera' : tier === 'format' ? 'spell_format' : 'spell_stavfel',
    kind: 'spelling',
    level: tier === 'kontrollera' ? 'info' : 'block',
    tier,
    word: flag.word,
    suggestion: flag.correction || '',
    curated: !!flag.curated,
    context: wordContext(fields, flag.raw || flag.word) || wordContext(fields, flag.word),
    text: tier === 'kontrollera' ? `Kontrollera "${flag.word}"` : tier === 'format' ? `Mellanslag saknas: "${flag.word}"` : `Stavfel: "${flag.word}"`,
  };
}

// ─── All rules for one scanned item ─────────────────────────────────────────
// d: { title, editTitle, artist, imageCount, description, condition, estimate,
//      category, hasKeywords }   spell: issues from spellIssue()
export function evaluateItem(d, spell = []) {
  const issues = [];
  const add = (id, kind, level, text, extra = {}) => issues.push({ id, kind, level, text, ...extra });
  const title = String(d.editTitle || d.title || '').replace(/^\d+\.\s*/, '');
  const desc = cleanField(d.description), cond = cleanField(d.condition);
  const est = Number(d.estimate) || 0;
  const n = Number.isInteger(d.imageCount) ? d.imageCount : null;
  const kind = itemKind(title, d.category);

  // Images
  if (n === 0) {
    add('img_none', 'images', 'block', 'Inga bilder');
  } else if (n !== null) {
    const twoSided = kind === 'coins' || kind === 'stamps';
    if (twoSided) {
      if (n < 2) add('img_min', 'images', 'fix', '1 bild – fram- och baksida behövs', { need: 2, have: n });
    } else if (est >= HIGH_VALUE && n < 6) {
      add('img_min', 'images', 'block', `${n} ${n === 1 ? 'bild' : 'bilder'} – behöver minst 6`, { need: 6, have: n });
    } else if (est >= MID_VALUE && n < 4) {
      add('img_min', 'images', 'fix', `${n} ${n === 1 ? 'bild' : 'bilder'} – minst 4 rekommenderas`, { need: 4, have: n });
    } else if (n < 2) {
      add('img_min', 'images', 'fix', '1 bild', { need: 2, have: n });
    }
    // A small lot should show its pieces. Capped at 6 pieces: larger lots
    // (51 besticksdelar, 26 mynt) are photographed in groups. Scaled by value,
    // measured on 600 published lots: cheap sets of matching pieces (6 assietter,
    // a pair of ljusstakar) are routinely shot together, so below 1 000 kr this
    // is a tip, 1 000–2 999 kr asks for one photo per piece, and from 3 000 kr
    // every piece plus the group (the spec's N + 1) blocks.
    const lot = title.match(LOT_RE);
    const pieces = lot ? parseInt(lot[1], 10) : 0;
    if (!twoSided && pieces >= 2 && pieces <= 6 && !issues.some(i => i.kind === 'images' && i.level === 'block')) {
      const need = est >= HIGH_VALUE ? pieces + 1 : pieces;
      if (n < need) {
        const level = est >= HIGH_VALUE ? 'block' : est >= MID_VALUE ? 'fix' : 'info';
        for (let i = issues.length - 1; i >= 0; i--) if (issues[i].kind === 'images' && level !== 'info') issues.splice(i, 1);
        add('img_lot', 'images', level, `${pieces} föremål men bara ${n} ${n === 1 ? 'bild' : 'bilder'}`, { need, have: n });
      }
    }
  }

  // Gold and jewellery
  const isGold = goldIn(title, d.category, kind);
  if (isGold && kind !== 'watch' && !WEIGHT_RE.test(`${desc} ${cond}`)) {
    add('gold_weight', 'jewellery', 'block', 'Vikt saknas (guld)');
  }
  if ((kind === 'jewellery' || isGold) && n !== null && n < 4 && STAMP_RE.test(`${desc} ${cond}`)) {
    add('stamp_photo', 'images', 'fix', 'Stämpeln nämns – fotografera den');
  }


  // Artist name in the title (belongs in the artist field)
  const caps = (d.editTitle || '').match(/^([A-ZÅÄÖÜ][A-ZÅÄÖÜ\s,-]+?)\.\s+/);
  if (caps) {
    const words = caps[1].trim().split(/[\s,]+/).filter(w => w.length >= 2);
    if (words.length >= 2 && words.every(w => /^[A-ZÅÄÖÜ-]+$/.test(w))) {
      add('artist_title', 'title', 'block', `Konstnärsnamn i titeln – flytta "${caps[1].trim()}" till konstnärsfältet`);
    }
  }

  // Title
  if (!title.trim()) add('title_empty', 'title', 'fix', 'Titel saknas');
  else if (title.length < MIN_TITLE) add('title_short', 'title', 'info', 'Kort titel');

  // Description: "Höjd 25 cm." is house style below 3 000 kr.
  if (!desc) add('desc_empty', 'description', 'fix', 'Beskrivning saknas');
  else if (desc.length < MIN_DESC) add('desc_short', 'description', est >= HIGH_VALUE ? 'fix' : 'info', 'Kort beskrivning');

  // Condition: only an empty one needs action.
  if (!cond) {
    add('cond_empty', 'condition', 'fix', 'Kondition saknas');
  } else {
    const lower = cond.toLowerCase();
    const vague = VAGUE.find(t => lower.includes(t));
    if (vague) add('cond_vague', 'condition', 'info', `Kondition kan preciseras ("${vague}")`);
    else if (cond.length < MIN_COND) add('cond_short', 'condition', 'info', 'Kort kondition');
  }

  // Repeated measurement units on one line
  for (const line of String(d.description || '').replace(/<[^>]*>/g, '\n').split(/\n/)) {
    const units = (line.match(/\d+(?:[.,]\d+)?\s*(cm|mm)\b/gi) || []).map(u => u.match(/(cm|mm)/i)[1].toLowerCase());
    if (units.length >= 3 && units.every(u => u === units[0])) {
      add('unit_repeat', 'description', 'info', `Skriv "${units[0]}" bara efter sista måttet`);
      break;
    }
  }

  issues.push(...spell);
  issues.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  return issues;
}

// ─── Apply the shared rule level ────────────────────────────────────────────
// Returns copies of the item's issues where `level` is what counts NOW
// (block/fix stop "Klar", info is a quiet tip), `raw` is the full-standard level,
// and photo issues carry `urgency` for the Fotokö (red = from the value bar with
// 3 photos or fewer, or no photos at all; amber = short of the full standard).
function enforced(i, est, n, level) {
  const bar = valueBar(level);
  switch (i.id) {
    case 'spell_stavfel': case 'spell_format': return 'block';
    case 'spell_unchecked': return 'fix'; // a failed check must never look clean
    case 'gold_weight': return level >= 2 ? 'block' : 'info';
    case 'desc_short': return level >= 3 && est >= bar ? 'fix' : 'info';
    case 'img_min': case 'img_lot': return level >= 4 && est >= bar && n !== null && n <= MAX_FEW_IMAGES ? 'block' : 'info';
    default: return 'info'; // not part of any level yet: shown as a tip, still measured
  }
}

function urgency(i, est, n, level) {
  if (!isPhotoIssue(i) || i.level === 'info') return null;
  if (i.id === 'img_none') return 'block';
  if (i.id === 'stamp_photo') return 'fix';
  return est >= valueBar(level) && n !== null && n <= MAX_FEW_IMAGES ? 'block' : 'fix';
}

export function levelIssues(item, level = DEFAULT_RULE_LEVEL) {
  const est = Number(item.estimate) || 0;
  const n = Number.isInteger(item.imageCount) ? item.imageCount : null;
  return (item.issues || []).map(i => {
    const u = urgency(i, est, n, level);
    const out = { ...i, raw: i.level, level: enforced(i, est, n, level), urgency: u };
    if (i.id === 'img_min' && i.need > 2 && u && Number.isInteger(i.have)) {
      out.text = `${i.have} ${i.have === 1 ? 'bild' : 'bilder'} – ${u === 'block' ? `behöver minst ${i.need}` : `minst ${i.need} rekommenderas`}`;
    }
    return out;
  });
}

// What each scanned item would have triggered at the full standard, plus the
// groups needed to turn counts into shares ("23 % of gold lots had no weight").
// Logged once per item (POST /pub/seen), whatever the current level.
export function measureTags(item) {
  const est = Number(item.estimate) || 0;
  const n = Number.isInteger(item.imageCount) ? item.imageCount : null;
  const ids = new Set((item.issues || []).map(i => i.id));
  const band = est >= TOP_VALUE ? '10k' : est >= HIGH_VALUE ? '3k' : null;
  const tags = ['seg_all'];
  if (band) tags.push(`seg_${band}`);
  if (isGoldItem(item.title, item.category)) tags.push('seg_gold');
  if (ids.has('gold_weight')) tags.push('gold_weight');
  if (band && ids.has('desc_short')) tags.push(`desc_short_${band}`);
  if (band && n !== null && n <= MAX_FEW_IMAGES && (ids.has('img_min') || ids.has('img_lot'))) tags.push(`img_le3_${band}`);
  if (ids.has('img_none')) tags.push('img_none');
  if (ids.has('artist_title')) tags.push('artist_title');
  if (item.hasKeywords === false) tags.push('kw_missing');
  return tags;
}

// ─── Status and priority (spec §1.2) ────────────────────────────────────────
// `hide(issue)` lets the caller drop issues handled since the scan
// (whitelisted words, skipped cards, suppressed photo warnings).
export function activeIssues(item, hide = () => false) {
  return (item.issues || []).filter(i => !hide(i));
}

export function worstLevel(issues) {
  if (issues.some(i => i.level === 'block')) return 'block';
  if (issues.some(i => i.level === 'fix')) return 'fix';
  if (issues.some(i => i.level === 'info')) return 'info';
  return null;
}

export const isDone = issues => !issues.some(i => i.level === 'block' || i.level === 'fix');

export function priority(item, issues) {
  const worst = worstLevel(issues);
  if (!worst) return 0;
  const value = item.estimate > 0 ? Math.max(item.estimate, 500) / 1000 : 0.5;
  return LEVEL_WEIGHT[worst] * value;
}

// Issues that went away between two scans of the same item while it stayed in
// the queue — the cataloguer fixed them. `wasHandled(issue)` excludes words that
// were whitelisted and suppressed photo warnings (those were not fixes).
// Grey Kontrollera words count too, so their false-alarm share can be measured
// (✓ vs corrected); other info-level tips do not.
export function resolvedIssues(before, after, wasHandled = () => false) {
  const key = i => `${i.id}|${(i.word || '').toLowerCase()}`;
  const now = new Set((after || []).map(key));
  const counts = i => i.level === 'block' || i.level === 'fix' || i.id === 'spell_kontrollera';
  return (before || []).filter(i => counts(i) && i.id !== 'spell_unchecked' && !now.has(key(i)) && !wasHandled(i));
}
