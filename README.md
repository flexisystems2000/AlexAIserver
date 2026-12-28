# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and WhatsApp authentication, and Vercel Sandbox as its isolated coding infrastructure.

## Architecture

WhatsApp Baileys → Devora task orchestrator → tool-capable AI endpoint → Vercel Sandbox isolated Linux microVM.

Neon stores task records, machine metadata, execution events, durable user memory, and encrypted WhatsApp authentication state.

Supabase provides a separate integration registry in the `devora` schema. OAuth access and refresh tokens are encrypted with AES-256-GCM before storage. The encryption key is derived from the server-only `WHATSAPP_AUTH_ENCRYPTION_KEY`.

## AI gateway and automatic failover

Devora uses xKiro as its primary OpenAI-compatible AI gateway and Groq as its automatic backup. Every model request tries xKiro first. If xKiro is unavailable, rate-limited, out of quota/credits, rejects the configured model or request, times out, or returns a server error, Devora retries that same conversation turn through Groq. The same tool definitions and message history are sent to the backup, so tool calling can continue without restarting the task. Failover events are recorded in Neon without storing provider API keys.

Configure these server-side Render variables:

- `XKIRO_BASE_URL=https://api.xkiro.com/v1`
- `XKIRO_API_KEY`: xKiro API key.
- `XKIRO_MODEL=qwen/qwen3-coder-plus:free` (change this to another API-callable tool-capable xKiro model when needed).
- `GROQ_BASE_URL=https://api.groq.com/openai/v1`
- `GROQ_API_KEY`: Groq API key.
- `GROQ_MODEL`: a currently available Groq model that supports native tool calling.
- `AI_REQUEST_TIMEOUT_MS=90000` (optional).

Do not use xKiro Claude or other models restricted to xKCode/web chat for raw API calls. Groq's model ID must be set explicitly because model availability and deprecation can change. Both providers must be configured for automatic failover. If both fail, Devora reports the provider failures rather than pretending the task succeeded.

## Vercel Sandbox coding infrastructure

Devora uses the Vercel Marketplace integration registered for the Devora AI account. Open `/api/vercel/install` from the dashboard to start the installation flow. The callback validates a signed state cookie, exchanges the one-time authorization code with Vercel, and stores the installation ID and encrypted short-lived access token in the private Supabase `devora.integrations` registry.

Vercel short-lived integration tokens expire after one hour. Devora requests a replacement using the integration client credentials and installation ID when the saved token is close to expiry. No long-lived Vercel user token is stored.

Coding tasks use the official `@vercel/sandbox` JavaScript SDK. Devora creates an isolated Linux environment in the `devora-sandbox` Vercel project, executes shell commands, and stops the sandbox when the agent finishes. Sandbox creation is demand-driven; dashboard status checks do not launch a VM.

Set `VERCEL_CLIENT_ID`, `VERCEL_CLIENT_SECRET`, and `VERCEL_CALLBACK_URL` in Render. The callback must exactly match the Redirect URL configured in the Vercel Integration Console. `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` identify the team and sandbox project. Never commit or expose the client secret or access tokens.

## GitHub OAuth connection

The GitHub OAuth App callback URL is `https://devora-ai-gtoj.onrender.com/api/github/oauth/callback`. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL`, and `GITHUB_OWNER` in Render. Open `/api/github/oauth/start` to authorize Devora. The callback validates a signed short-lived state and secure cookie, exchanges the authorization code server-side, fetches the GitHub identity, and stores the access token encrypted in `devora.integrations`. Check `/api/github/status` for connection state. This uses an OAuth App, not a PAT. The connection requests `repo,read:user,user:email` scopes. Token refresh and revocation are not yet implemented.

## Resend account administration

**Authentication limitation:** Resend's currently published public API specification does not document a third-party OAuth authorization-code flow, authorization URL, token endpoint, or OAuth client registration flow. Its `GET /oauth/grants` and `DELETE /oauth/grants/{oauth_grant_id}` endpoints only list and revoke OAuth grants that already exist; they do not let Devora connect an account through OAuth. The public API uses Bearer API-key authentication. Devora therefore does not claim to support Resend OAuth, and the current Resend connector is API-key based. Do not configure an API key if the requirement is strictly OAuth-only.

Devora includes a direct Resend REST API administration tool based on Resend's official OpenAPI specification. The WhatsApp agent can inspect and manage supported account resources without a separate confirmation workflow.

Supported resource groups include:

- Domains: create, list, inspect, update, verify and delete.
- API keys: create, list, update and revoke.
- Email sending, batch sending, email inspection, cancellation, receiving and metrics.
- Templates, audiences, contacts, imports, segments, topics and contact properties.
- Broadcasts, recipients and clicked-link reports.
- Webhooks, signing-secret rotation, event inspection, replay and delivery attempts.
- Automations and runs, events, suppressions, usage and inbox management.
- Security checks and findings.

The integration calls the official Resend API at `https://api.resend.com`. The agent selects the HTTP method, endpoint, query parameters and JSON body based on the task. Unsupported paths are rejected. Resend's own API permissions and account plan still apply.

To use the currently documented API-key connector, set `RESEND_API_KEY` in Render. Alternatively, save the key encrypted in the Supabase `devora.integrations` registry. The environment variable takes precedence. This authenticates Devora as the Resend account/team that issued the key, limited by that key's permissions. It does not grant access to other accounts you can log into. Never place the key in WhatsApp messages, source control or browser code.

Devora does not add an extra confirmation layer to Resend operations. Requested API operations are executed directly and their actual results are reported.

Official specification: https://github.com/resend/resend-openapi

If Resend publishes a supported third-party OAuth authorization flow in the future, replace the API-key connector with that documented flow rather than treating the OAuth-grant management endpoints as an OAuth login.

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
