# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary (Publiceringskontroll):** a few reviewers at Stadsauktion Sundsvall (Micke and one or two trusted colleagues). They are auction professionals, not technical users. They glance at the publication queue throughout the day, between other tasks, and handle a few items at a time rather than working a long session.
- **Secondary:** the cataloguers whose listings get flagged. Many resist quality tooling ("it's not needed") and don't connect thin descriptions with lots selling at the minimum bid or coming back unsold (återrop).
- **Other surfaces in the extension** (edit page, valuation requests, analytics) serve cataloguers and management; this file records product truth for the extension as a whole, with Publiceringskontroll as the current focus.

## Product Purpose

A Chrome extension that augments the Auctionet admin for Stadsauktion Sundsvall with cataloguing help, quality control, market data and analytics. Publiceringskontroll checks the items waiting to be published and helps the reviewers catch what would hurt a sale: too few photos on valuable items, missing gold weight, real spelling errors. Success means valuable items are published ready, fewer lots come back unsold, and the reviewers trust the list because it is right most of the time.

## Positioning

It works inside the admin pages the house already uses, and its spelling check knows auction vocabulary from tens of thousands of real Auctionet listings across 80+ houses, a word many houses use counts as a real word, so it does not nag about trade terms the way a general spellchecker does.

## Operating Context

- Runs on `auctionet.com/admin`; Publiceringskontroll is a card injected into the admin dashboard (`/admin/sas`) and must sit alongside Auctionet's own page styles.
- The scan runs in the background every 30 minutes on machines that enable it; reviewers open the dashboard and act on the list. Fixes are made on Auctionet's own edit page, the dashboard never edits listings itself.
- Distributed as an unpacked extension on about three machines, updated by hand.
- Swedish UI.

## Capabilities and Constraints

- Vanilla JavaScript, no framework, no build step; ES modules; Manifest V3 service worker.
- Styling uses the project's design tokens in `styles/tokens.css` (`--aet-*`); the analytics page keeps its own `--ad-*` tokens.
- Spelling has two tiers: **Stavfel** (confident, with a suggested fix) and **Kontrollera** (unknown word, no confident fix). Kontrollera words are informational: they never block an item from counting as done, and only machines marked as trusted reviewers (popup setting) may approve them, because approvals train the shared dictionary. Anyone may mark a Stavfel word as correct, after a one-time confirmation for a new word.
- **Raise the bar step by step** (decided 2026-12-12 after the first live run, when 48 of 55 items had a photo warning).
  - One shared rule level, 1 to 5, lives in the Worker (`GET /config`, set with the admin token) and decides what stops "Klar" on every machine:
    1. Red spelling errors and published items with errors.
    2. Plus gold without weight.
    3. Plus short description from 10 000 kr.
    4. Plus 3 photos or fewer from 10 000 kr.
    5. The thresholds drop to 3 000 kr.
  - Rules that are not active yet show only as a collapsed "ⓘ N tips". They are never a coloured badge and never appear on "Klar" rows.
  - They are still measured, so each step can be argued with the house's own numbers.
  - Photos are the photographer's job, in the **Fotokö** (sorted by value). They only stop "Klar" once the photo switch is on (level 4).
  - Tabs: Att åtgärda (always opened first, never a remembered tab), Fotokö, Klara and **Publicerade med fel**. Ignorerade shows only when it has items.
  - Publicerade med fel holds lots already live on auctionet.com with red spelling errors. The Worker checks them at 06:30 and 12:30 every day. Lots ending within 24 h or worth ≥ 3 000 kr also top Att åtgärda. A spelling fix on a live lot is not a substantial change, so it need not be pushed to bidders.
  - Att åtgärda has two sections. "Måste rättas" comes first, or "Allt klart att publicera" when nothing is red. Below it, "Ord att kontrollera" is collapsed unless an item is ≥ 3 000 kr.
  - The tab count is red items only, plus a quiet "· N att kontrollera".
- Shared state lives in a Cloudflare Worker + D1 (whitelist, ignored items, spellcheck cache, dictionary); there is no user login.
- Terminology: återrop (unsold, returned to seller), utrop/minbud (starting / minimum bid), katalogisering (cataloguing), publiceringskö (publication queue), Stavfel, Kontrollera.

## Brand Commitments

- Voice: a warm coach in plain Swedish. Give credit for what is fixed, never blame, frame the work as nearly done ("Nästan klart: 3 föremål kvar"). Numbers and labels stay concrete.

## Evidence on Hand

- `PUBLICERINGSKONTROLL-MANUAL.md`: how the scanner behaves and measured accuracy (2026-12-12).
- `docs/consensus-dictionary/`: dictionary spec, frozen test lots and labels.
- The 2026-12-12 queue of 62 items (dashboard screenshots).
- No user research, testimonials or usage analytics beyond these exist; do not invent them.

## Product Principles

1. **Right before loud.** A flag must be worth acting on; a tool that is wrong most of the time gets ignored.
2. **Value decides urgency.** A 22 000 kr item with a problem comes before an 800 kr one.
3. **Every click fixes something or teaches something correctly.** No action may quietly teach the system the wrong thing.
4. **Credit, not criticism.** Show progress and fixes; never rank people by their errors.
