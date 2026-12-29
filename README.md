# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and WhatsApp authentication, and Vercel Sandbox as its isolated coding infrastructure.

## AI provider routing

Devora uses a strict provider order:

1. xKiro: configured through `XKIRO_MODEL_1`, `XKIRO_MODEL_2`, etc.
2. OpenRouter: configured through `OPENROUTER_MODEL` and comma-separated `OPENROUTER_FALLBACK_MODELS`.
3. Google Antigravity hosted agent through the Gemini Interactions API. This is the only Gemini fallback.

The Antigravity hosted agent is `antigravity-preview-09-2026`. Devora tries `gemini-3.8-flash`, then `gemini-3.5-flash-lite` on the same hosted-agent path. The Python SDK is pinned to `google-genai==3.12.0`; its client is configured for API version `v1beta`.

The Interactions adapter translates Devora's conversation history and dynamically loaded function schemas into Interactions steps. Function-call steps are normalized back into Devora's existing tool-call envelope; Devora continues to execute GitHub, Supabase, Vercel, Resend and Sandbox tools on the host, then sends function-result steps on the next model turn. Neon remains the task, event, memory and WhatsApp-auth persistence layer.

The prompt-size estimator is a byte/character heuristic, not an exact tokenizer. Devora retains its conservative 60,000-token prompt safety budget. Prompt compaction never truncates the permanent system instructions or the user's original task; it reduces older tool evidence while prioritizing errors, paths, identifiers, commit SHAs, test outcomes and status fields. If the protected instructions and task still exceed the budget, Devora stops and asks for a narrower tool query rather than silently deleting requirements.

For complex engineering tasks, Devora can run a read-only model team: the first configured xKiro model investigates, the second independently reviews risks, and the first configured OpenRouter model proposes an implementation and verification plan. Gemini through Google Antigravity receives those findings last and reconciles them into a senior review brief. These specialists receive no tools and cannot edit, commit or deploy. The main orchestrator remains the only tool executor and verifies every claim against repository evidence and tests. Collaboration is selective and can be controlled with `AI_MODEL_TEAM_ENABLED=true|false` and `AI_MODEL_TEAM_MINIMUM_SCORE=2`. Simple tasks skip the extra model calls. OpenRouter requests include application attribution headers.

## Existing infrastructure and integrations

- WhatsApp Baileys is hosted by Render.
- Neon PostgreSQL stores tasks, memory and encrypted WhatsApp authentication.
- Vercel Sandbox provides isolated coding infrastructure.
- Supabase stores encrypted third-party integration credentials and provides the OAuth connection used to authorize Devora against a user's Supabase organizations and projects.
- GitHub access uses an OAuth App, not a Personal Access Token.
- Resend integration currently uses its documented Bearer API-key authentication; public third-party OAuth authorization is not documented.

Keep all credentials server-side in Render environment variables. Never commit API keys or print them in logs.


## Hierarchical tool management

Devora initially sends only the compact tool-manager functions to the model. It discovers a relevant capability group and loads that group's schemas for the next model turn, rather than sending every integration function on every request.

Registered groups currently include:

- **GitHub**: repository discovery, project/file inspection, code search, file changes, branches, commits and issues. File changes are committed directly to the requested/default branch; Devora does not create pull requests.
- **Vercel**: team and project discovery, project creation/settings, deployment inspection and cancellation, project-domain assignment/verification/removal, and named Sandbox/session administration.
- **Resend**: account administration through the official REST API using the configured Bearer API key.
- **Sandbox**: Devora's own isolated coding runtime through the Vercel Sandbox SDK.

Supabase account access uses the Supabase Management API OAuth 2.0 authorization-code flow with PKCE. Configure a published Supabase OAuth App and set `SUPABASE_OAUTH_CLIENT_ID`, `SUPABASE_OAUTH_CLIENT_SECRET`, and `SUPABASE_OAUTH_CALLBACK_URL` to `https://devora-ai-gtoj.onrender.com/api/supabase/oauth/callback`. Devora stores access and refresh tokens encrypted in its integration registry and refreshes access tokens when needed. The dashboard exposes **Connect Supabase** at `/api/supabase/oauth/start`.\n\nVercel account operations reuse the encrypted Marketplace OAuth installation stored in Supabase. Short-lived Vercel access tokens are renewed by the existing Vercel OAuth client. The default team and Sandbox project are selected using `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`; no additional Vercel environment variables were introduced for the tool group.

Creating a Vercel Sandbox allocates billable compute. Persistent named sandboxes can also retain snapshots, which may incur storage charges. Stop sessions when finished and delete named sandboxes only when deletion is explicitly requested.

Relevant Vercel API references:
- [Projects API](https://vercel.com/docs/rest-api/projects)
- [Deployments API](https://vercel.com/docs/rest-api/deployments)
- [Project domains API](https://vercel.com/docs/rest-api/projects/add-a-domain-to-a-project)
- [Sandbox API](https://vercel.com/docs/rest-api/sandboxes)

## Supabase Management tools

Devora uses the connected Supabase OAuth grant for Management API operations. The dynamically loaded `supabase` capability group provides organization and project discovery, project health, Edge Function listing, and SQL execution.

The OAuth app should grant only the permissions needed by the workflows you intend to use. For the current tools, configure **Organizations: Read**, **Projects: Read**, **Project settings: Read**, **Database: Read and Write** (for SQL execution), and **Edge Functions: Read**. After changing OAuth app scopes, reconnect Supabase from the dashboard so the stored grant receives the new permissions.

Management API requests use the OAuth access token and respect Supabase's scope enforcement. The separate service-role key is not used to administer connected customer projects.
