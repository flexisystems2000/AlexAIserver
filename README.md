# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and WhatsApp authentication, and Vercel Sandbox as its isolated coding infrastructure.

## AI provider routing

Devora supports four OpenAI-compatible providers:

1. xKiro: numbered models `XKIRO_MODEL_1`, `XKIRO_MODEL_2`, etc.
2. OpenRouter: preserves the existing `OPENROUTER_MODEL` and comma-separated `OPENROUTER_FALLBACK_MODELS` variables.
3. Google AI Studio: preserves the existing `GEMINI_MODEL` variable (and optional comma-separated `GEMINI_FALLBACK_MODELS`).
4. Groq: numbered models `GROQ_MODEL_1`, `GROQ_MODEL_2`, etc., as an emergency lane for small prompts only.

Prompts estimated at or above `AI_LARGE_PROMPT_THRESHOLD` go directly to OpenRouter, then Gemini. Smaller prompts start with xKiro, then OpenRouter, then Gemini, then Groq if below `AI_GROQ_MAX_PROMPT_TOKENS`. The prompt-size estimator is a byte/character heuristic, not an exact tokenizer; provider context and quota limits still apply.

Each provider tries its configured models in order. The same message history and tool definitions are passed to the next eligible model/provider. OpenRouter requests include application attribution headers. Configure any desired spend limit in OpenRouter account settings; environment variables alone cannot enforce billing limits.

Model IDs must be currently supported by the respective provider and support the features Devora uses, especially tool calling. Verify model names and free-tier quotas against provider catalogues before relying on them.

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
