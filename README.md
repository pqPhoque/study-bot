# study-bot

Minimal, zero-runtime-dependency Cloudflare Worker Telegram study assistant powered by **Cloudflare D1** and **Gemini** (`gemini-3.5-flash-lite`).

- Accepts text, photos, voice, audio, documents, and forwarded messages in DM.
- Batches incoming messages with a 25s debounce and routes them into forum topics by subject.
- Maintains a pinned minimalist **deadlines dashboard** and a separate **session dashboard** (exams/credits).
- Sends a morning digest (overdue / next 3 days) and a Sunday weekly digest.
- Instant Q&A over active tasks via `/ask <question>` or `?<question>`.

## Prerequisites

- [Node.js](https://nodejs.org/) and `npm`
- [Cloudflare](https://dash.cloudflare.com/) account (Workers + D1)
- Telegram bot token from [@BotFather](https://t.me/BotFather)
- Telegram **supergroup with Topics enabled** (where the bot is an admin with permission to manage topics and pin messages)
- [Google AI Studio](https://aistudio.google.com/) API key for Gemini

## Setup & Deployment (PowerShell)

1. **Clone the repository and prepare local config files:**

   ```powershell
   Copy-Item wrangler.toml.example wrangler.toml
   Copy-Item seed.example.sql seed.sql
   ```

   Edit `seed.sql` with your own subjects and lowercase comma-separated aliases.
   (`wrangler.toml`, `seed.sql`, and `.dev.vars` are gitignored so your IDs and subjects stay local.)

2. **Login to Cloudflare and create a D1 database:**

   ```powershell
   npx wrangler login
   npx wrangler d1 create study-bot-db
   ```

   Copy the returned `database_id` into `wrangler.toml`.

3. **Apply schema and seed subjects:**

   ```powershell
   npx wrangler d1 execute study-bot-db --remote --file=schema.sql
   npx wrangler d1 execute study-bot-db --remote --file=seed.sql
   ```

4. **Set Worker secrets:**

   See `.env.example` for the full list of required variable names.

   ```powershell
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put ALLOWED_USER_ID
   npx wrangler secret put GROUP_CHAT_ID
   npx wrangler secret put DEADLINES_TOPIC_ID
   ```

5. **Deploy the Worker:**

   ```powershell
   npx wrangler deploy
   ```

6. **Register the Telegram webhook:**

   Open in your browser (replace placeholders):

   ```text
   https://<WORKER_URL>/setup?secret=<WEBHOOK_SECRET>
   ```

## Finding Telegram IDs

Send `/id` in any chat or forum topic to get:

- `user_id` -> `ALLOWED_USER_ID`
- `chat_id` -> `GROUP_CHAT_ID` (for supergroups, usually starts with `-100`)
- `message_thread_id` -> `DEADLINES_TOPIC_ID`

## Cron Triggers

Configured in `wrangler.toml`:

- `* * * * *` — process pending DM inbox messages (25s debounce)
- `0 6 * * *` — daily morning digest (overdue & due within 3 days)
- `0 15 * * SUN` — Sunday weekly digest

## Bot Commands (DM only, auth-gated by `ALLOWED_USER_ID`)

- `/deadlines` — list active tasks with inline actions (`det`, `done`, `skip`)
- `/subjects` — list subjects with links to their forum topics
- `/ask <question>` or `?<question>` — instant answer based on active tasks (not queued to inbox)
- `/find <query>` — case-insensitive search across tasks and subjects
- `/undo` — reopen the most recently closed (`done`/`skipped`) task
- `/alias` — list subjects and aliases
- `/alias <subject> add <synonym>` — add a lowercase alias
- `/alias <subject> del <synonym>` — remove an alias
- `/session clear` — close active tasks in the session topic and delete the topic (with confirmation)

## Privacy Note

Never commit `wrangler.toml`, `seed.sql`, `.dev.vars`, or real tokens/IDs. All personal files are excluded via `.gitignore`.
