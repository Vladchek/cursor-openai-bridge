# Cursor OpenAI Bridge

Unofficial local bridge for Cursor and other OpenAI-compatible clients.

It accepts OpenAI-style requests, translates `chat/completions` traffic to the Responses API when needed, and streams the result back in a Cursor-friendly format.

## What it does

- `GET /health` for a simple health check
- `GET /v1/models` with cache and fallback model cards
- `POST /v1/chat/completions` in regular and streaming modes
- `POST /v1/embeddings` through an optional embeddings upstream
- passthrough for other `/v1/*` OpenAI-compatible endpoints

## Why this exists

Some clients still speak `chat/completions`, while modern upstreams are optimized around the Responses API. This bridge keeps the client-facing API familiar and handles the conversion layer in one place.

## Repository layout

- `index.mjs` - executable entrypoint
- `src/server.mjs` - HTTP routing and request orchestration
- `src/responses-adapter.mjs` - request and response translation
- `src/streaming.mjs` - SSE conversion to `chat.completion.chunk`
- `src/models-service.mjs` - cached `/v1/models` handling
- `src/upstream-client.mjs` - upstream fetch client with timeouts
- `src/auth.mjs` - bridge auth and upstream key resolution
- `src/logging.mjs` - structured request and stream diagnostics
- `scripts/run.sh` - foreground launcher with sane defaults
- `scripts/bridge-ctl.sh` - background control helper

## Requirements

- Node.js 20+
- `python3` only for helper-token generation in the shell scripts

This project has no npm dependencies right now.

## Quick start

1. Copy `.env.example` to `.env`
2. Set `UPSTREAM_API_KEY` or `OPENAI_API_KEY`
3. Start the bridge

```bash
cp .env.example .env
bash ./scripts/run.sh
```

Or, if you prefer npm scripts:

```bash
npm run run
```

By default the bridge listens on `http://127.0.0.1:4141/v1`.

## Using with Cursor

If you plug this bridge into Cursor through the custom OpenAI base URL setting, do not expect `http://127.0.0.1:4141/v1` or `http://localhost:4141/v1` to work reliably.

In practice, Cursor needs a publicly reachable HTTPS endpoint for that integration path. A local-only URL is still useful for manual testing with `curl`, for health checks, and for other clients that run directly on the same machine, but Cursor itself usually needs one of these:

- a public domain with HTTPS
- a tunnel URL such as `cloudflared` or `ngrok`
- a reverse proxy on a public VPS

Recommended setup for Cursor:

1. Run the bridge locally.
2. Expose it through a public HTTPS endpoint.
3. In Cursor, set the base URL to that public endpoint ending with `/v1`.
4. Put `BRIDGE_AUTH_TOKEN` into Cursor's API key field.

Example:

```text
Base URL: https://your-bridge.example.com/v1
API key:  <your BRIDGE_AUTH_TOKEN>
```

If you are exposing the bridge beyond localhost, switch `HOST` to `0.0.0.0` and place TLS/authentication in front of it if your tunnel or proxy does not already do that for you.

## Core environment variables

- `UPSTREAM_API_KEY` - preferred upstream key for any OpenAI-compatible provider
- `OPENAI_API_KEY` - shorthand when using `https://api.openai.com`
- `UPSTREAM_BASE_URL` - upstream base URL, defaults to `https://api.openai.com`
- `DEFAULT_MODEL` - default model if the client omits one
- `HOST` - bind host, defaults to `127.0.0.1`
- `PORT` - bind port, defaults to `4141`
- `BRIDGE_AUTH_TOKEN` - optional access token for the bridge itself

If `BRIDGE_AUTH_TOKEN` is enabled and you still want per-request upstream credentials, send them through `X-Upstream-API-Key` or `X-OpenAI-API-Key`.

## Recommended Cursor-oriented flags

These are already enabled by default in `scripts/run.sh`:

- `COMPACT_TOOL_DEFINITIONS=1`
- `PASSTHROUGH_CURSOR_NATIVE_FIELDS=1`
- `NORMALIZE_RESPONSE_INPUT_ITEMS=1`
- `REASONING_CONTENT_COMPAT=1`
- `FORCE_TOOL_CHOICE_MODE=smart`

## Useful debug flags

- `LOG_REQUESTS=1`
- `LOG_BODIES=1`
- `LOG_RAW_BODIES=1`
- `LOG_STREAM_EVENTS=1`
- `LOG_STREAM_MODE=compact|debug`
- `FORCE_NONSTREAM_UPSTREAM=1`

Be careful with body logging: prompts, tool arguments, and tool outputs may contain sensitive data.

## Background operation

```bash
bash ./scripts/bridge-ctl.sh start
bash ./scripts/bridge-ctl.sh status
bash ./scripts/bridge-ctl.sh logs
bash ./scripts/bridge-ctl.sh stop
```

Runtime state is stored under `.bridge/`.

## Public endpoint checklist

For a Cursor-facing deployment, this is the shortest path:

```bash
HOST=0.0.0.0 PORT=4141 bash ./scripts/run.sh
```

Then expose the bridge with one of the following:

- `cloudflared tunnel`
- `ngrok http 4141`
- your own reverse proxy such as Caddy or Nginx

Make sure the final external URL points to `/v1`, not directly to `/chat/completions`.

## Smoke test

Health check:

```bash
curl http://127.0.0.1:4141/health
```

Models endpoint with bridge auth enabled:

```bash
curl http://127.0.0.1:4141/v1/models \
  -H "Authorization: Bearer ${BRIDGE_AUTH_TOKEN}"
```

## Notes

- The bridge stores conversation continuation state in memory only.
- Some upstreams reject `previous_response_id`; the feature is disabled by default for that reason.
- Tool definitions can be compacted before forwarding to reduce request size.
- This project is not affiliated with Cursor or OpenAI.
