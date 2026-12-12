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

-- ─── Published lots (src/published.js) ──────────────────────────────────────
-- Spellcheck of Stadsauktion's LIVE lots on auctionet.com (cron 06:30 and 12:30
-- Stockholm time, plus POST /published-scan/run). Same rule chain as the
-- extension's Publiceringskontroll; spelling only.

-- One row per lot that has ever had a red spelling issue.
--   open     shown in the extension
--   fixed    the cataloguer corrected it: same fingerprint (fp) and every flagged
--            word gone from the text. fixed_at = when it was seen fixed.
--   cleared  went away for another reason (dictionary, whitelist, rule switch,
--            LanguageTool): never counted as a fix
--   ended    left the live list while open: never counted as a fix
-- A lot that gets a red issue again is re-opened: first_seen = now, fixed_at = NULL.
CREATE TABLE IF NOT EXISTS pub_live_issues (
  item_id      INTEGER PRIMARY KEY,          -- Auctionet item id
  title        TEXT,                         -- public title without the artist
  artist       TEXT,                         -- "JOHN CHRISTOFORO" from "JOHN CHRISTOFORO. …", or NULL
  estimate     INTEGER,
  ends_at      TEXT,                         -- ISO 8601 (API: unix seconds)
  published_at TEXT,                         -- ISO 8601
  bid_count    INTEGER NOT NULL DEFAULT 0,
  url          TEXT,
  issues_json  TEXT NOT NULL DEFAULT '[]',   -- red spellIssue objects (shown)
  grey_json    TEXT NOT NULL DEFAULT '[]',   -- grey spell_kontrollera (logged, never shown)
  fp           TEXT,                         -- dictionary|compounds|code|curated|split_compound fingerprint
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('open','fixed','cleared','ended')),
  fixed_at     TEXT,
  closed_at    TEXT                          -- when it left 'open', for any reason
);
CREATE INDEX IF NOT EXISTS idx_pub_live_issues_status ON pub_live_issues (status, ends_at);
CREATE INDEX IF NOT EXISTS idx_pub_live_issues_first_seen ON pub_live_issues (first_seen);
CREATE INDEX IF NOT EXISTS idx_pub_live_issues_fixed_at ON pub_live_issues (fixed_at);

-- LanguageTool's rejected words per lot, keyed by a hash of the text sent: only
-- new or changed lots go to LanguageTool. Rows of lots no longer live are
-- deleted by each full run.
CREATE TABLE IF NOT EXISTS pub_live_texts (
  item_id    INTEGER PRIMARY KEY,
  text_hash  TEXT NOT NULL,
  lt_json    TEXT NOT NULL DEFAULT '[]',     -- [{ word, correction }]
  checked_at TEXT NOT NULL
);

-- One row per run. finished_at NULL and ok NULL = running (holds the lock for
-- 10 minutes); ok 0 = failed (error says why; 'interrupted' = never finished).
CREATE TABLE IF NOT EXISTS pub_live_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('cron','manual','item')),
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  ok          INTEGER,
  error       TEXT,
  lots        INTEGER NOT NULL DEFAULT 0,    -- lots evaluated
  flagged     INTEGER NOT NULL DEFAULT 0,    -- of those, open after the run
  unchecked   INTEGER NOT NULL DEFAULT 0     -- LanguageTool failed: confirmer-free flags only
);
CREATE INDEX IF NOT EXISTS idx_pub_live_runs_started ON pub_live_runs (started_at);
CREATE INDEX IF NOT EXISTS idx_pub_live_runs_ok ON pub_live_runs (ok, started_at);
CREATE INDEX IF NOT EXISTS idx_pub_live_runs_kind ON pub_live_runs (kind, started_at);
