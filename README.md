# posts-scheduler

Automated social media post scheduler and content generator powered by Notion, Buffer, Gemini AI, and Cloudflare Workers.

## Overview

This project automatically manages scheduled posts for WorktreeWise:
1. **Daily Scheduler (`worker.ts`)**: Runs every day at 00:00 UTC via a Cloudflare Worker Cron Trigger. It fetches ready posts from a Notion database, schedules up to 10 posts for account 1 and up to 10 posts for account 2 via Buffer API, and marks them as scheduled in Notion.
2. **Auto-Replenish**: If no ready posts remain in Notion after scheduling, it automatically calls the post generator to generate and insert 140 new posts.
3. **On-Demand Generation (`src/generate-posts.ts`)**: Generates and inserts new posts using Google Gemini AI, calculating appropriate publishing time slots across days.

---

## Cloudflare Worker

The production scheduler runs as `worktreewise-posts-scheduler`:

- Cron `0 0 * * *` runs the scheduler daily at 00:00 UTC.
- `POST /run` manually runs scheduling and auto-replenishment.
- `POST /generate` manually generates a fresh batch of posts.
- Manual endpoints require `Authorization: Bearer $WORKER_TRIGGER_TOKEN`.

### Required Cloudflare secrets

Configure these with Wrangler or in the Cloudflare dashboard. Do not put secret values in `wrangler.toml`:

- `NOTION_API_KEY`: Notion integration API key / token.
- `NOTION_DATABASE_ID`: Notion database ID where posts are stored.
- `BUFFER_API_KEY_1`: Buffer API token for the first profile.
- `BUFFER_PROFILE_1`: Buffer channel/profile ID for the first account.
- `BUFFER_API_KEY_2`: Buffer API token for the second profile.
- `BUFFER_PROFILE_2`: Buffer channel/profile ID for the second account.
- `GEMINI_API_KEY`: Google Gemini API key used for post content generation.
- `GEMINI_MODEL`: (Optional) Google Gemini model to use (default: `gemini-3.8-flash`).
- `WORKER_TRIGGER_TOKEN`: Token for the manual `/run` and `/generate` endpoints.

Deploy with:

```bash
npm install
npx wrangler login
npx wrangler secret put NOTION_API_KEY
npx wrangler secret put NOTION_DATABASE_ID
npx wrangler secret put BUFFER_API_KEY_1
npx wrangler secret put BUFFER_PROFILE_1
npx wrangler secret put BUFFER_API_KEY_2
npx wrangler secret put BUFFER_PROFILE_2
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put WORKER_TRIGGER_TOKEN
npm run worker:deploy
```

Test locally with `npm run worker:dev`. To test the scheduled handler, run `npx wrangler dev --test-scheduled` and call the local scheduled route.

---

## Local Development & Testing

### 1. Install Dependencies

```bash
npm install
```

### 2. Environment Variables

Create or update `.env.local` (ignored by git):

```env
NOTION_API_KEY=your_notion_api_key
NOTION_DATABASE_ID=your_notion_database_id
BUFFER_API_KEY_1=your_buffer_key_1
BUFFER_PROFILE_1=your_buffer_profile_1
BUFFER_API_KEY_2=your_buffer_key_2
BUFFER_PROFILE_2=your_buffer_profile_2
GEMINI_API_KEY=your_gemini_api_key
# GEMINI_MODEL=gemini-3.6-flash # optional
GROQ_API_KEY=your_groq_api_key
# GROQ_MODEL=qwen/qwen3.8-27b # optional
```

### 3. Available Scripts

- **Run Scheduler locally**:
  ```bash
  npm run schedule:local
  # or
  npm run schedule
  ```
- **Run Post Generation locally**:
  ```bash
  npm run generate:local
  # or
  npm run generate
  ```
- **Typecheck code**:
  ```bash
  npm run typecheck
  ```
