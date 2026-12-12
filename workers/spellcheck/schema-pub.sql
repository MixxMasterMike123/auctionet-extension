-- Publiceringskontroll events and per-item suppressions
-- (PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md §5). Additive: safe on the live DB.
--   env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler d1 execute auctionet-spellcheck --remote --file=schema-pub.sql

-- One row per reviewer action or detected fix.
--   fix            "Använd …" pressed (opened the edit page to apply a suggestion)
--   confirm        "Ordet är rätt" (word taught to the whitelist)
--   skip           "Hoppa över" (hidden for this scan, teaches nothing)
--   ignore_item    item hidden for everyone
--   ignore_images  only the photo warning hidden for this item
--   resolved       an issue disappeared while the item was still in the queue
CREATE TABLE IF NOT EXISTS pub_fix_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id   INTEGER NOT NULL,
  event     TEXT NOT NULL CHECK (event IN ('fix','confirm','skip','ignore_item','ignore_images','resolved')),
  rule_id   TEXT NOT NULL DEFAULT '',
  word      TEXT NOT NULL DEFAULT '',
  suggested TEXT,
  estimate  INTEGER,
  user      TEXT,
  at        TEXT NOT NULL,
  week      TEXT NOT NULL            -- ISO week, e.g. 2026-W50 (computed by the Worker)
);
CREATE INDEX IF NOT EXISTS idx_pub_events_week ON pub_fix_events (week, event);
-- Several machines may detect the same fix; count it once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_pub_events_resolved_once
  ON pub_fix_events (item_id, rule_id, word) WHERE event = 'resolved';

-- Per-item, per-kind suppressions shared by all reviewers ("Ignorera bara bildvarningen").
CREATE TABLE IF NOT EXISTS pub_suppressions (
  item_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('images')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, kind)
);

-- Shared settings. key 'rules' = JSON rule switches (see GET /config in
-- src/pub.js) deciding what blocks "Klar" on every machine; set with POST /config
-- (DICT_ADMIN_TOKEN). The older key 'ruleLevel' (1–5) is read only when no
-- 'rules' row exists. No row = level 1.
CREATE TABLE IF NOT EXISTS pub_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- What each queue item would have triggered at the full standard, plus group
-- tags (seg_all, seg_gold, seg_3k, seg_10k) for shares. One row per (item, tag).
CREATE TABLE IF NOT EXISTS pub_rule_seen (
  item_id INTEGER NOT NULL,
  tag     TEXT NOT NULL,
  week    TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (item_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_pub_rule_seen_at ON pub_rule_seen (at, tag);

-- Log-only särskrivning (generic rule): adjacent words whose joined form is a
-- common Swedish word ("vit guld" → vitguld), per item. Never shown on items;
-- reviewed after a few weeks to grow the curated list (COMPOUNDS in
-- modules/consensus-spellcheck.js) or a stop list.
CREATE TABLE IF NOT EXISTS pub_pair_seen (
  item_id   INTEGER NOT NULL,
  pair      TEXT NOT NULL,
  candidate TEXT NOT NULL,
  week      TEXT NOT NULL,
  at        TEXT NOT NULL,
  PRIMARY KEY (item_id, pair)
);
CREATE INDEX IF NOT EXISTS idx_pub_pair_seen_at ON pub_pair_seen (at);
