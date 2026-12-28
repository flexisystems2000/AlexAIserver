# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and task records, and InstaBox as its isolated coding infrastructure.

## Architecture

WhatsApp Baileys → Devora task orchestrator → tool-capable AI endpoint → InstaBox Linux coding machine.

Neon stores task records, machine metadata, execution events, durable user memory, and encrypted WhatsApp authentication state.

## WhatsApp pairing dashboard

Open `/dashboard` on the deployed server. The dashboard is publicly accessible without a password and supports:

- QR-code pairing.
- Pairing-code login using a phone number with country code.
- Live connection status.
- Explicit WhatsApp logout.

**Security warning:** anyone who can reach the public dashboard can view the live pairing QR code, request a pairing code, or log out the connected WhatsApp account. Do not share the dashboard URL publicly. The dashboard intentionally has no login screen at the owner's request.

The Baileys credentials and Signal key-store entries are encrypted with AES-256-GCM before being written to Neon. They are not stored on the application filesystem. A normal process restart or temporary network failure preserves the session. A confirmed WhatsApp logout deletes the account's encrypted credential and key rows from Neon and prevents the old socket from recreating them.

## Setup

1. Create a Neon PostgreSQL database and use its pooled connection string.
2. Copy `.env.example` to the deployment environment and set all required values.
3. Generate a 32-byte WhatsApp auth encryption key:
   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
4. Set `WHATSAPP_AUTH_ENCRYPTION_KEY`, `DASHBOARD_PASSWORD`, and `DASHBOARD_SESSION_SECRET` as deployment secrets. Never commit these values.
5. Install dependencies with `npm install`.
6. Start with `npm start`. Startup initializes `src/db/schema.sql` and `src/db/whatsapp-auth.sql` in Neon.
7. Open `/dashboard`, sign in, and pair WhatsApp.

## Important environment variables

- `DATABASE_URL`: Neon PostgreSQL pooled connection string.
- `WHATSAPP_AUTH_ENCRYPTION_KEY`: base64-encoded 32-byte AES-256-GCM key.
- `DASHBOARD_PASSWORD`: password for the pairing dashboard.
- `DASHBOARD_SESSION_SECRET`: independent secret used to sign dashboard sessions.
- `INSTABOX_API_KEY`: InstaBox API key.
- `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`: OpenAI-compatible tool-calling model endpoint.
- `WHATSAPP_OWNER_JIDS`: comma-separated WhatsApp JIDs allowed to issue developer tasks.

## WhatsApp command

`!devora inspect the project, identify the issue, fix it, and run the tests`

The command currently runs shell tasks inside the InstaBox workspace. Repository cloning and authenticated GitHub operations are the next integration layer. Do not put secrets in prompts or shell output.

## Safety and session lifecycle

- Auth credentials and Signal keys are encrypted before database writes.
- Temporary disconnects and server restarts preserve the session.
- Confirmed logout deletes the stored credentials and Signal keys.
- Graceful server shutdown does not log out WhatsApp or delete credentials.

Devora is an early foundation. Deployment integrations, repository workspace provisioning, checkpoint/restore orchestration, richer memory retrieval, and broader automated integration tests remain to be implemented.
