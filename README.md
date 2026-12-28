# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and WhatsApp authentication, and Vercel Sandbox as its isolated coding infrastructure.

## AI provider routing

Devora supports four OpenAI-compatible providers and numbered model fallbacks within each provider:

1. xKiro for everyday coding, trying `XKIRO_MODEL_1`, then `XKIRO_MODEL_2`, etc.
2. OpenRouter for large prompts and as the first fallback, trying numbered models in order.
3. Google AI Studio as the next fallback.
4. Groq as an emergency lane only when the estimated prompt is below `AI_GROQ_MAX_PROMPT_TOKENS`.

Prompts estimated at or above `AI_LARGE_PROMPT_THRESHOLD` go directly to OpenRouter, then Gemini. Smaller prompts start with xKiro, then OpenRouter, then Gemini, then Groq if under the Groq cutoff. The prompt-size estimator is a conservative character/byte heuristic, not an exact tokenizer; provider context and quota limits still apply.

Each provider tries its numbered models in order. Failures are recorded and the same message history and tool definitions are passed to the next eligible model/provider. OpenRouter requests include application attribution headers. Configure an actual $0 spending limit in the OpenRouter key/account settings; the environment configuration alone cannot enforce billing limits.

### Environment variables

- xKiro: `XKIRO_BASE_URL`, `XKIRO_API_KEY`, `XKIRO_MODEL_1`, `XKIRO_MODEL_2`.
- OpenRouter: `OPENROUTER_BASE_URL`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL_1` through `OPENROUTER_MODEL_3`.
- Google AI Studio: `GEMINI_BASE_URL`, `GEMINI_API_KEY`, `GEMINI_MODEL_1` and subsequent numbered model variables.
- Groq: `GROQ_BASE_URL`, `GROQ_API_KEY`, `GROQ_MODEL_1`, `GROQ_MODEL_2`.
- Routing: `AI_REQUEST_TIMEOUT_MS`, `AI_LARGE_PROMPT_THRESHOLD`, `AI_GROQ_MAX_PROMPT_TOKENS`.

Model IDs in deployment environment variables must be currently supported by the respective provider and must support the features Devora uses, especially tool calling. Model names and free-tier quotas change; verify them against each provider's live model catalogue before relying on them. The supplied example model IDs are configuration candidates, not a guarantee of current availability.

## Existing infrastructure and integrations

- WhatsApp Baileys is hosted by Render.
- Neon PostgreSQL stores tasks, memory and encrypted WhatsApp authentication.
- Vercel Sandbox provides isolated coding infrastructure.
- Supabase stores encrypted third-party integration credentials.
- GitHub access uses an OAuth App, not a Personal Access Token.
- Resend integration currently uses its documented Bearer API-key authentication; public third-party OAuth authorization is not documented.

Keep all credentials server-side in Render environment variables. Never commit API keys or print them in logs.
