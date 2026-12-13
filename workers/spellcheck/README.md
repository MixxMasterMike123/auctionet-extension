# Auctionet Spellcheck Backend (Cloudflare Worker + D1)

Shared spellcheck store for the Chrome extension. Replaces the previous
Supabase-backed `spellcheck_cache` / `spellcheck_ignored` tables (Supabase free
tier auto-pauses → unreliable). D1 never pauses; reads are public; writes are
open but rate-limited and shape-validated.

## One-time deploy

Run these from `workers/spellcheck/`. You must be logged into the **Stadsauktion**
Cloudflare account in the CLI.

```bash
# 1. Authenticate the CLI (opens a browser — pick the Stadsauktion account)
npx wrangler login

# 2. Create the D1 database
npx wrangler d1 create auctionet-spellcheck
#    → copy the printed  database_id  into wrangler.toml (replace PASTE_DATABASE_ID_HERE)

# 3. Create the tables in the remote DB
npx wrangler d1 execute auctionet-spellcheck --remote --file=schema.sql

# 4. Deploy the Worker
npx wrangler deploy
#    → note the deployed URL, e.g.  https://auctionet-spellcheck.<subdomain>.workers.dev
```

Then paste that Worker URL into the extension popup (Spellcheck backend URL field),
which stores it in `chrome.storage.local.spellcheckWorkerUrl`.

## Smoke test

```bash
BASE=https://auctionet-spellcheck.<subdomain>.workers.dev

curl "$BASE/health"
# {"ok":true,"service":"spellcheck",...}

# write + read a cache row
curl -X POST "$BASE/cache" -H 'Content-Type: application/json' \
  -d '{"item_id":1,"text_hash":"abc","results":[{"word":"hte","correction":"the"}]}'
curl "$BASE/cache?item_id=1&hash=abc"

# ignored
curl -X POST "$BASE/ignored" -H 'Content-Type: application/json' -d '{"item_id":1}'
curl "$BASE/ignored"
curl -X DELETE "$BASE/ignored?item_id=1"

# whitelist (POST same word 3× → promotes to active)
curl -X POST "$BASE/whitelist" -H 'Content-Type: application/json' -d '{"word":"Rococo"}'
curl "$BASE/whitelist?status=all"
```

## API

| Method | Path | Body / Query | Purpose |
|---|---|---|---|
| GET  | `/cache?item_id=&hash=` | — | results (200) or 404 if missing/stale |
| POST | `/cache` | `{item_id, text_hash, results[]}` | upsert results |
| GET  | `/ignored` | — | array of ignored item_ids |
| POST | `/ignored` | `{item_id}` | mark item ignored |
| DELETE | `/ignored?item_id=` | — | un-ignore |
| GET  | `/whitelist?status=active` | `status=active\|pending\|rejected\|all` | whitelist words |
| POST | `/whitelist` | `{word, confidence?, added_by?, seed?}` | add/increment; auto-promotes at threshold |
| POST | `/whitelist/status` | `{word, status}` | review view: promote/reject/un-decide a word |
| GET  | `/health` | — | liveness |

Auth: bearer token when the `SPELLCHECK_API_TOKEN` secret is set (see below);
otherwise open. Writes: rate-limited per IP (120/min) + payload validated
(results entries `{word, correction}` 1-100 chars each, extra keys stripped;
`text_hash` ≤ 64 chars; `checked_by` truncated to 80; POST bodies > 256 KB → 413).
`GET /ignored` and `GET /whitelist` are capped at 5000 rows; `added_by` is only
returned to authenticated callers.

## Authentication & rollout

The Worker supports a shared bearer token. It is **only enforced when the
`SPELLCHECK_API_TOKEN` secret is set** — without it the Worker runs in open mode
(as before) and `GET /health` returns the header `X-Spellcheck-Auth: open`.
`OPTIONS` and `GET /` / `GET /health` are always public.

Roll out in this order so no install is locked out:

```bash
# 1. Generate a token
openssl rand -hex 32

# 2. On EVERY machine: extension popup → Stavningsbackend →
#    "Spellcheck Worker-token (valfri)" → paste token → Spara stavningsbackend
#    (stored in chrome.storage.local.spellcheckWorkerToken)

# 3. Then, from workers/spellcheck/, set the secret
#    (env -u is required in this project — ~/.zshenv token is for another account)
env -u CLOUDFLARE_API_TOKEN npx wrangler secret put SPELLCHECK_API_TOKEN

# 4. Deploy
env -u CLOUDFLARE_API_TOKEN npx wrangler deploy
```

Verify: `curl -i "$BASE/health"` should no longer show `X-Spellcheck-Auth: open`,
`curl "$BASE/ignored"` should return 401, and with
`-H "Authorization: Bearer $TOKEN"` it should succeed. Any install without the
token will then get 401s (publication scanner shows the shared backend as error).

## Whitelist promotion policy

In `src/index.js` the threshold depends on the flag's `confidence`
(classified client-side in `modules/spellcheck-confidence.js`):
`PROMOTE_AT_DIFFERENT_WORD = 1` — a suggestion that's a different word
(bemålning→oljemålning) is a near-certain false positive, promoted on the
first dismissal. `PROMOTE_AT_NEAR_EDIT = 3` — a plausible near-edit
(byrä→byrå) needs 3 independent dismissals before going global.

## Local dev

```bash
npx wrangler d1 execute auctionet-spellcheck --local --file=schema.sql
npx wrangler dev   # serves on http://localhost:8787 against a local D1
```

## Pre-seeding the whitelist

Bulk-load known-good Swedish auction vocabulary (brands, materials, period
styles, auction terms) so LanguageTool's false positives on these never
surface. One-time, idempotent, paced to respect the rate limit (~80s):

```bash
node seed.mjs https://auctionet-spellcheck.<sub>.workers.dev
node seed.mjs <url> --dry-run    # preview the ~146 words without posting
```

Seeded words go straight to `status='active'`. Re-running is safe — it never
clobbers a word a human already promoted or rejected via the review view.

## Consensus dictionary (Phase 2, deployed 2026-12-12)

The same Worker crawls the public Auctionet API and publishes the spellcheck
dictionary the extension uses. Spec: `docs/consensus-dictionary/BUILD-SPEC.md` §8.

| Cron (UTC) | Job | What |
|---|---|---|
| `7 * * * *` | crawl | 120 API pages (200 lots each) → `dict_items` (dedupe) + `dict_counts` (word × house) |
| `40 2 * * *` | compile | `dict_counts` → JSON in R2 `dictionary/v{N}.json` + `dictionary/latest.json`, only if the sanity check passes |
| `20 3 * * 1` | discover | houses from live listings → `dict_houses`, crawl rows; re-opens each house's newest-lots row (refresh) |

Requires **Workers Paid** on the Stadsauktion account (CPU limit, subrequests, D1 write volume).
Tables: `schema-dictionary.sql`. R2 bucket: `auctionet-dictionary` (binding `DICT`).

Public: `GET /dictionary` (JSON, ETag `"vN"`), `GET /dictionary/version` (pointer + last failed compile + crawl progress).
The extension checks the version at most every 12 h and falls back to its bundled copy.

Manual runs (admin token in the gitignored `workers/spellcheck/.admin-token`, Worker secret `DICT_ADMIN_TOKEN`):

```bash
curl -X POST https://auctionet-spellcheck.micke-016.workers.dev/dictionary/admin \
  -H "Authorization: Bearer $(cat .admin-token)" -H 'Content-Type: application/json' \
  -d '{"job":"crawl","pages":20}'      # or {"job":"discover"} / {"job":"compile"} / {"job":"compile","force":true}
```

A compile is **not** published when the sv word count drops below 90 % of the
current version, or a control word comes out wrong under the extension's own
`isKnown` (known: slitage, diameter, komposition, remmare, passepartout,
ädelstenar; not known: slitag, kompostion, diamater). The reason is logged in
`dict_versions.note` and shown in `GET /dictionary/version` → `last_failed`.
The API caps every query at 10 000 results; houses with more history are also
crawled per leaf category (≈98 % coverage for Stadsauktion).

## Publiceringskontroll rule switches and levels (2026-12-12)

Each rule that can stop an item from being "Klar" has its own switch. The switches are one shared setting: every machine reads them from `GET /config` when the card loads, with no release and no rescan. Red spelling errors and published items with errors always count.

| Switch | Values | Default |
|---|---|---|
| `gold_weight` | `false` (off), `true` (every gold item), or a number: on from that estimate in kr | off |
| `desc_short` | same | off |
| `photos` | same (3 photos or fewer) | off |
| `split_compound` | same. Särskrivning ("vit guld" → vitguld) and the missing hyphen ("vit och rödguld") | **on** |

The five levels are presets: the order the house expects to raise the bar in. A level sets `gold_weight`, `desc_short` and `photos`, and never touches `split_compound`.

| Level | Stops "Klar" | Move on when |
|---|---|---|
| 1 | Red spelling errors, published items with errors | 3–4 weeks with the list cleared daily, and spelling false alarms below 20 % (on at least 30 decisions) |
| 2 | + gold without weight | The valuers have agreed the weight rule |
| 3 | + short description from 10 000 kr | A written description standard is agreed |
| 4 | + 3 photos or fewer from 10 000 kr | The photo routine and capacity are in place |
| 5 | The thresholds drop to 3 000 kr | The earlier levels run without friction |

Every change needs the admin token in the gitignored `.admin-token` file:

```bash
# Apply a level (keeps split_compound as it is)
curl -s -X POST https://auctionet-spellcheck.micke-016.workers.dev/config \
  -H "Authorization: Bearer $(cat workers/spellcheck/.admin-token)" \
  -H 'content-type: application/json' -d '{"ruleLevel":2}'

# Change single switches, e.g. photos from 10 000 kr before the description rule
curl -s -X POST https://auctionet-spellcheck.micke-016.workers.dev/config \
  -H "Authorization: Bearer $(cat workers/spellcheck/.admin-token)" \
  -H 'content-type: application/json' -d '{"rules":{"photos":10000}}'

# Turn särskrivning off if it misfires
curl -s -X POST https://auctionet-spellcheck.micke-016.workers.dev/config \
  -H "Authorization: Bearer $(cat workers/spellcheck/.admin-token)" \
  -H 'content-type: application/json' -d '{"rules":{"split_compound":false}}'
```

`GET /config` returns `{ rules, preset, ruleLevel, updated_at }`. `preset` is the level the switches match, or `null` for a mix; the panel then says "Egna regler". `ruleLevel` is for extensions from before the switches: the highest level the switches cover, so an old machine never enforces more than is switched on.

Switches that are off still show as a quiet "ⓘ N tips" on the row. They are also measured: each queue item is reported once to `POST /pub/seen` with the rules it would trigger at the full standard, plus group tags (`seg_all`, `seg_gold`, `seg_3k`, `seg_10k`).

`GET /pub/rules?days=30` returns the counts. Trusted reviewers see them under "Regelnivå och statistik", for example "Guld utan vikt: 14 av 61 guldföremål (23 %)". Those are the numbers to bring to the valuers before raising the level.

### Särskrivning

- The curated pairs are `COMPOUNDS` in `modules/consensus-spellcheck.js`. The nightly compile copies them into the dictionary JSON as `compounds` (versioned). A served list with a higher version wins over the bundled one.
- A generic rule runs in log-only mode: any two neighbouring words whose joined form is in at least 20 Swedish houses ("total vikt" → totalvikt). It never shows on an item. Each hit is stored once per item in `pub_pair_seen` (sent with `POST /pub/seen`), and the most common pairs are listed under the statistics table.
- Review the generic log after 2–3 weeks. Move real errors into `COMPOUNDS` (bump its `version`), and stop-list patterns that misfire.
- Approving a pair ("Ordet är rätt") whitelists the pair as written ("vit guld"), never its single words. `POST /whitelist` accepts up to four words separated by single spaces ("vit och röd guld").
- Events use `rule_id` `split_compound` and `compound_hyphen`, so the weekly table shows their false-alarm share in its own column.

The tables are `pub_config`, `pub_rule_seen` and `pub_pair_seen`, defined in `schema-pub.sql`.

**Deploy order:** apply `schema-pub.sql` first, then deploy the Worker. The file is safe to re-run. A Worker deployed before the table exists still stores tag counts, but drops the generic pairs until the table is there.

```bash
cd workers/spellcheck
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler d1 execute auctionet-spellcheck --remote --file=schema-pub.sql
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy
```

## Published lots (live spellcheck, 2026-12-12)

The Publiceringskontroll checks the unpublished queue. This job checks the lots that are already **live** on auctionet.com, so errors that slipped through (over a weekend, say) are still caught. Code: `src/published.js`.

Each run reads every live Stadsauktion lot (`/api/v2/items.json?company_id=48`, all pages) and runs the same rule chain as the extension's scanner: `checkText` with the latest R2 dictionary, the curated map and safe words from `modules/swedish-spellchecker.js`, the shared whitelist and rejected words (`spellcheck_whitelist`), and LanguageTool as confirmer. Then `spellIssue` and `levelIssues` apply the rule switches from `GET /config`. Only spelling is checked:

- **Shown:** red spelling, missing spaces, särskrivning (`split_compound`), the missing hyphen (`compound_hyphen`), curated corrections.
- **Logged, never shown:** grey `spell_kontrollera`. It is stored in `grey_json` on rows that also have a red issue, and listed in the run log.

The public title is "ARTIST NAME. title". The artist is split off before the check: two or more upper-case words before ". ", with no digits and no comma. It is passed to `checkText` as the artist, like the extension's artist field.

LanguageTool (the free public API) only gets lots whose text is new or changed. Results are cached per lot in `pub_live_texts`. Lots are batched up to about 18 KB per request and paced to at most 20 requests and about 75 KB per minute. If a batch fails, its lots count as `unchecked` for that run. They are checked without the confirmer, so only curated, rejected, särskrivning and missing-space flags can appear. An unchecked run never closes an open row.

**Cron:** `30 4,5,10,11 * * *` (UTC). It runs only when it is 06:xx or 12:xx in Stockholm, so the scans happen at 06:30 and 12:30 local time in both winter and summer. Weekends are included. The other trigger of each pair logs "skipped" and returns.

### Status rules (`pub_live_issues`, one row per lot that has ever had a red issue)

| Situation | Result |
|---|---|
| Red issues, no row or row not open | `open`, `first_seen` = now, `fixed_at` = null |
| Red issues, row open | issues, grey, `last_seen`, title/estimate/bids/end time and `fp` refreshed |
| No red issues, row open, LanguageTool checked | `fixed` (with `fixed_at`) only if the fingerprint `fp` is unchanged and every flagged word is gone from the text; otherwise `cleared` (dictionary, whitelist, rule switch or LanguageTool change). Cleared rows are never counted as fixes. |
| No red issues, row open, unchecked | stays `open` |
| Full run, open row whose lot is no longer live | `ended` (not a fix). Skipped for one run if the list changed while it was being paged. |
| Single-item run | updates only that lot; never ends other rows |

`fp` = dictionary version, compounds version, `CHECK_VERSION`, curated map size, `rules.split_compound`, and the Worker's own check version.

If any API page fails (HTTP error, network error or bad JSON), the run is recorded as failed and `pub_live_issues` is not touched. The previous results stay.

**Runs** (`pub_live_runs`): a run that started less than 10 minutes ago and has not finished holds the lock, and a second run gets 409. A manual run cannot start within 60 s of the previous manual or item run, and an item run (one lot, sent when a reviewer comes back from fixing it) not within 5 s (429). This guards the route while the token rollout is pending. A run that never finished is shown as `interrupted`.

### Routes (behind the general token, like `/pub/*`)

```bash
BASE=https://auctionet-spellcheck.micke-016.workers.dev
AUTH="Authorization: Bearer $SPELLCHECK_API_TOKEN"   # omit while the Worker is in open mode

# Run now (synchronous). The body must be JSON, so send {} for a full run.
curl -s -X POST "$BASE/published-scan/run" -H "$AUTH" -H 'content-type: application/json' -d '{}'
# One lot only (the live list is still fetched: there is no single-lot endpoint)
curl -s -X POST "$BASE/published-scan/run" -H "$AUTH" -H 'content-type: application/json' -d '{"item_id":5615627}'
#   200 { ok: true, run: { id, kind, started_at, finished_at, lots, flagged, unchecked, opened, fixed, cleared, ended, … } }
#   409 { error: "already running" }   429 { error: "too soon" }
#   502 { ok: false, error: "auctionet api unavailable" }  (results unchanged)

# Results for the extension. ?now=ISO only moves the time windows (tests, simulation); it changes nothing.
curl -s "$BASE/published-scan/results" -H "$AUTH"
curl -s "$BASE/published-scan/results?now=2026-12-14T07:00:00Z" -H "$AUTH"
```

`GET /published-scan/results` returns `{ lastRun, lastOk, rows, weekend, last7, weeks }`:

- `lastRun` and `lastOk` come from full runs only (`cron` or `manual`). An item run updates its lot's row but is never reported here.
- `rows` are the open rows, sorted by `ends_at` and then by estimate (highest first).
- `weekend` is set only on a Monday in Stockholm. It covers Saturday 00:00 to Monday 00:00, Stockholm time (DST-correct). `found` is rows first seen in that window; `fixed` is those of them now fixed.
- `last7` is the same for the last 7 days.
- `weeks` lists the last 6 ISO weeks (`"2026-W50"`, Stockholm dates). `found` counts `first_seen` in each week and `fixed` counts `fixed_at` in each week.

### Deploy order

Apply the schema first: the three tables (`pub_live_issues`, `pub_live_texts`, `pub_live_runs`) are in `schema-pub.sql`, which is safe to re-run. Then deploy, which also registers the new cron.

```bash
cd workers/spellcheck
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler d1 execute auctionet-spellcheck --remote --file=schema-pub.sql
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy
```

The first run sends every live lot to LanguageTool (about 600 lots, ~85 KB), which takes 1–2 minutes because of the pacing. Later runs only send new or changed lots. Tests: `node workers/spellcheck/test/published.test.mjs`. They use no network; D1 runs on node:sqlite.
