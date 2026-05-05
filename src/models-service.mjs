import { FALLBACK_MODELS } from "./config.mjs";

const DEFAULT_TEXT_MODEL_SPEC = {
  contextWindow: 400_000,
  maxOutputTokens: 128_000,
  inputModalities: ["text"],
  outputModalities: ["text"],
  supportsReasoning: true,
  supportsTools: true,
};

const KNOWN_MODEL_SPECS = {
  "gpt-5.4": { ...DEFAULT_TEXT_MODEL_SPEC, contextWindow: 272_000 },
  "gpt-5.4-mini": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.3-codex": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5-codex": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5-mini": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5-nano": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5-chat-latest": { ...DEFAULT_TEXT_MODEL_SPEC, contextWindow: 128_000, maxOutputTokens: 16_384 },
  "gpt-5.2": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.2-codex": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.1": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5-2025-08-07": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.1-2025-11-13": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.1-codex": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.1-codex-max": DEFAULT_TEXT_MODEL_SPEC,
  "gpt-5.1-codex-mini": DEFAULT_TEXT_MODEL_SPEC,
};
const CURSOR_REASONING_ALIAS_SUFFIXES = ["-high", "-xhigh"];

function cloneJsonObject(value) {
  if (!(value && typeof value === "object" && !Array.isArray(value))) {
    return { object: "list", data: [] };
  }
  return {
    ...value,
    data: Array.isArray(value.data) ? [...value.data] : [],
  };
}

function getKnownModelSpec(modelId) {
  if (typeof modelId !== "string" || !modelId) return null;
  return KNOWN_MODEL_SPECS[modelId] ?? null;
}

function enrichModelCard(modelCard, modelId, nowSeconds, spec = getKnownModelSpec(modelId)) {
  const base = modelCard && typeof modelCard === "object" && !Array.isArray(modelCard) ? modelCard : {};
  if (!spec) {
    return {
      ...base,
      id: modelId,
      object: typeof base.object === "string" ? base.object : "model",
      created: Number.isFinite(base.created) ? base.created : nowSeconds,
      owned_by: typeof base.owned_by === "string" ? base.owned_by : "openai",
    };
  }

  return {
    ...base,
    id: modelId,
    object: typeof base.object === "string" ? base.object : "model",
    created: Number.isFinite(base.created) ? base.created : nowSeconds,
    owned_by: typeof base.owned_by === "string" ? base.owned_by : "openai",
    max_model_len: Number.isFinite(base.max_model_len) ? base.max_model_len : spec.contextWindow,
    context_window: Number.isFinite(base.context_window) ? base.context_window : spec.contextWindow,
    max_output_tokens: Number.isFinite(base.max_output_tokens) ? base.max_output_tokens : spec.maxOutputTokens,
    max_tokens: Number.isFinite(base.max_tokens) ? base.max_tokens : spec.maxOutputTokens,
    input_modalities: Array.isArray(base.input_modalities) ? base.input_modalities : spec.inputModalities,
    output_modalities: Array.isArray(base.output_modalities) ? base.output_modalities : spec.outputModalities,
    supports_reasoning:
      typeof base.supports_reasoning === "boolean" ? base.supports_reasoning : Boolean(spec.supportsReasoning),
    supports_tools: typeof base.supports_tools === "boolean" ? base.supports_tools : Boolean(spec.supportsTools),
  };
}

function mergeEmbeddingsModelIntoModelsJson(jsonObj, embeddings, nowSeconds) {
  if (!(jsonObj && typeof jsonObj === "object" && Array.isArray(jsonObj.data))) return jsonObj;
  if (!embeddings.baseUrl || !embeddings.model) return jsonObj;

  const ids = new Set(
    jsonObj.data.map((item) => (item && typeof item === "object" ? item.id : null)).filter((id) => typeof id === "string" && id.trim()),
  );

  if (!ids.has(embeddings.model)) {
    jsonObj.data.push({
      id: embeddings.model,
      object: "model",
      created: nowSeconds,
      owned_by: "local",
    });
  }

  return jsonObj;
}

function buildModelsPayload(jsonObj, embeddings, source) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const cloned = cloneJsonObject(jsonObj);
  const byId = new Map();

  for (const item of cloned.data) {
    if (!(item && typeof item === "object")) continue;
    const modelId = typeof item.id === "string" ? item.id.trim() : "";
    if (!modelId) continue;
    byId.set(modelId, enrichModelCard(item, modelId, nowSeconds));
  }

  const addedModelIds = [];
  for (const modelId of FALLBACK_MODELS) {
    if (!byId.has(modelId)) {
      byId.set(modelId, enrichModelCard(null, modelId, nowSeconds));
      addedModelIds.push(modelId);
    }
  }

  const aliasIds = [];
  for (const [modelId, modelCard] of [...byId.entries()]) {
    if (!getKnownModelSpec(modelId)) continue;
    if (typeof modelId !== "string" || !modelId || modelId.startsWith("text-embedding-")) continue;
    for (const suffix of CURSOR_REASONING_ALIAS_SUFFIXES) {
      const aliasId = `${modelId}${suffix}`;
      if (byId.has(aliasId)) continue;
      byId.set(aliasId, {
        ...modelCard,
        id: aliasId,
        parent_model: modelId,
        cursor_reasoning_effort: suffix.slice(1),
      });
      aliasIds.push(aliasId);
    }
  }

  const orderedIds = [...FALLBACK_MODELS, ...[...byId.keys()].filter((id) => !FALLBACK_MODELS.includes(id))];
  cloned.data = orderedIds
    .map((modelId) => byId.get(modelId))
    .filter(Boolean)
    .map((item) => ({ ...item }));

  mergeEmbeddingsModelIntoModelsJson(cloned, embeddings, nowSeconds);

  return {
    text: JSON.stringify(cloned),
    source,
    modelIds: cloned.data
      .map((item) => (item && typeof item === "object" && typeof item.id === "string" ? item.id : ""))
      .filter(Boolean),
    addedModelIds: [...addedModelIds, ...aliasIds],
  };
}

function buildFallbackModelsPayload(embeddings, source = "fallback") {
  return buildModelsPayload({ object: "list", data: [] }, embeddings, source);
}

export function createModelsService(config, upstreamClient) {
  let cache = {
    expiresAt: 0,
    payload: null,
  };
  let inflightRefresh = null;

  async function refreshModels(upstreamBearer, now) {
    try {
      const upstream = await upstreamClient.fetchModels(upstreamBearer);
      if (upstream.ok && upstream.text) {
        try {
          const parsed = JSON.parse(upstream.text);
          const payload = buildModelsPayload(parsed, config.embeddings, "upstream");
          cache = { payload, expiresAt: now + config.modelsCacheTtlMs };
          return payload;
        } catch {
          const payload = buildFallbackModelsPayload(config.embeddings, "fallback_invalid_upstream_json");
          cache = { payload, expiresAt: now + config.modelsCacheTtlMs };
          return payload;
        }
      }
      return null;
    } finally {
      inflightRefresh = null;
    }
  }

  async function getModelsResponse(upstreamBearer) {
    const now = Date.now();
    if (cache.payload && cache.expiresAt > now) {
      return { ...cache.payload, source: `${cache.payload.source}:cache` };
    }

    try {
      inflightRefresh ??= refreshModels(upstreamBearer, now);
      const refreshed = await inflightRefresh;
      if (refreshed) return refreshed;
    } catch {
      // Fall through to stale cache or baked-in fallback list.
    }

    if (cache.payload) {
      return { ...cache.payload, source: `${cache.payload.source}:stale` };
    }

    const payload = buildFallbackModelsPayload(config.embeddings);
    cache = { payload, expiresAt: now + config.modelsCacheTtlMs };
    return payload;
  }

  return {
    getModelsResponse,
  };
}
