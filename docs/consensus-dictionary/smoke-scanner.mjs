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
const { evaluateItem, isDone } = await import(path.join(root, 'modules/pubscan-rules.js'));
const dictMap = await __test.loadMisspellingsMap();
const d = {
  editTitle: 'KASTMYNT, silver', artist: '',
  description: 'Kompostion, kopparrstick. Ett blad med mindre reva i maginalien. Diameter 4 cm.',
  condition: 'Bruks- och åldersrelaterat slitage.', imageCount: 4, estimate: 4000,
};
const fields = [d.editTitle, d.description, d.condition];
const spell = await __test.spellcheckItem(fields, d, dictMap, 123);
const issues = evaluateItem(d, spell.issues);
console.log(JSON.stringify(issues.map(i => ({ id: i.id, level: i.level, word: i.word, sugg: i.suggestion, ctx: i.context && `${i.context.field}: …${i.context.before}[${i.context.word}]${i.context.after}…` })), null, 1));
console.log('done?', isDone(issues));
// Fix detection: before had "kopparrstick" (red) + a whitelisted word; after only the whitelisted one gone too.
const sent = [];
globalThis.__spellcheckFetch = async (method, p, body) => { if (method === 'POST') sent.push(...body.events); return p === '/pub/suppress' ? [] : null; };
const before = { _version: 8, items: { 123: { scanned: true, issues: [
  { id: 'spell_stavfel', kind: 'spelling', level: 'block', word: 'kopparrstick' },
  { id: 'img_min', kind: 'images', level: 'block' },
  { id: 'desc_short', kind: 'description', level: 'info' } ] } } };
const after = { items: { 123: { scanned: true, estimate: 4000, issues: [ { id: 'img_min', kind: 'images', level: 'block' } ] } } };
await __test.logResolved(before, after);
console.log('resolved events:', JSON.stringify(sent));
// Dictionary update: Worker reports v2 → scanner downloads, stores and uses it.
const v1 = JSON.parse(fs.readFileSync(path.join(root, 'data/consensus-dictionary-v1.json'), 'utf8'));
const v2 = { ...v1, version: 2, sv: { ...v1.sv, kastmynt: [9, 5] } };
store.consensusDictCheckedAt = 0;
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
