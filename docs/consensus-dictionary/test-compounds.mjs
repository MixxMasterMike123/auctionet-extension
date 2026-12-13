#!/usr/bin/env node
// Unit tests: särskrivning pair step, missing hyphen, rule switches, the
// edit-page matcher and the Worker's /config. No network, no chrome.*.
//
//   node docs/consensus-dictionary/test-compounds.mjs [data/consensus-dictionary-v1.json]
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { buildDictionary, checkText, checkPairs, tokenize, COMPOUNDS } from '../../modules/consensus-spellcheck.js';
import { spellIssue, levelIssues, normalizeRules, presetOf, measureTags, isDone, matchCase, itemKind, isGoldItem } from '../../modules/pubscan-rules.js';
import { getConfig, postConfig } from '../../workers/spellcheck/src/pub.js';

const dictPath = process.argv[2] || new URL('../../data/consensus-dictionary-v1.json', import.meta.url).pathname;
const d = buildDictionary(JSON.parse(fs.readFileSync(dictPath, 'utf8')));

let pass = 0, fail = 0;
const test = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message.split('\n').join('\n       ')}`); }
};
const pairsOf = (text, opts = {}) => checkText(text, d, opts).filter(f => f.rule);
const one = (text, opts) => { const p = pairsOf(text, opts); assert.equal(p.length, 1, `expected one pair flag in ${JSON.stringify(text)}, got ${JSON.stringify(p)}`); return p[0]; };
const none = (text, opts) => assert.deepEqual(pairsOf(text, opts), [], `expected no pair flag in ${JSON.stringify(text)}`);
// What the card and the edit page show: the suggestion in the writer's case.
const shown = f => matchCase(f.raw, f.correction);

console.log('Särskrivning (curated pairs)');
await test('"ARMBAND, 18k vit guld, med 4 safirer" → vit guld → vitguld', () => {
  const f = one('ARMBAND, 18k vit guld, med 4 safirer');
  assert.equal(f.word, 'vit guld'); assert.equal(f.correction, 'vitguld'); assert.equal(f.rule, 'split_compound'); assert.equal(f.kind, 'spelling');
});
await test('"Sterling silver, 925" → Sterlingsilver (case of the first word)', () => {
  const f = one('Sterling silver, 925');
  assert.equal(f.word, 'sterling silver'); assert.equal(f.raw, 'Sterling silver'); assert.equal(shown(f), 'Sterlingsilver');
});
await test('"VIT GULD" → VITGULD, "Vit guld" → Vitguld', () => {
  assert.equal(shown(one('RING, 18K VIT GULD.')), 'VITGULD');
  assert.equal(shown(one('Vit guld med briljanter.')), 'Vitguld');
});
await test('"sterling, 925" → nothing', () => none('HALSBAND, sterling, 925.'));
await test('"sterling" alone in English text → nothing', () => none('Marked sterling. Made in England.'));
await test('"vit, guld" and "vit. Guld" (punctuation between) → nothing', () => { none('Färg: vit, guld och svart.'); none('Emalj i vit. Guld 18k.'); });
await test('line break between the words → nothing', () => none('Emalj i vit\nguld 18k'));
await test('quoted text → nothing', () => none('Märkt ”vit guld” på etiketten.'));
await test('"vitguld" → nothing', () => none('RING, 18k vitguld, med briljant.'));
await test('every curated pair is found, and the joined word never flags', () => {
  for (const [pair, joined] of Object.entries(COMPOUNDS.pairs)) {
    const f = one(`Föremål i ${pair} från 1900-talet.`);
    assert.equal(f.correction, joined);
    none(`Föremål i ${joined} från 1900-talet.`);
  }
});
await test('approved pair (whitelist "vit guld") → nothing, the single words stay checked', () => {
  none('RING, 18k vit guld.', { whitelist: new Set(['vit guld']) });
  // Whitelisting the pair must not whitelist "guld" elsewhere: "röd guld" still flags.
  one('RING, 18k röd guld.', { whitelist: new Set(['vit guld']) });
});
await test('words inside a flagged pair are not judged again one by one', () => {
  const flags = checkText('PÄRLHALSBAND, sötvattens pärla, lås i silver.', d, {});
  assert.deepEqual(flags.map(f => f.word), ['sötvattens pärla']);
});
await test('two spaces, a tab or a no-break space: start/end point at the exact text, raw is collapsed', () => {
  for (const sep of ['  ', '\t', ' ', '  ']) {
    const text = `ARMBAND, 18k Vit${sep}guld, med safirer.`;
    const f = one(text);
    assert.equal(text.slice(f.start, f.end), `Vit${sep}guld`, JSON.stringify(sep));
    assert.equal(f.raw, 'Vit guld'); assert.equal(f.word, 'vit guld'); assert.equal(shown(f), 'Vitguld');
  }
  const four = 'ÖRHÄNGEN, 18k vit  och röd guld.';
  const f = one(four);
  assert.equal(four.slice(f.start, f.end), 'vit  och röd guld'); assert.equal(f.word, 'vit och röd guld');
});
await test('decomposed accent (NFD "rose\\u0301 guld") → rosé guld → roséguld, offsets into the NFD text', () => {
  const text = 'RING, 18k rosé guld, med briljant.';
  const f = one(text);
  assert.equal(f.word, 'rosé guld'); assert.equal(f.correction, 'roséguld');
  assert.equal(text.slice(f.start, f.end), 'rosé guld');
  assert.equal(tokenize(text).find(t => t.word === 'rosé').raw, 'rosé');
  // NFC spelled the same way gives the same flag.
  assert.equal(one('RING, 18k rosé guld.').word, 'rosé guld');
});

console.log('Quotation marks');
await test('an inch mark (10") does not open a quotation that hides the rest', () => {
  const f = one('TALLRIK, 10" i diameter, ring i vit guld, märkt "Guld".');
  assert.equal(f.word, 'vit guld');
  one('FAT, 12” diameter, kant i vit guld, märkt ”Gense”.');
});
await test('a quote mark after a digit still closes an open quotation', () => {
  none('Märkt "vit guld 835".');
  const toks = tokenize('STOLAR, "Stapelstol USA-1", Bjärnums, vit guld.');
  assert.equal(toks.find(t => t.word === 'stapelstol').quoted, true);
  assert.equal(toks.find(t => t.word === 'bjärnums').quoted, false);
});
await test('a quotation never spans a line break', () => {
  one('Etikett "Lindberg\nring i vit guld, märkt "Ny".');
});
await test('a stray mark hides at most ~120 characters; a real 84-character inscription stays quoted', () => {
  one('Etikett "Lindberg, ' + 'en lång text '.repeat(10) + 'ring i vit guld, märkt "Ny".');
  const insc = 'Påskrift: "År 1899 den 20 Dec. blef denna sedel makulerad och afförd ur räkenskaperna, intygas", med underskrifter.';
  assert.equal(tokenize(insc).find(t => t.word === 'blef').quoted, true);
});

console.log('Curated and rejected words');
await test('ALL-CAPS curated word of 4 letters or fewer (BYRÄ → BYRÅ) is flagged, not taken for a code', () => {
  const curated = new Map([['byrä', 'byrå'], ['hojd', 'höjd']]);
  const flags = checkText('BYRÄ, gustaviansk stil. HOJD 80 cm.', d, { curated, ltRejects: new Set() });
  assert.deepEqual(flags.map(f => [f.word, f.correction, f.reason]), [['byrä', 'byrå', 'curated'], ['hojd', 'höjd', 'curated']]);
  assert.equal(matchCase(flags[0].raw, flags[0].correction), 'BYRÅ');
  // Not listed: still a code, no flag.
  assert.deepEqual(checkText('BYRÄ, gustaviansk stil.', d, { ltRejects: new Set() }), []);
  // Rejected list too.
  assert.equal(checkText('SKÅP, VHIT lack.', d, { rejected: new Set(['vhit']), ltRejects: new Set() })[0]?.reason, 'rejected');
});
await test('curated keys ending in a full stop (respt., ungf.) match the word followed by one', () => {
  const curated = new Map([['respt.', 'resp.'], ['ungf.', 'ungefär']]);
  const flags = checkText('Höjd 12 respt. 14 cm. Tillverkad ungf. 1900. UNGF. 1910.', d, { curated, ltRejects: new Set() });
  assert.deepEqual(flags.map(f => [f.word, f.correction, f.raw]), [['respt.', 'resp.', 'respt.'], ['ungf.', 'ungefär', 'ungf.']]);
  // Without the stop the dotted key does not apply.
  assert.deepEqual(checkText('Höjd 12 respt 14 cm.', d, { curated, ltRejects: new Set() }), []);
});

console.log('Bindestreck saknas');
await test('"18k vit och rödguld" → "vit- och rödguld"', () => {
  const f = one('RING, 18k vit och rödguld, med briljant.');
  assert.equal(f.rule, 'compound_hyphen'); assert.equal(f.word, 'vit och rödguld'); assert.equal(f.correction, 'vit- och rödguld');
});
await test('"vit och gulguld", "röd och vitguld", "rosé och vitguld" → flagged', () => {
  assert.equal(one('18k vit och gulguld').correction, 'vit- och gulguld');
  assert.equal(one('18k röd och vitguld').correction, 'röd- och vitguld');
  assert.equal(one('18k rosé och vitguld').correction, 'rosé- och vitguld');
});
await test('"vit och röd guld" → one fix: "vit- och rödguld"', () => {
  const f = one('ÖRHÄNGEN, ett par, 18k vit och röd guld, Guld Carlsen.');
  assert.equal(f.word, 'vit och röd guld'); assert.equal(f.correction, 'vit- och rödguld'); assert.equal(f.rule, 'split_compound');
});
await test('"vit- och röd guld" → "röd guld" → rödguld', () => assert.equal(one('18k vit- och röd guld').correction, 'rödguld'));
await test('"VIT OCH RÖDGULD" keeps capitals', () => assert.equal(shown(one('RING, 18K VIT OCH RÖDGULD.')), 'VIT- OCH RÖDGULD'));
await test('approved "vit och röd guld" → nothing, not even its inner "röd guld"; the words are still judged', () => {
  const whitelist = new Set(['vit och röd guld']);
  none('ÖRHÄNGEN, 18k vit och röd guld.', { whitelist });
  const flags = checkText('ÖRHÄNGEN, 18k vit och röd guld.', d, { whitelist, rejected: new Set(['röd']) });
  assert.deepEqual(flags.map(f => [f.word, f.reason]), [['röd', 'rejected']]);
  // Approving the phrase does not approve "röd guld" elsewhere.
  one('ÖRHÄNGEN, 18k vit och röd guld. Ring i röd guld.', { whitelist });
  // Same for the hyphen rule.
  none('RING, 18k vit och rödguld.', { whitelist: new Set(['vit och rödguld']) });
});
await test('"18k vit- och rödguld" → nothing', () => none('RING, 18k vit- och rödguld, med briljant.'));
await test('"vit och svart" / "vit och guld" → nothing', () => { none('Emalj i vit och svart.'); none('Dekor i vit och guld.'); });

console.log('Generic rule (log only)');
await test('logs a common joined word, never as a flag', () => {
  const pairLog = [];
  const text = 'HALSBAND, guld kedja med lås.';
  const flags = checkText(text, d, { pairLog });
  assert.equal(flags.filter(f => f.rule).length, 0);
  const hit = pairLog.find(p => p.pair === 'guld kedja');
  if ((d.sv.get('guldkedja') || [0, 0])[1] >= 20) assert.ok(hit, 'guld kedja should be logged');
  else assert.equal(hit, undefined);
});
await test('curated pairs are not logged as generic', () => {
  const pairLog = [];
  checkText('RING, 18k vit guld.', d, { pairLog });
  assert.equal(pairLog.length, 0);
});

console.log('Issues, switches and measurement');
const fields = ['ARMBAND, 18k vit guld, med 4 safirer', 'Längd 18 cm. Vikt 9,1 gram.', 'Bruksslitage.'];
const pairIssue = spellIssue(one(fields[0]), fields);
const item = { estimate: 5000, imageCount: 4, issues: [pairIssue], title: fields[0] };
await test('spellIssue: id, text and context of a pair', () => {
  assert.equal(pairIssue.id, 'split_compound');
  assert.equal(pairIssue.text, 'Särskrivning: "vit guld"');
  assert.equal(pairIssue.context.field, 'title');
  assert.equal(pairIssue.context.word, 'vit guld');
});
await test('switch on (default) → red, item not done', () => {
  const L = levelIssues(item, normalizeRules({}));
  assert.equal(L[0].level, 'block'); assert.equal(isDone(L), false);
});
await test('switch off centrally → the pair flag disappears', () => {
  const L = levelIssues(item, normalizeRules({ split_compound: false }));
  assert.equal(L.length, 0); assert.equal(isDone(L), true);
});
await test('measureTags: split_compound and split_generic', () => {
  const tags = measureTags({ ...item, splitPairs: [{ pair: 'guld kedja', candidate: 'guldkedja' }] });
  assert.ok(tags.includes('split_compound')); assert.ok(tags.includes('split_generic'));
});
await test('presets: level 2 = gold weight only; legacy number; a mix is no preset', () => {
  assert.deepEqual(normalizeRules(2), { gold_weight: 0, desc_short: false, photos: false, split_compound: 0 });
  assert.equal(presetOf(normalizeRules(2)), 2);
  assert.equal(presetOf({ gold_weight: true, photos: 10000 }), null);
  assert.equal(presetOf({ split_compound: false }), 1); // spelling switch is not part of a level
});
await test('photos alone, before descriptions (switch, not level)', () => {
  const photoItem = { estimate: 12000, imageCount: 2, issues: [{ id: 'img_min', kind: 'images', level: 'block', text: '2 bilder', need: 6, have: 2 }, { id: 'desc_short', kind: 'description', level: 'fix', text: 'Kort' }] };
  const L = levelIssues(photoItem, { photos: 10000 });
  assert.equal(L.find(i => i.id === 'img_min').level, 'block');
  assert.equal(L.find(i => i.id === 'desc_short').level, 'info');
});

console.log('Gold weight: watches are not gold items');
await test('"SAVONETTUR, 14k guld" and "OMEGA, …, boett i 14k guld" are watches', () => {
  assert.equal(itemKind('SAVONETTUR, 14k guld, Monard, Geneve, 18/1900-tal.'), 'watch');
  assert.equal(itemKind('OMEGA, Geneve, manuellt uppdrag, boett i 14k guld, 1960-tal.'), 'watch');
  assert.equal(isGoldItem('OMEGA, Geneve, manuellt uppdrag, boett i 14k guld, 1960-tal.'), false);
  assert.equal(isGoldItem('RING, 18k guld, med briljant.'), true);
});

console.log('Edit page (pubfix-assist matcher)');
globalThis.chrome = undefined;
const { __test: pubfix } = await import('../../modules/pubfix-assist.js');
await test('finds the pair across extra spaces or a no-break space, not across a line break', () => {
  assert.ok(pubfix.findWord('ARMBAND, 18k Vit  guld, med', 'vit guld'));
  assert.ok(pubfix.findWord('ARMBAND, 18k vit guld, med', 'vit guld'));
  assert.equal(pubfix.findWord('vit\nguld', 'vit guld'), null);
  assert.equal(pubfix.findWord('18k vitguld', 'vit guld'), null);
});
await test('swap keeps the case: "Vit guld" → "Vitguld"', () => {
  const hit = pubfix.findWord('Vit guld, 18k.', 'vit guld');
  assert.equal(matchCase(hit.found, 'vitguld'), 'Vitguld');
});

console.log('Search word (title\'s first word)');
{
  const { inSearchWord } = await import('../../modules/pubscan-rules.js');
  const grey = (raw, fields) => spellIssue({ word: raw.toLowerCase(), correction: '', kind: 'check', raw }, fields);
  await test('a grey word blocks only as the title\'s first word (also after a lot number)', () => {
    assert.equal(grey('PRIVATBANKSEDEL', ['PRIVATBANKSEDEL, 100 kronor.']).level, 'block');
    assert.equal(grey('PRIVATBANKSEDEL', ['12. PRIVATBANKSEDEL, 100 kronor.']).level, 'block');
    assert.equal(grey('Westerbottens', ['SEDEL, Westerbottens Bank.']).level, 'info');
    assert.equal(grey('Mönstrad', ['', 'Mönstrad glasyr.']).level, 'info');
    const lv = levelIssues({ estimate: 500, issues: [grey('PRIVATBANKSEDEL', ['PRIVATBANKSEDEL, 100 kronor.']), grey('Westerbottens', ['SEDEL, Westerbottens Bank.'])] });
    assert.deepEqual(lv.map(i => i.level), ['block', 'info']);
  });
  await test('a red word in the search word is marked as such; a stored issue qualifies from its context', () => {
    const red = spellIssue({ word: 'rullbansspelare', correction: 'rullbandspelare', kind: 'spelling', raw: 'RULLBANSSPELARE' }, ['RULLBANSSPELARE, Sony TC 399.']);
    assert.ok(inSearchWord(red));
    assert.ok(inSearchWord({ kind: 'spelling', context: { field: 'title', before: '', cutBefore: false } }));
    assert.ok(!inSearchWord({ kind: 'spelling', context: { field: 'title', before: 'SKÅL, ', cutBefore: false } }));
  });
}

console.log('Edit page (inline checker, mocked chrome/document)');
const page = { storage: {}, estimate: null, sent: [], whitelist: new Set() };
const { SwedishSpellChecker } = await import('../../modules/swedish-spellchecker.js');
const CURATED = new Map(Object.entries(SwedishSpellChecker.getMisspellingsMap()));
// The background's 'spellcheck-fields' answer, built from the same pieces as
// spellcheckFields (checkText + spellIssue), with a confirmer that rejects nothing.
const background = msg => ({
  success: true, ok: true,
  issues: checkText(msg.fields.join('\n'), d, { whitelist: page.whitelist, curated: CURATED, ltRejects: { has: () => false } })
    .map(f => ({ ...spellIssue(f, msg.fields), found: f.raw || f.word })),
});
globalThis.chrome = {
  runtime: { id: 'test', lastError: undefined, sendMessage: (msg, cb) => {
    if (msg.type === 'spellcheck-fields') return Promise.resolve(background(msg));
    page.sent.push(msg); cb?.(null);
  } },
  storage: { local: { get: async keys => Object.fromEntries([].concat(keys).filter(k => k in page.storage).map(k => [k, page.storage[k]])) } },
};
globalThis.document = {
  querySelector: sel => (sel === '#item_current_auction_attributes_estimate' && page.estimate !== null ? { value: page.estimate } : null),
  createElement: () => ({ style: {}, parentElement: null }),
  body: { appendChild() {} },
};
const { InlineBrandValidator } = await import('../../modules/inline-brand-validator.js');
const { reportIgnoredWord } = await import('../../modules/spellcheck-whitelist.js');
const ibv = new InlineBrandValidator();
const fakeField = value => ({ value, id: 'f', closest: () => null, parentNode: null, dispatchEvent() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
await test('pair written with a no-break space or two spaces: "Rätta" replaces the exact text', async () => {
  for (const text of ['ARMBAND, 18k Vit guld, med safirer.', 'ARMBAND, 18k Vit  guld, med safirer.', 'RING, 18k rosé guld.']) {
    const [issue] = await ibv.checkSpelling(text);
    assert.ok(issue, `no issue for ${JSON.stringify(text)}`);
    assert.ok(text.includes(issue.originalBrand));
    const field = fakeField(text);
    ibv.applyCorrection(field, issue.originalBrand, issue.suggestedBrand);
    assert.ok(field.value.includes(issue.suggestedBrand), `${JSON.stringify(field.value)} lacks ${issue.suggestedBrand}`);
    assert.ok(!field.value.includes(issue.originalBrand));
  }
  const [hy] = await ibv.checkSpelling('ÖRHÄNGEN, 18k vit och  röd guld.');
  assert.equal(hy.ignoreKey, 'vit och röd guld'); assert.equal(hy.suggestedBrand, 'vit- och rödguld');
});
await test('Unicode word edges: a word ending in an accent or starting with Ö is replaced, a longer word is not', () => {
  const f1 = fakeField('Glasyr i rosé, rosébukett.');
  ibv.applyCorrection(f1, 'rosé', 'rosa');
  assert.equal(f1.value, 'Glasyr i rosa, rosébukett.');
  const f2 = fakeField('Ett Örhänge, Örhänget.');
  ibv.applyCorrection(f2, 'Örhänge', 'Örhängen');
  assert.equal(f2.value, 'Ett Örhängen, Örhänget.');
});
await test('switch: off → nothing; a threshold applies to the estimate field; no estimate → on', async () => {
  const text = 'RING, 18k vit guld.';
  page.storage.pubScanRules = { split_compound: false };
  assert.equal((await ibv.checkSpelling(text)).length, 0);
  page.storage.pubScanRules = { split_compound: 10000 };
  page.estimate = '5000'; assert.equal((await ibv.checkSpelling(text)).length, 0);
  page.estimate = '12000'; assert.equal((await ibv.checkSpelling(text)).length, 1);
  page.estimate = ''; assert.equal((await ibv.checkSpelling(text)).length, 1);
  page.estimate = null; assert.equal((await ibv.checkSpelling(text)).length, 1);
  delete page.storage.pubScanRules;
});
await test('the edit page marks what the shared check marks red: a v2 pair, a curated misspelling', async () => {
  const issues = await ibv.checkSpelling('KAFFESERVIS, Kaffe koppar, exkll. fat. Total vikt ca 120 g.');
  assert.deepEqual(issues.map(i => [i.originalBrand, i.suggestedBrand, i.source]).sort(), [
    ['Kaffe koppar', 'Kaffekoppar', 'split_compound'],
    ['Total vikt', 'Totalvikt', 'split_compound'],
    ['exkll.', 'exkl.', 'shared_spellcheck'],
  ].sort());
});
await test('approved four-word phrase on the edit page: no flag for it or its inner pair', async () => {
  page.whitelist = new Set(['vit och röd guld']);
  assert.equal((await ibv.checkSpelling('18k vit och röd guld.')).length, 0);
  page.whitelist = new Set();
});
await test('"Rätt ord ✓" on a pair sends up to four words; five are refused', () => {
  page.sent.length = 0;
  reportIgnoredWord('vit och  röd guld', 'vit- och rödguld', { pair: true });
  assert.equal(page.sent[0]?.body?.word, 'vit och röd guld');
  reportIgnoredWord('vit och röd guld x', 'y', { pair: true });
  assert.equal(page.sent.length, 1);
});

console.log('Scanner (mocked chrome, no network)');
const { __test: scan, recheckPublicationItem } = await import('../../publication-scanner-bg.js');
{
  const store = {};
  const pages = {}; // url → { edit, show }
  globalThis.chrome = {
    runtime: {
      id: 'test', lastError: undefined, getURL: p => 'ext://' + p, getContexts: async () => [{}],
      sendMessage: (msg, cb) => {
        const p = pages[msg.html];
        cb(msg.type === 'parse-edit-page' ? p.edit : msg.type === 'parse-show-page' ? p.show : null);
      },
    },
    offscreen: { closeDocument: async () => {} },
    storage: { local: {
      get: async keys => { const ks = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {}); return Object.fromEntries(ks.filter(k => k in store).map(k => [k, store[k]])); },
      set: async obj => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
      remove: async keys => { [].concat(keys).forEach(k => delete store[k]); },
    } },
  };
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('ext://')) return { ok: true, json: async () => JSON.parse(fs.readFileSync(new URL('../../' + String(url).slice(6), import.meta.url), 'utf8')) };
    if (String(url).includes('languagetool')) return { ok: true, json: async () => ({ matches: [] }) };
    const u = String(url);
    return { ok: true, text: async () => u }; // the "html" is the URL; sendMessage looks it up
  };
  const sent = [];
  globalThis.__spellcheckFetch = async (method, p, body) => { if (method === 'POST' && body?.events) sent.push(...body.events); return p === '/pub/suppress' ? [] : null; };
  const spell = word => ({ id: 'spell_stavfel', kind: 'spelling', level: 'block', word });
  const fp = 'd1|c1|s10|k2|m99';

  await test('logResolved: spelling that vanished with a failed confirmer is not a fix; photos still count', async () => {
    sent.length = 0;
    const before = { _version: 8, items: { 1: { scanned: true, spellFp: fp, issues: [spell('kopparrstick'), { id: 'img_min', kind: 'images', level: 'block' }] } } };
    const after = { items: { 1: { scanned: true, spellFp: fp, issues: [{ id: 'spell_unchecked', kind: 'spelling', level: 'fix' }] } } };
    await scan.logResolved(before, after);
    assert.deepEqual(sent.map(e => e.rule_id), ['img_min']);
  });
  await test('logResolved: a new dictionary/list/code fingerprint is not a fix; the same one is', async () => {
    sent.length = 0;
    const before = { _version: 8, items: { 1: { scanned: true, spellFp: fp, issues: [spell('kopparrstick')] } } };
    await scan.logResolved(before, { items: { 1: { scanned: true, spellFp: 'd2|c1|s10|k2|m99', issues: [] } } });
    assert.equal(sent.length, 0);
    await scan.logResolved(before, { items: { 1: { scanned: true, spellFp: fp, issues: [] } } });
    assert.deepEqual(sent.map(e => e.word), ['kopparrstick']);
  });
  await test('promoteStickyErrors: unscanned or unchecked items keep their sticky entry', async () => {
    store.publicationScanStickyErrors = {
      1: { itemId: 1, issues: [spell('x')], firstDetectedAt: Date.now(), isPublished: false },
      2: { itemId: 2, issues: [spell('y')], firstDetectedAt: Date.now(), isPublished: false },
      3: { itemId: 3, issues: [spell('z')], firstDetectedAt: Date.now(), isPublished: false },
    };
    await scan.promoteStickyErrors({ items: {
      1: { itemId: 1, scanned: true, issues: [{ id: 'spell_unchecked', kind: 'spelling', level: 'fix' }] },
      2: { itemId: 2, scanned: false, issues: [] },
      3: { itemId: 3, scanned: true, issues: [] },
    } });
    assert.deepEqual(Object.keys(store.publicationScanStickyErrors), ['1', '2']);
  });
  await test('scan records carry the spelling fingerprint', async () => {
    pages['https://auctionet.com/admin/x/items/7'] = pages['https://auctionet.com/admin/x/items/7/edit'] = {
      edit: { editTitle: 'RING, 18k guld', artist: '', estimate: 3000, category: '', keywords: 'ring' },
      show: { imageCount: 4, description: 'Storlek 17.', condition: 'Bruksslitage.' },
    };
    const r = await scan.scanItemDeep({ itemId: 7, title: 'RING', editUrl: '/admin/x/items/7/edit' }, await scan.loadMisspellingsMap());
    assert.equal(r.scanned, true);
    assert.match(r.spellFp, /^d\d+\|c\d+\|s\d+\|k\d+\|m\d+$/);
  });
  await test('recheck of a published-with-errors row: { sticky: entry } while wrong, { sticky: null } once fixed', async () => {
    delete store.publicationScanResults;
    const url = 'https://auctionet.com/admin/x/items/9';
    store.publicationScanStickyErrors = { 9: { itemId: 9, title: 'ARMBAND', editUrl: url + '/edit', showUrl: url, issues: [], firstDetectedAt: Date.now(), isPublished: true } };
    pages[url + '/edit'] = pages[url] = {
      edit: { editTitle: 'ARMBAND, 18k vit guld', artist: '', estimate: 5000, category: '', keywords: '' },
      show: { imageCount: 4, description: 'Längd 18 cm.', condition: 'Bruksslitage.' },
    };
    let r = await recheckPublicationItem(9);
    assert.ok(r && 'sticky' in r, JSON.stringify(r));
    assert.deepEqual(r.sticky.issues.map(i => i.id), ['split_compound']);
    assert.ok(store.publicationScanStickyErrors[9]);
    pages[url + '/edit'].edit = { ...pages[url + '/edit'].edit, editTitle: 'ARMBAND, 18k vitguld' };
    r = await recheckPublicationItem(9);
    assert.equal(r.sticky, null);
    assert.equal(store.publicationScanStickyErrors[9], undefined);
    assert.equal(await recheckPublicationItem(12345), null);
  });
}

console.log('Worker POST /whitelist (stub D1)');
{
  const worker = (await import('../../workers/spellcheck/src/index.js')).default;
  const db = { prepare: () => { const st = { bind: () => st, run: async () => ({ meta: { changes: 1 } }), first: async () => ({ word: 'x', ignore_count: 1, status: 'pending' }) }; return st; } };
  const post = word => worker.fetch(new Request('https://w/whitelist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ word }) }), { DB: db });
  await test('a four-word phrase is accepted, five words are not', async () => {
    assert.equal((await post('vit och röd guld')).status, 200);
    assert.equal((await post('vit guld')).status, 200);
    assert.equal((await post('vit och röd guld x')).status, 400);
  });
}

console.log('Worker /config (stub D1)');
function stubDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async all() { return { results: [...rows.entries()].filter(([k]) => sql.includes(`'${k}'`)).map(([key, v]) => ({ key, ...v })) }; },
        // Only the pub_config upsert is used here: VALUES (key, value, updated_at).
        async run() { rows.set(args[0], { value: args[1], updated_at: args[2] }); return { meta: { changes: 1 } }; },
      };
      return stmt;
    },
    async batch(stmts) { return Promise.all(stmts.map(st => st.run())); },
  };
}
const json = body => body, err = msg => ({ error: msg });
await test('no row → level 1, särskrivning on', async () => {
  const r = await getConfig(stubDb(), json);
  assert.equal(r.preset, 1); assert.equal(r.ruleLevel, 1); assert.equal(r.rules.split_compound, 0);
});
await test('legacy { ruleLevel: 2 } row is read', async () => {
  const db = stubDb(); db.rows.set('ruleLevel', { value: '2', updated_at: 'x' });
  assert.equal((await getConfig(db, json)).preset, 2);
});
await test('POST ruleLevel 2 → gold on, särskrivning kept off if it was off', async () => {
  const db = stubDb();
  await postConfig(db, { rules: { split_compound: false } }, json, err);
  const r = await postConfig(db, { ruleLevel: 2 }, json, err);
  assert.equal(r.rules.gold_weight, 0); assert.equal(r.rules.split_compound, false); assert.equal(r.preset, 2);
});
await test('POST a single switch: photos before descriptions → mix; old clients get level 2', async () => {
  const db = stubDb();
  const r = await postConfig(db, { rules: { gold_weight: true, photos: 10000 } }, json, err);
  assert.equal(r.preset, null); assert.equal(r.ruleLevel, 2);
  assert.deepEqual((await getConfig(db, json)).rules, r.rules);
});
await test('both rows present → the switches win over the legacy level', async () => {
  const db = stubDb();
  db.rows.set('ruleLevel', { value: '4', updated_at: 'a' });
  db.rows.set('rules', { value: JSON.stringify({ gold_weight: 0, desc_short: false, photos: false }), updated_at: 'b' });
  const r = await getConfig(db, json);
  assert.equal(r.preset, 2); assert.equal(r.updated_at, 'b');
});
await test('a rules row that is not an object falls back to the legacy level', async () => {
  const db = stubDb();
  db.rows.set('ruleLevel', { value: '3', updated_at: 'a' });
  for (const bad of ['null', '"x"', '[]', '{not json']) {
    db.rows.set('rules', { value: bad, updated_at: 'b' });
    assert.equal((await getConfig(db, json)).preset, 3, `rules row ${bad}`);
  }
});
await test('a legacy level of 2.5 does not throw', async () => {
  const db = stubDb(); db.rows.set('ruleLevel', { value: '2.5', updated_at: 'a' });
  assert.ok([2, 3].includes((await getConfig(db, json)).preset));
});
await test('ruleLevel 2 with gold_weight off in one body → a mix, old clients get level 1', async () => {
  const r = await postConfig(stubDb(), { ruleLevel: 2, rules: { gold_weight: false } }, json, err);
  assert.equal(r.preset, 1); assert.equal(r.ruleLevel, 1);
});
await test('POST also writes the legacy ruleLevel row (safe rollback)', async () => {
  const db = stubDb();
  await postConfig(db, { rules: { gold_weight: true, photos: 10000 } }, json, err);
  assert.equal(db.rows.get('ruleLevel').value, '2');
});
await test('POST rejects unknown rules and bad values', async () => {
  assert.ok((await postConfig(stubDb(), { rules: { foo: true } }, json, err)).error);
  assert.ok((await postConfig(stubDb(), { rules: { photos: 'yes' } }, json, err)).error);
  assert.ok((await postConfig(stubDb(), { ruleLevel: 7 }, json, err)).error);
  assert.ok((await postConfig(stubDb(), {}, json, err)).error);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
