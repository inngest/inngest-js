# CampaignCraft (Realtime V2)

This is the v2 version of the Next.js background-jobs demo, updated to use first-class realtime in the core `inngest` SDK.

It uses:

- `realtime.channel(...)` for typed channel/topic definitions
- `inngest.realtime.publish(topicRef, data)` in Inngest functions
- `getSubscriptionToken` from `inngest/react` in a server action
- `useRealtime` from `inngest/react` on the campaign page

## Prerequisites

- Node.js (20+ recommended)
- A Neon Postgres instance (https://neon.tech/)
- An OpenAI API key (for AI features)

Optional:

- `ADMIN_EMAIL`, `RESEND_API_KEY`, and a verified `RESEND_FROM_EMAIL` to send a notification after importing contacts. Leave `ADMIN_EMAIL` blank to skip the notification.

For deployment only:

- An Inngest account
- A Vercel account

## Getting Started

1. **Copy environment variables:**

   ```bash
   cp .env.example .env
   # Edit .env to add your Neon and OpenAI credentials
   ```

2. **Create a Neon Postgres instance:**
   - Go to [neon.tech](https://neon.tech/) and create a new project.
   - Copy the connection string and set it as `DATABASE_URL` in your `.env` file.

3. **Install dependencies:**

   ```bash
   npm install
   ```

4. **Run database migrations:**

   ```bash
   npx drizzle-kit migrate
   ```

5. **Start the Next.js app:**

   ```bash
   npm run dev
   ```

   The app will be available at [http://localhost:3000](http://localhost:3000)

6. **Start the Inngest dev server (in a separate terminal):**

   ```bash
   npx inngest-cli@latest dev -u http://localhost:3000/api/inngest
   ```

   Open the Inngest DevServer at [http://127.0.0.1:8288/runs](http://127.0.0.1:8288/runs)

7. Try it out!

Open CampaignCraft at [http://localhost:3000](http://localhost:3000) and click `Import contacts`.
From the import page, select [fake_contacts.csv](./fake_contacts.csv) and import it.

You should see the import process run in the Inngest DevServer.

Navigate to the home page and click `Create Campaign`. Select a segment, generate content, and run the simulated send.
You will see realtime progress updates on the campaign page while the send job runs.

## Notes

- Make sure your `.env` file is correctly configured for all required services.
- The app uses Drizzle ORM for migrations and Neon for the database.
- Inngest is used for background jobs and real-time updates.

For any issues, check the logs in your terminal or review your environment configuration.
