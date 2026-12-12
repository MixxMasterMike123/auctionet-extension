#!/usr/bin/env node
// Smoke test: run the real scanner phase-2 spell path in Node with chrome.* and
// network mocked (LanguageTool answers from a canned list). Not a substitute
// for loading the extension — it checks wiring, tiers and stats bookkeeping.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const store = {};
globalThis.chrome = {
  runtime: { getURL: p => 'ext://' + p, getContexts: async () => [] },
  storage: { local: {
    get: async keys => { const ks = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {}); return Object.fromEntries(ks.filter(k => k in store).map(k => [k, store[k]])); },
    set: async obj => { Object.assign(store, obj); },
    remove: async keys => { [].concat(keys).forEach(k => delete store[k]); },
  } },
};
const LT = { 'kopparrstick': 'kopparstick', 'maginalien': 'marginalen', 'Kompostion': 'Komposition', 'kastmynt': 'kastrull' };
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('ext://')) return { ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(root, String(url).slice(6)), 'utf8')) };
  if (String(url).includes('languagetool')) {
    const text = new URLSearchParams(opts.body).get('text');
    const matches = [];
    for (const [w, c] of Object.entries(LT)) { const i = text.indexOf(w); if (i >= 0) matches.push({ offset: i, length: w.length, replacements: [{ value: c }] }); }
    return { ok: true, json: async () => ({ matches }) };
  }
  throw new Error('unexpected fetch ' + url);
};
const { __test } = await import(path.join(root, 'publication-scanner-bg.js'));
const dictMap = await __test.loadMisspellingsMap();
const editData = {
  editTitle: 'KASTMYNT, silver', artist: '',
  description: 'Kompostion, kopparrstick. Ett blad med mindre reva i maginalien. Diameter 4 cm.',
  condition: 'Bruks- och åldersrelaterat slitage.', imageCount: 4, keywords: 'x', estimate: 4000,
};
const issues = await __test.runPhase2Checks(editData, dictMap, 123);
console.log(JSON.stringify(issues.filter(i => i.spellWords).map(i => ({ text: i.text, severity: i.severity, tier: i.tier, kinds: i.spellWords.map(w => w.word + ':' + w.kind) })), null, 1));
// Stats: scan 1 flags, scan 2 the item was corrected.
await __test.updateTierStats({ critical: [{ itemId: 123, issues }], warnings: [] }, new Set([123]));
await __test.updateTierStats({ critical: [], warnings: [] }, new Set([123]));
console.log(JSON.stringify(store.pubScanTierStats.weeks));

// Dictionary update: Worker reports v2 → scanner downloads, stores and uses it.
const v1 = JSON.parse(fs.readFileSync(path.join(root, 'data/consensus-dictionary-v1.json'), 'utf8'));
const v2 = { ...v1, version: 2, sv: { ...v1.sv, kastmynt: [9, 5] } };
globalThis.__spellcheckFetch = async (method, p) => (p === '/dictionary/version' ? { version: 2 } : p === '/dictionary' ? v2 : null);
await __test.refreshConsensusDict();
const d2 = await __test.loadConsensusDict();
console.log('after update: dictionary v' + d2.version, '— kastmynt known:', d2.sv.has('kastmynt'));
await __test.refreshConsensusDict(); // within 12 h → no second check
const bad = { ...v2, version: 3, sv: { a: [1, 1] } };
store.consensusDictCheckedAt = 0;
globalThis.__spellcheckFetch = async (method, p) => (p === '/dictionary/version' ? { version: 3 } : bad);
await __test.refreshConsensusDict();
console.log('after bad v3 download: still v' + (await __test.loadConsensusDict()).version);
