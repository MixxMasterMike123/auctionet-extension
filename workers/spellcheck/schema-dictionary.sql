-- Consensus dictionary tables (BUILD-SPEC §8, Phase 2). Additive: safe to run
-- on the live DB; does not touch the spellcheck_* tables.
--   env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler d1 execute auctionet-spellcheck --remote --file=schema-dictionary.sql

-- Auction houses seen on Auctionet. lang_manual overrides the detected language ('sv'|'fx').
CREATE TABLE IF NOT EXISTS dict_houses (
  company_id    INTEGER PRIMARY KEY,
  name          TEXT,
  lang_manual   TEXT CHECK (lang_manual IN ('sv', 'fx')),
  discovered_at TEXT,
  last_crawl    TEXT
);

-- Crawl work queue. category_id 0 = the house's newest lots (unfiltered);
-- > 0 = one leaf category, added when the house has more than the API's
-- 10 000-result cap. mode 'refresh' stops at the first all-known page.
CREATE TABLE IF NOT EXISTS dict_crawl (
  company_id   INTEGER NOT NULL,
  category_id  INTEGER NOT NULL,
  next_page    INTEGER NOT NULL DEFAULT 1,
  total_pages  INTEGER,
  done         INTEGER NOT NULL DEFAULT 0,
  mode         TEXT NOT NULL DEFAULT 'backfill',
  refreshed_at TEXT,
  PRIMARY KEY (company_id, category_id)
);
CREATE INDEX IF NOT EXISTS idx_dict_crawl_todo ON dict_crawl (done, category_id, company_id);

-- Every lot counted once.
CREATE TABLE IF NOT EXISTS dict_items (
  item_id    INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL
);

-- Word counts per house: the core signal is how many different houses use a word.
CREATE TABLE IF NOT EXISTS dict_counts (
  word       TEXT NOT NULL,
  company_id INTEGER NOT NULL,
  occ        INTEGER NOT NULL DEFAULT 0,
  lots       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (word, company_id)
) WITHOUT ROWID;

-- Compile log. Published versions use their version number; a failed sanity
-- check is logged under a negative id (−timestamp) with the reason in note.
CREATE TABLE IF NOT EXISTS dict_versions (
  version     INTEGER PRIMARY KEY,
  built_at    TEXT,
  words_sv    INTEGER,
  words_fx    INTEGER,
  words_local INTEGER,
  houses_sv   INTEGER,
  houses_fx   INTEGER,
  lots        INTEGER,
  r2_key      TEXT,
  published   INTEGER NOT NULL DEFAULT 0,
  note        TEXT
);
