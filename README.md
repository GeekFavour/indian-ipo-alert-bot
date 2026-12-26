# Indian Mainboard IPO Alert Bot

Automated serverless **Indian Mainboard IPO** monitoring bot and read-only analytics dashboard built on **Cloudflare Workers**, **Cloudflare Cron Triggers**, **Cloudflare D1**, and **TypeScript**.

- **Production Dashboard:** https://indian-ipo-alert-bot.geekfavour.workers.dev/
- **GitHub Repository:** https://github.com/GeekFavour/indian-ipo-alert-bot

---

## 1. Project Overview

This application monitors active **Indian Mainboard equity IPOs** and delivers automated threshold alerts when **Qualified Institutional Buyers (QIB)** subscription reaches or exceeds **100x** on an issue's closing date in **IST (`Asia/Kolkata`)**.

Key design rules:

- **Mainboard equity IPOs only:** SME IPOs, Debt/NCD issues, FPOs, InvITs, and REITs are strictly excluded.
- **Threshold alerting:** Triggers only when `QIB >= 100x` on the IPO's closing date (`Asia/Kolkata`).
- **Snapshot-based monitoring:** Runs strictly twice daily (`1:00 PM IST` and `3:00 PM IST`) with no continuous polling or background loops.
- **Serverless Cloudflare stack:** Single Cloudflare Worker serving both scheduled alert logic and Workers Static Assets, backed by Cloudflare D1.

> **Data Notice:** Displayed subscription figures are scheduled point-in-time snapshots captured at 1:00 PM IST and 3:00 PM IST, not continuous real-time market feeds.

---

## 2. Live Dashboard

**URL:** https://indian-ipo-alert-bot.geekfavour.workers.dev/

The single-page **IPO Monitor India** dashboard provides a responsive, read-only view across five sections:

- **Today's Closing IPOs:** Mainboard equity IPOs closing today in `Asia/Kolkata`, showing opening/closing dates, price band, QIB/NII/Retail/Overall multiples, data source, last updated IST timestamp, and `100x` threshold status (highlighted in green when crossed).
- **Active IPOs:** All currently open Mainboard equity IPOs (even if closing on upcoming dates), sortable by closing date, QIB multiple, overall multiple, or company name.
- **Last 7 Days:** Historical D1 subscription snapshots over the last 7 calendar days with an IPO selector and an inline SVG chart plotting actual captured QIB snapshots against the `100x` threshold line (no synthetic data points).
- **Execution History:** Last 10 scheduled or administrative executions (`1 PM IST`, `3 PM IST`, `Manual`), showing evaluated IPO counts, triggered alerts, status, and sanitized error summaries.
- **Notification Channel Status & Controls:** Displays `Threshold: 100x QIB`, next scheduled IST run, independent `WhatsApp` and `Telegram` status pills, and a **Refresh View** button.

**Read-Only Refresh Behaviour:** Refreshing the browser or clicking **Refresh View** queries only persisted Cloudflare D1 records via `GET /api/dashboard` and `GET /api/history`—it never triggers external IPO market API requests.

---

## 3. Architecture

- **Runtime & Static Hosting:** Cloudflare Workers (`src/index.ts`) + Workers Static Assets (`public/`).
- **Scheduler:** Cloudflare Cron Triggers (`30 7,9 * * *` UTC).
- **Database:** Cloudflare D1 (`DB` binding, migrations in `migrations/`).
- **Data Provider:** [ipos.markets](https://ipos.markets/api-docs) consolidated NSE/BSE feed (`/data/overview.json` and `/api/v1/subscription?symbol=...`) wrapped behind provider interfaces (`IpoCatalogProvider` in `src/ipo-provider.ts`, `SubscriptionDataProvider` in `src/subscription-provider.ts`).
- **Validation & Filtering:** Runtime schema checks, IPO identity matching, BSE-only rejection, `subscription_pending` rejection, QIB bid/offered consistency checks, and 30-minute `as_of` freshness validation (`src/validation.ts`, `src/filters.ts`).
- **Notification Dispatcher (`src/scheduler.ts`):** Evaluates and tracks channels independently per `(ipo_id, threshold, channel)`:
  - **Telegram Bot API (`src/telegram.ts`):** LIVE.
  - **Meta WhatsApp Cloud API (`src/notification.ts`):** Integrated, currently in dry-run mode.

```mermaid
flowchart TD
    Cron["Cloudflare Cron Trigger (30 7,9 * * * UTC)"] --> Worker["Cloudflare Worker (src/index.ts -> src/scheduler.ts)"]
    Worker --> Catalog["ipos.markets Catalog (/data/overview.json)"]
    Catalog --> Filter["Mainboard Equity & IST Closing Filter (src/filters.ts)"]
    Filter --> SubAPI["ipos.markets Subscription API (/api/v1/subscription)"]
    SubAPI --> Validate["Schema, Consistency & <= 30m Freshness Checks (src/validation.ts)"]
    Validate --> D1["Cloudflare D1 (ipos, snapshots, notifications, execution_logs)"]
    Validate -->|"QIB >= 100x on Closing Day"| Dispatch["Independent Channel Dispatcher"]
    Dispatch -->|"LIVE"| Telegram["Telegram Bot API (src/telegram.ts)"]
    Dispatch -->|"DRY RUN"| WhatsApp["Meta WhatsApp Cloud API (src/notification.ts)"]

    Browser["Browser (IPO Monitor India)"] -->|"GET /"| Assets["Workers Static Assets (public/)"]
    Browser -->|"GET /api/dashboard, /api/history"| ReadAPI["Worker Read-Only D1 Queries"]
    ReadAPI --> D1
```

---

## 4. Scheduled Execution

- **Schedule:** Exactly twice daily — **1:00 PM IST** (`07:30 UTC`) and **3:00 PM IST** (`09:30 UTC`).
- **Cron Expression (`wrangler.jsonc`):** `30 7,9 * * *`
- **Timezone:** `Asia/Kolkata` (`Intl.DateTimeFormat`) is used for all closing-date comparisons, execution classification (`1PM_IST` / `3PM_IST`), and displayed timestamps.
- **No Continuous Polling:** The Worker runs only on these two scheduled triggers (or an authenticated administrative `POST /admin/run`).

During each execution (`runIpoAlertCycle` in `src/scheduler.ts`):

1. Fetches active/recently closed issues from `ipos.markets` and reconciles closed issues in D1 (`markStaleOpenIposClosed`).
2. Filters to **Mainboard equity IPOs** (excluding SME, debt, FPO, InvIT, and REIT issues).
3. Refreshes D1 `subscription_snapshots` for active open Mainboard IPOs if upstream `as_of` data is fresh (`<= 30` minutes) and passes consistency checks.
4. For each Mainboard IPO whose closing date is **today (`Asia/Kolkata`)**, checks `QIB >= 100x`.
5. If eligible, atomically claims independent per-channel notification slots in D1 and dispatches alerts without duplicates.

---

## 5. Telegram Notifications – LIVE

Telegram notifications are **LIVE** in production via bot **`@indian_ipo_alert_bot`**.

- **API:** Official [Telegram Bot API](https://core.telegram.org/bots/api) `sendMessage` endpoint (`https://api.telegram.org/bot<TOKEN>/sendMessage`).
- **Formatting & Escaping:** Uses `parse_mode: "HTML"` with strict escaping of `&`, `<`, and `>` (`escapeTelegramHtml` in `src/telegram.ts`) so dynamic company names and source tags cannot break message formatting.
- **Independent Tracking & Idempotency:** Tracked in D1 under `channel = 'telegram'` with `UNIQUE(ipo_id, threshold, channel)`. Once sent for an IPO and threshold (e.g., at 1:00 PM IST), subsequent runs (e.g., 3:00 PM IST) suppress duplicates.
- **Timeout & Error Handling:** Uses a 10-second `AbortController` timeout, checks both HTTP status and Telegram's `ok: true` / `result.message_id` payload, marks failed deliveries as `FAILED` for safe retry, and redacts tokens and chat IDs from logs and errors.
- **Configuration (`wrangler.jsonc`):**
  - `TELEGRAM_ENABLED="true"`
  - `TELEGRAM_DRY_RUN="false"`
- **Required Cloudflare Worker Secrets:**
  - `TELEGRAM_BOT_TOKEN`
  - `TELEGRAM_CHAT_ID`

---

## 6. WhatsApp Notifications – Integration Available, Dry Run

The official **Meta WhatsApp Cloud API** integration (`src/notification.ts`, Graph API `v25.0`) is implemented and tested, and remains in **dry-run mode** while Meta Business verification and Utility template approval are pending.

- **Current Configuration (`wrangler.jsonc`):**
  - `WHATSAPP_DRY_RUN="true"`
  - `WHATSAPP_API_VERSION="v25.0"`
- **Built-in Safeguards:** E.164 recipient normalization/validation, Phone Number ID & template name validation, Meta body parameter sanitization (`9` variables for Utility template `indian_ipo_qib_alert`), independent D1 slot tracking (`channel = 'whatsapp'`), 10-second timeout, and token/phone redaction.
- **Required Cloudflare Worker Secrets (configure via Wrangler when ready):**
  - `WHATSAPP_ACCESS_TOKEN`
  - `WHATSAPP_PHONE_NUMBER_ID`
  - `WHATSAPP_RECIPIENT_NUMBER` (E.164 digits without `+`)
  - `WHATSAPP_TEMPLATE_NAME` (approved Utility template, e.g., `indian_ipo_qib_alert`)
- **Activating Live WhatsApp Later:**
  1. Complete Meta Business / WhatsApp Business Account setup, register a dedicated sender number, obtain recipient opt-in, and get the 9-parameter Utility template approved.
  2. Store the 4 secrets using `npx wrangler secret put <SECRET_NAME>`.
  3. Set `"WHATSAPP_DRY_RUN": "false"` in `wrangler.jsonc` (with explicit approval) and redeploy with `npx wrangler deploy`.

---

## 7. Cloudflare Deployment

### Local Setup & Verification

```bash
npm install
npm test
npm run typecheck
npm run build
```

Apply migrations locally and start a local dev Worker if needed:

```bash
npm run db:migrate:local
npm run dev
```

### Worker Secrets & Remote Deployment

Configure secrets directly with Cloudflare Wrangler (never commit values to `wrangler.jsonc` or Git):

```bash
npx wrangler secret put ADMIN_TRIGGER_TOKEN
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

Apply D1 migrations remotely and deploy:

```bash
npm run db:migrate:remote
npx wrangler deploy
```

---

## 8. Database

Cloudflare D1 database: **`indian-ipo-alert-db`** (migrations in `migrations/`):

### Migrations

1. `0001_initial_schema.sql`: Creates core `ipos`, `subscription_snapshots`, `notifications`, and `execution_logs` tables and primary indexes.
2. `0002_dashboard_fields.sql`: Adds `price_band` and `issue_status` to `ipos`, plus indexes for dashboard active-IPO and 7-day snapshot queries.
3. `0003_snapshot_dedup.sql`: Removes any duplicate `(ipo_id, retrieved_at)` rows and adds unique index `idx_snapshots_unique_ipo_retrieved` so repeated runs within the same upstream capture window never duplicate snapshots.
4. `0004_notification_channels.sql`: Backward-compatible migration rebuilding `notifications` with `channel` (`'whatsapp' | 'telegram'`), `external_message_id`, and `UNIQUE(ipo_id, threshold, channel)` while preserving existing WhatsApp notification records.

### Main Tables

- `ipos`: Mainboard issue metadata (`ipo_id`, `symbol`, `company_name`, `issue_category`, `opening_date`, `closing_date`, `price_band`, `issue_status`, `last_updated`).
- `subscription_snapshots`: Historical category-wise multiples (`qib_subscription`, `nii_subscription`, `retail_subscription`, `overall_subscription`, `data_source`, `retrieved_at`, `created_at`).
- `notifications`: Per-channel delivery state and idempotency ledger (`ipo_id`, `threshold`, `channel`, `notification_status`, `sent_at`, `whatsapp_message_id`, `external_message_id`, `error_message`).
- `execution_logs`: Scheduled and manual execution audit log (`execution_id`, `execution_timestamp`, `execution_type`, `ipos_evaluated`, `alerts_sent`, `execution_status`, `error_details`).

---

## 9. Security

- **Secrets Isolation:** All API tokens, phone numbers, chat IDs, and admin tokens live exclusively in Cloudflare Worker Secrets (`wrangler secret put`). `.gitignore` excludes `.env*`, `.dev.vars*`, `.wrangler/`, `node_modules/`, `dist/`, `*.pem`, and `*.key`.
- **Authenticated Admin Endpoints:** `POST /admin/run` and `GET /admin/logs` fail closed (`503` when `ADMIN_TRIGGER_TOKEN` is unset) and enforce constant-time SHA-256 Bearer token comparison (`401` otherwise).
- **Read-Only Public Surface:** `GET /`, `GET /api/dashboard`, `GET /api/history`, and `GET /health` are strictly read-only, validate query parameters (`days` `1–30`, `ipoId` slug regex), and never expose secrets or D1 write paths.
- **Static Asset Hardening (`public/_headers`):** Serves frontend assets with `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin`.
- **Error & Log Redaction:** Notification modules redact bot tokens, access tokens, phone numbers, and chat IDs before logging or storing errors; public execution logs map raw errors to generic summaries (`sanitizePublicError`).
- **Independent Channel Safeguards:** WhatsApp and Telegram execute in separate `try/catch` scopes with separate D1 idempotency keys (`channel`), so an error in one channel never blocks or corrupts the other.

---

## 10. Testing and Validation

The repository includes **48 automated tests across 7 test files** executed via Vitest with mocked API responses and an in-memory `node:sqlite` D1 adapter (no real notifications are sent during tests):

- `tests/filters.test.ts` — IST date boundaries, schedule classification, Mainboard vs SME filtering, `99.99x` / `100x` / `150x` thresholds, missing QIB, and 30-minute staleness checks.
- `tests/notification.test.ts` — WhatsApp formatting, dry-run mode, template payload structure, and HTTP/timestamp error handling.
- `tests/scheduler.test.ts` — 1 PM / 3 PM independence, duplicate suppression, failure recovery, and admin endpoint authentication.
- `tests/dashboard.test.ts` — `/api/dashboard` and `/api/history` D1 queries, zero external fetch on refresh, parameter validation, and frontend asset security checks.
- `tests/audit-scenarios.test.ts` — InvIT/REIT exclusion, provider identity checks, `bse_exchange_only` rejection, QIB `bid`/`times` consistency, `subscriptionPending` status reporting, snapshot deduplication, and Utility wording.
- `tests/whatsapp-integration.test.ts` — Mocked WhatsApp Cloud API delivery, missing-credential failures, E.164 recipient validation, Meta rejections, timeouts, duplicate suppression, and log redaction.
- `tests/telegram.test.ts` — Mocked Telegram Bot API delivery, dry-run/disabled states, HTML escaping, invalid chat IDs, `ok: false` rejections, timeouts, log redaction, dual-channel failure isolation, and backward-compatible migration `0004`.

Validation commands:

- `npm test` — Runs all 48 automated tests.
- `npm run typecheck` — Strict TypeScript check (`tsc --noEmit`).
- `npm run build` — TypeScript check + Wrangler production bundle dry-run (`tsc --noEmit && wrangler deploy --dry-run`).

---

## 11. Current Production Configuration

| Setting | Value |
| --- | --- |
| QIB threshold | `100x` |
| Timezone | `Asia/Kolkata` |
| Schedule | `1:00 PM` and `3:00 PM IST` (`30 7,9 * * *` UTC) |
| Telegram | **LIVE** (`TELEGRAM_ENABLED=true`, `TELEGRAM_DRY_RUN=false`) |
| WhatsApp | **DRY RUN** (`WHATSAPP_DRY_RUN=true`) |
| Data freshness | `30 minutes` (`MAX_DATA_AGE_MINUTES=30`) |
| Dashboard | Public read-only (`https://indian-ipo-alert-bot.geekfavour.workers.dev/`) |

Live Telegram notifications are sent only when an IPO passes all eligibility rules (Mainboard equity IPO, closing today in `Asia/Kolkata`, `QIB >= 100x`, fresh `<= 30` min consolidated data, consistent provider payload, and no prior Telegram notification sent for that IPO and threshold).
