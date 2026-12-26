# Indian Mainboard IPO Alert Bot & Dashboard

Automated, serverless Indian **Mainboard IPO** monitoring bot and read-only single-page analytics dashboard (**IPO Monitor India**) built on **Cloudflare Workers**, **Cloudflare Cron Triggers**, **Cloudflare D1**, **Workers Static Assets**, **TypeScript**, and the **Meta WhatsApp Cloud API**.

- **Live Dashboard & Worker URL:** `https://indian-ipo-alert-bot.geekfavour.workers.dev`
- **Schedule:** Exactly twice daily — **1:00 PM IST** (`07:30 UTC`) and **3:00 PM IST** (`09:30 UTC`) via Cron `30 7,9 * * *`

> **Data Freshness Notice:** Displayed IPO subscription figures are scheduled **point-in-time snapshots** (captured at 1:00 PM IST and 3:00 PM IST), **not** continuous real-time market feeds. Refreshing the dashboard reads only persisted D1 database records and never triggers external IPO API requests.

---

## Architecture

```
Cloudflare Cron Trigger (30 7,9 * * * UTC -> 1:00 PM & 3:00 PM IST)
        │
        ▼
Cloudflare Worker (src/index.ts -> src/scheduler.ts)
  ├── 1. Fetch active IPO catalog (src/ipo-provider.ts -> ipos.markets /data/overview.json)
  ├── 2. Filter Mainboard IPOs & IST closing date (src/filters.ts, Asia/Kolkata)
  ├── 3. Fetch category-wise subscription (src/subscription-provider.ts -> /api/v1/subscription)
  ├── 4. Validate schema, numeric QIB multiple & <= 30-min freshness (src/validation.ts)
  ├── 5. Persist IPOs, snapshots, execution_logs & per-channel idempotency (Cloudflare D1)
  └── 6. Send independent alerts / dry-run logs if QIB >= 100x on closing day:
      ├── WhatsApp Cloud API (src/notification.ts)
      └── Telegram Bot API (src/telegram.ts)

Browser / Client
        │
        ├── GET /                    ──▶ Workers Static Assets (public/index.html, styles.css, app.js)
        └── GET /api/dashboard,      ──▶ Cloudflare Worker ──▶ Read-Only D1 Queries (no external API calls)
            GET /api/history
```

---

## Data Provider

- **Primary Provider:** [ipos.markets](https://ipos.markets/api-docs) (free public REST & JSON dataset aggregating official consolidated NSE + BSE IPO books; no API key, no rate limit, open CORS, 5-minute edge cache).
  - Catalog endpoint: `https://ipos.markets/data/overview.json` (active/closed Mainboard & SME IPOs, opening/closing dates, price bands).
  - Subscription endpoint: `https://ipos.markets/api/v1/subscription?symbol=<symbol-or-slug>` (consolidated QIB, NII, Retail, and overall multiples with ISO `as_of` capture timestamp).
- **Provider Abstraction:** Defined via `IpoCatalogProvider` (`src/ipo-provider.ts`) and `SubscriptionDataProvider` (`src/subscription-provider.ts`) so alternate official sources can be substituted without rewriting business logic.
- **Safety Guarantees:**
  - SME, Debt/NCD, and FPO issues are strictly excluded.
  - Data older than **30 minutes** (`MAX_DATA_AGE_MINUTES`) is rejected before alerting.
  - Overall subscription is **never** substituted for missing QIB subscription.

---

## Cron Schedule

Configured in `wrangler.jsonc`:

```jsonc
"triggers": {
  "crons": ["30 7,9 * * *"]
}
```

- `07:30 UTC` = **1:00 PM IST** (`Asia/Kolkata`)
- `09:30 UTC` = **3:00 PM IST** (`Asia/Kolkata`)

To change the schedule, update `triggers.crons` in `wrangler.jsonc` (in UTC) and run `npm run deploy`.

---

## Database Schema (Cloudflare D1)

Migrations live in `migrations/`:

- `0001_initial_schema.sql`, `0002_dashboard_fields.sql`, `0003_snapshot_dedup.sql`, and `0004_notification_channels.sql`:
  - `ipos`: `ipo_id` (PK), `symbol`, `company_name`, `issue_category`, `opening_date`, `closing_date`, `last_updated`, `price_band`, `issue_status`.
  - `subscription_snapshots`: `id` (PK), `ipo_id` (FK), `qib_subscription`, `nii_subscription`, `retail_subscription`, `overall_subscription`, `data_source`, `retrieved_at`, `created_at`, `UNIQUE(ipo_id, retrieved_at)`.
  - `notifications`: `id` (PK), `ipo_id` (FK), `threshold`, `channel` (`whatsapp` | `telegram`), `notification_status` (`PENDING` | `SENT` | `DRY_RUN` | `FAILED`), `sent_at`, `whatsapp_message_id`, `external_message_id`, `error_message`, `UNIQUE(ipo_id, threshold, channel)` for independent per-channel atomic idempotency.
  - `execution_logs`: `execution_id` (PK), `execution_timestamp`, `execution_type` (`1PM_IST` | `3PM_IST` | `MANUAL` | `OTHER_CRON`), `ipos_evaluated`, `alerts_sent`, `execution_status`, `error_details`.

---

## Local Development & Testing

```bash
npm install
npm run typecheck
npm test
npm run build
npm run db:migrate:local
```

Start a local dev Worker with local D1:

```bash
npm run dev
```

---

## Environment Variables & Secrets

Non-secret configuration (`wrangler.jsonc` `vars`):

| Variable | Default | Description |
| --- | --- | --- |
| `QIB_THRESHOLD` | `"100"` | QIB multiple threshold for WhatsApp alerts |
| `MAX_DATA_AGE_MINUTES` | `"30"` | Maximum allowed age of upstream `as_of` timestamp |
| `TIMEZONE` | `"Asia/Kolkata"` | Target timezone for IPO closing-date checks & display |
| `WHATSAPP_DRY_RUN` | `"true"` | Set `"false"` only after WhatsApp credentials & template are verified |
| `WHATSAPP_API_VERSION` | `"v25.0"` | Meta Graph API version |
| `TELEGRAM_ENABLED` | `"true"` | Enable or disable Telegram notification channel |
| `TELEGRAM_DRY_RUN` | `"true"` | Set `"false"` only after Telegram BotFather token & chat ID are verified |

Worker Secrets (configured exclusively via `npx wrangler secret put <NAME>`, never committed to Git or `wrangler.jsonc`):

- `ADMIN_TRIGGER_TOKEN` — Bearer token protecting `POST /admin/run` and `GET /admin/logs`.
- `WHATSAPP_ACCESS_TOKEN` — Meta WhatsApp Cloud API permanent system-user token.
- `WHATSAPP_PHONE_NUMBER_ID` — Dedicated WhatsApp Business sender Phone Number ID.
- `WHATSAPP_RECIPIENT_NUMBER` — Recipient personal WhatsApp number in E.164 digits without `+` (e.g. `9198XXXXXXXX`).
- `WHATSAPP_TEMPLATE_NAME` — Approved Meta utility template name.
- `WHATSAPP_BUSINESS_ACCOUNT_ID` — Optional WABA ID if needed for Meta management.
- `TELEGRAM_BOT_TOKEN` — Telegram Bot API token obtained from `@BotFather`.
- `TELEGRAM_CHAT_ID` — Numeric personal Telegram Chat ID.

---

## Deployment

```bash
npx wrangler login
npx wrangler d1 create indian-ipo-alert-db
# Update database_id in wrangler.jsonc
npm run db:migrate:remote
npx wrangler secret put ADMIN_TRIGGER_TOKEN
npm run deploy
```

To adjust the QIB threshold later, update `QIB_THRESHOLD` in `wrangler.jsonc` and redeploy (`npm run deploy`).

---

## WhatsApp Cloud API Setup

1. Create a Meta App with **WhatsApp** product enabled in [Meta for Developers](https://developers.facebook.com/).
2. Register a **dedicated WhatsApp Business sender phone number** (do not use personal WhatsApp Web automation).
3. Obtain explicit **recipient opt-in** for your personal WhatsApp number.
4. Create and get approval for a **Utility** template named `indian_ipo_qib_alert` (language `en`) with 9 body variables matching `src/notification.ts`:
   `{{1}}` Company, `{{2}}` Closing Date, `{{3}}` QIB Multiple, `{{4}}` NII Multiple, `{{5}}` Retail Multiple, `{{6}}` Overall Multiple, `{{7}}` Threshold (`100x`), `{{8}}` Data Source, `{{9}}` Retrieved Timestamp (IST).
5. Set secrets via `npx wrangler secret put ...`, change `WHATSAPP_DRY_RUN` to `"false"` in `wrangler.jsonc`, and redeploy.

---

## Monitoring & Troubleshooting

- **Dashboard:** Open `https://indian-ipo-alert-bot.geekfavour.workers.dev` and inspect **Execution History** and **Today** tabs.
- **Direct D1 inspection:**
  ```bash
  npx wrangler d1 execute indian-ipo-alert-db --remote --command "SELECT execution_timestamp, execution_type, ipos_evaluated, alerts_sent, execution_status, error_details FROM execution_logs ORDER BY execution_timestamp DESC LIMIT 10;"
  ```
- **Stale data errors outside market hours:** Upstream `ipos.markets` publishes live updates during NSE/BSE market windows; runs outside market hours (>30 min after last capture) are intentionally rejected by the freshness guard (`MAX_DATA_AGE_MINUTES=30`) to prevent alerts on stale data.

---

## Estimated Monthly Running Costs

- **Cloudflare Workers (Free Plan):** ~60 scheduled invocations/month + lightweight dashboard API reads (Free tier: 100,000 requests/day) → **\$0.00/month**.
- **Cloudflare D1 (Free Plan):** Minimal reads/writes twice daily + occasional dashboard views (Free tier: 5M rows read/day, 100k rows written/day, 5 GB storage) → **\$0.00/month**.
- **ipos.markets API:** Free, no key, no rate limit → **\$0.00/month**.
- **Meta WhatsApp Cloud API (India Utility messages):** Pay-per-delivered template conversation per Meta's India rate card (~₹0.115–₹0.15 INR / ~\$0.0014 USD per Utility message; only triggered once per IPO crossing 100x QIB on closing day — typically **< \$0.05/month**).
