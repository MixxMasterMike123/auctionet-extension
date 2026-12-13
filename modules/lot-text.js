// modules/lot-text.js — an Auctionet public API lot's text as the spelling
// check reads it. Shared by the Worker's check of published lots
// (workers/spellcheck/src/published.js) and Stavningsaudit, so both read a lot
// the same way. Pure: no DOM, no fetch.

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '­',
  ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', times: '×', deg: '°', frac12: '½', frac14: '¼', frac34: '¾',
  middot: '·', bull: '•', copy: '©', reg: '®', euro: '€', sect: '§', prime: '′', Prime: '″',
  aring: 'å', Aring: 'Å', auml: 'ä', Auml: 'Ä', ouml: 'ö', Ouml: 'Ö', uuml: 'ü', Uuml: 'Ü',
  eacute: 'é', Eacute: 'É', egrave: 'è', Egrave: 'È', ecirc: 'ê', euml: 'ë', aacute: 'á', agrave: 'à',
  acirc: 'â', iacute: 'í', iuml: 'ï', oacute: 'ó', ocirc: 'ô', uacute: 'ú', ntilde: 'ñ', ccedil: 'ç',
  oslash: 'ø', Oslash: 'Ø', aelig: 'æ', AElig: 'Æ', szlig: 'ß',
};

// One pass, so "&amp;lt;" becomes "&lt;" (text), never "<".
export function decodeEntities(s) {
  return String(s).replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,8});/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m;
  });
}

// One API field (HTML) → plain text: <br> and </p> become line breaks, other
// tags spaces; entities decoded; "Has resale rights." removed and "No
// remarks." in Swedish; spaces and tabs collapsed, line breaks kept (blank
// lines dropped: checkText reads one line break like several).
export function htmlToText(html) {
  return decodeEntities(String(html ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/Has resale rights\.?/gi, ' ')
    .replace(/No remarks\./g, 'Inga anmärkningar.')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

// The public title is "ARTIST NAME. title"; the admin title the extension
// checks has no artist (it sits in its own field). Split only when everything
// before ". " is upper-case letters, spaces, hyphens, apostrophes, & or dots
// (no digits, no comma). The longest such prefix wins, so initials stay with
// the name ("P.O. HALLMAN. Komposition"). At least two words, like the
// extension's "Konstnärsnamn i titeln" rule: one capitalised word before a
// full stop is usually the object word ("SILVERMYNT. 925/1000, …",
// "JARDINIÈRE. Sterling silver") and must still be checked. Single-word brands
// left in the title (BURBERRY, GUCCI) are known dictionary words anyway.
const ARTIST_TITLE_RE = /^([\p{Lu}\p{M}  '’&.-]+)\.\s+(\S[\s\S]*)$/u;
export function splitArtistTitle(title) {
  const t = String(title ?? '').trim();
  const m = ARTIST_TITLE_RE.exec(t);
  if (!m || m[1].trim().split(/[  ]+/).filter(w => /\p{Lu}/u.test(w)).length < 2) return { artist: '', title: t };
  return { artist: m[1].trim(), title: m[2].trim() };
}
