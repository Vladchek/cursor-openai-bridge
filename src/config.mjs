export const FALLBACK_MODELS = [
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.3-codex",
  "gpt-5-codex",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5-chat-latest",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.1",
  "gpt-5-2025-08-07",
  "gpt-5.1-codex",
  "gpt-5.1-codex-max",
  "gpt-5.1-codex-mini",
  "gpt-5.1-2025-11-13",
];

function readIntEnv(name, fallback) {
  return Number.parseInt(process.env[name] ?? String(fallback), 10);
}

function readEnumEnv(name, fallback, allowed) {
  const value = (process.env[name] ?? fallback).trim();
  return allowed.includes(value) ? value : fallback;
}

function readBoolEnv(name, fallback = false) {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

function readFloatEnv(name, fallback) {
  const value = Number.parseFloat(process.env[name] ?? String(fallback));
  return Number.isFinite(value) ? value : fallback;
}

function readStringEnv(name, fallback = "") {
  const value = process.env[name];
  return typeof value === "string" ? value : fallback;
}

function loadEmbeddingsConfig() {
  return {
    baseUrl: process.env.EMBEDDINGS_BASE_URL ?? "",
    model: process.env.EMBEDDINGS_MODEL ?? "text-embedding-3-small",
    apiKey: process.env.EMBEDDINGS_API_KEY ?? process.env.UPSTREAM_API_KEY ?? process.env.OPENAI_API_KEY ?? "",
    allowRequestedModel: (process.env.ALLOW_REQUESTED_EMBEDDINGS_MODEL ?? "").trim() === "1",
  };
}

export function loadConfig() {
  return {
    port: readIntEnv("PORT", 4141),
    host: process.env.HOST ?? "127.0.0.1",
    upstreamBaseUrl: process.env.UPSTREAM_BASE_URL ?? "https://api.openai.com",
    defaultModel: process.env.DEFAULT_MODEL ?? "gpt-5-mini",
    upstreamTimeoutMs: readIntEnv("UPSTREAM_TIMEOUT_MS", 60000),
    modelsUpstreamTimeoutMs: readIntEnv("MODELS_UPSTREAM_TIMEOUT_MS", 2500),
    modelsCacheTtlMs: readIntEnv("MODELS_CACHE_TTL_MS", 300000),
    upstreamInstructions: (process.env.UPSTREAM_INSTRUCTIONS ?? "").trim(),
    bridgeAuthToken: (process.env.BRIDGE_AUTH_TOKEN ?? "").trim(),
    keepAliveTimeoutMs: readIntEnv("SERVER_KEEP_ALIVE_TIMEOUT_MS", 75000),
    headersTimeoutMs: readIntEnv("SERVER_HEADERS_TIMEOUT_MS", 80000),
    requestTimeoutMs: readIntEnv("SERVER_REQUEST_TIMEOUT_MS", 0),
    maxRequestBodyBytes: readIntEnv("MAX_REQUEST_BODY_BYTES", 10 * 1024 * 1024),
    // Generic payload trimming.
    truncateToolOutputChars: readIntEnv("TRUNCATE_TOOL_OUTPUT_CHARS", 0),
    truncatePreserveTailItems: readIntEnv("TRUNCATE_PRESERVE_TAIL_ITEMS", 12),
    continuationCompaction: {
      enabled: readBoolEnv("COMPACT_CONTINUATION_HISTORY", false),
      mode: readEnumEnv("CONTINUATION_COMPACTION_MODE", "truncate", ["truncate", "drop"]),
      preserveHeadItems: readIntEnv("CONTINUATION_PRESERVE_HEAD_ITEMS", 4),
      preserveTailItems: readIntEnv("CONTINUATION_PRESERVE_TAIL_ITEMS", 24),
      maxMessageChars: readIntEnv("CONTINUATION_MAX_MESSAGE_CHARS", 1200),
      maxToolCallChars: readIntEnv("CONTINUATION_MAX_TOOL_CALL_CHARS", 400),
      maxToolOutputChars: readIntEnv("CONTINUATION_MAX_TOOL_OUTPUT_CHARS", 240),
      oldestToolOutputRatio: readFloatEnv("CONTINUATION_OLDEST_TOOL_OUTPUT_RATIO", 0.5),
    },
    forceToolChoiceMode: readEnumEnv("FORCE_TOOL_CHOICE_MODE", "smart", ["auto", "required", "smart"]),
    featureFlags: {
      compactToolDefinitions: readBoolEnv("COMPACT_TOOL_DEFINITIONS", false),
      passthroughCursorNativeFields: readBoolEnv("PASSTHROUGH_CURSOR_NATIVE_FIELDS", false),
      inlineCursorInstructions: readBoolEnv("INLINE_CURSOR_INSTRUCTIONS", false),
      injectToolUseInstruction: readBoolEnv("INJECT_TOOL_USE_INSTRUCTION", false),
      dropCursorMetadata: readBoolEnv("DROP_CURSOR_METADATA", true),
      dropCursorStore: readBoolEnv("DROP_CURSOR_STORE", true),
      sendUpstreamInstructions: readBoolEnv("SEND_UPSTREAM_INSTRUCTIONS", false),
      enableModelSuffixAliases: readBoolEnv("ENABLE_MODEL_SUFFIX_ALIASES", true),
      normalizeResponseInputItems: readBoolEnv("NORMALIZE_RESPONSE_INPUT_ITEMS", false),
      forceNonstreamUpstream: readBoolEnv("FORCE_NONSTREAM_UPSTREAM", false),
      // Default OFF: many OpenAI-compatible upstreams do not support server-side
      // response continuation and reject previous_response_id with 4xx errors.
      usePreviousResponseContinuation: readBoolEnv("USE_PREVIOUS_RESPONSE_CONTINUATION", false),
      reasoningContentCompat: readBoolEnv("REASONING_CONTENT_COMPAT", true),
      reasoningAsChatText: readBoolEnv("REASONING_AS_CHAT_TEXT", false),
      reasoningChatTextPrefix: readStringEnv("REASONING_CHAT_TEXT_PREFIX", "[thinking]"),
      forceSubagentModel: readStringEnv("FORCE_SUBAGENT_MODEL", "gpt-5.3-codex").trim(),
    },
    logging: {
      requests: (process.env.LOG_REQUESTS ?? "").trim() === "1",
      bodies: (process.env.LOG_BODIES ?? "").trim() === "1",
      rawBodies: (process.env.LOG_RAW_BODIES ?? "").trim() === "1",
      streamEvents: (process.env.LOG_STREAM_EVENTS ?? "").trim() === "1",
      streamMode: (process.env.LOG_STREAM_MODE ?? "compact").trim() || "compact",
    },
    embeddings: loadEmbeddingsConfig(),
  };
}
