# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and WhatsApp authentication, and Vercel Sandbox as its isolated coding infrastructure.

## Architecture

WhatsApp Baileys → Devora task orchestrator → tool-capable AI endpoint → Vercel Sandbox isolated Linux microVM.

Neon stores task records, machine metadata, execution events, durable user memory, and encrypted WhatsApp authentication state.

Supabase provides a separate integration registry in the `devora` schema. OAuth access and refresh tokens are encrypted with AES-256-GCM before storage. The encryption key is derived from the server-only `WHATSAPP_AUTH_ENCRYPTION_KEY`.

## InstaBox coding infrastructure

Devora talks to InstaBox through its HTTPS API using `Authorization: Bearer <INSTABOX_API_KEY>`. The API adapter uses the `/v1` endpoints to inspect the account, list templates and machines, create a machine, wait for asynchronous lifecycle operations, resume suspended machines, execute commands, and suspend the machine when requested. It reuses the named machine and the machine ID stored in Neon instead of creating a new machine for every task. Coding commands are serialized so concurrent WhatsApp requests do not collide on the same free-tier machine. The dashboard exposes a read-only InstaBox status check at `/api/instabox/status`.

Set `INSTABOX_API_KEY` in Render. The configured template ID must appear as creatable in the account's `/v1/templates` response. Devora reports the available template IDs if the configured one is not available. The API key is sent as a Bearer token and must never be committed or exposed to the browser.

## GitHub OAuth connection

The GitHub OAuth App callback URL is `https://devora-ai-gtoj.onrender.com/api/github/oauth/callback`. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL`, and `GITHUB_OWNER` in Render. Open `/api/github/oauth/start` to authorize Devora. The callback validates a signed short-lived state and secure cookie, exchanges the authorization code server-side, fetches the GitHub identity, and stores the access token encrypted in `devora.integrations`. Check `/api/github/status` for connection state. This uses an OAuth App, not a PAT. The connection requests `repo,read:user,user:email` scopes. Token refresh and revocation are not yet implemented.

## WhatsApp pairing dashboard

Open `/dashboard` on the deployed server. The dashboard is publicly accessible without a password and supports:

- QR-code pairing.
- Pairing-code login using a phone number with country code.
- Live connection status.
- Explicit WhatsApp logout.

**Security warning:** anyone who can reach the public dashboard can view the live pairing QR code, request a pairing code, or log out the connected WhatsApp account. Do not share the dashboard URL publicly. The dashboard intentionally has no login screen at the owner's request.

The Baileys credentials and Signal key-store entries are encrypted with AES-256-GCM before being written to Neon. They are not stored on the application filesystem. A normal process restart or temporary network failure preserves the session. A confirmed WhatsApp logout deletes the account's encrypted credential and key rows from Neon and prevents the old socket from recreating them.

## Supabase setup

The Supabase integration registry uses the existing project but keeps its tables in the dedicated `devora` schema.

1. Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_SCHEMA=devora` in the server environment.
2. In Supabase Dashboard, open **Integrations → Data API → Exposed schemas** and add `devora`.
3. Keep the existing database grants restricted to `service_role`. Do not grant `anon` or `authenticated` access to the Devora tables.
4. Never put the service-role/secret key in browser code, a public repository, or a client app.

At startup, Devora checks the `devora.integrations` table through the Data API. OAuth credentials are stored in encrypted `bytea` columns, never as plaintext. Only the server-side service role can access the schema.

## Setup

1. Create a Neon PostgreSQL database and use its pooled connection string.
2. Copy `.env.example` to the deployment environment and set the required values.
3. Generate a 32-byte WhatsApp auth encryption key:
   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
4. Set `WHATSAPP_AUTH_ENCRYPTION_KEY` and the Supabase server variables as deployment secrets. Never commit these values.
5. Install dependencies with `npm install`.
6. Start with `npm start`. Startup initializes the Neon schema and checks the Supabase integration registry.
7. Open `/dashboard` and pair WhatsApp.

## Important environment variables

- `DATABASE_URL`: Neon PostgreSQL pooled connection string.
- `WHATSAPP_AUTH_ENCRYPTION_KEY`: base64-encoded 32-byte AES-256-GCM key.
- `SUPABASE_URL`: Supabase project API URL.
- `SUPABASE_SERVICE_ROLE_KEY`: server-only Supabase service-role or secret key.
- `SUPABASE_SCHEMA`: private Devora schema, normally `devora`.
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL`: GitHub OAuth App settings.
- `INSTABOX_API_KEY`: InstaBox API key (sent as a Bearer token).
- `INSTABOX_API_URL`: InstaBox API base URL, normally `https://api.instabox.sh`.
- `INSTABOX_TEMPLATE`: exact creatable template ID returned by InstaBox.
- `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`: OpenAI-compatible tool-calling model endpoint.

## WhatsApp command

`!devora inspect the project, identify the issue, fix it, and run the tests`

The command currently runs shell tasks inside an on-demand Vercel Sandbox. Repository cloning and authenticated GitHub operations remain a separate integration layer. Repository cloning and authenticated GitHub operations are the next integration layer. Do not put secrets in prompts or shell output.

## Safety and session lifecycle

- Auth credentials and Signal keys are encrypted before database writes.
- Temporary disconnects and server restarts preserve the session.
- Confirmed logout deletes the stored credentials and Signal keys.
- Graceful server shutdown does not log out WhatsApp or delete credentials.

Devora is an early foundation. Repository workspace provisioning, authenticated GitHub operations, checkpoint/restore orchestration, richer memory retrieval, and broader automated integration tests remain to be implemented.
