# Devora AI Server

Devora is an autonomous developer agent with WhatsApp (Baileys) as its interface, Neon PostgreSQL for persistent memory and task records, and InstaBox as its isolated coding infrastructure.

## Architecture

WhatsApp Baileys → Devora task orchestrator → tool-capable AI endpoint → InstaBox Linux coding machine

Neon stores task records, machine metadata, execution events, and durable user memory.

## Current foundation

- Baileys WhatsApp connection and `!devora` task command.
- Neon PostgreSQL connection and schema for tasks, memories, machine metadata, and audit events.
- InstaBox SDK adapter for machine creation, reconnection, command execution, and pause.
- OpenAI-compatible tool-calling model adapter.
- Basic health endpoints: `/ping` and `/health`.

## Setup

1. Create a Neon PostgreSQL database.
2. Run `src/db/schema.sql` against that database.
3. Copy `.env.example` to `.env` and fill in the credentials.
4. Install packages with `npm install`.
5. Start with `npm start`.
6. Complete the WhatsApp device pairing using the Baileys auth workflow and persist the auth directory on durable storage.

## Important environment variables

- `DATABASE_URL`: Neon pooled PostgreSQL connection string.
- `INSTABOX_API_KEY`: InstaBox API key.
- `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`: an OpenAI-compatible model endpoint that supports tool calling.
- `WHATSAPP_OWNER_JIDS`: comma-separated WhatsApp JIDs allowed to issue developer tasks.

## WhatsApp command

`!devora inspect the project, identify the issue, fix it, and run the tests`

The command currently runs shell tasks inside the InstaBox workspace. Repository cloning and authenticated GitHub operations are the next integration layer. Do not put secrets in prompts or shell output.

## Safety

Devora does not request confirmation for routine actions. It blocks a small set of clearly dangerous host-level commands, keeps task logs, and executes code inside the isolated InstaBox machine rather than on the WhatsApp server itself.

This is an early foundation, not a finished autonomous engineering platform. Deployment integrations, repository workspace provisioning, checkpoint/restore orchestration, richer memory retrieval, and automated test coverage remain to be implemented.
