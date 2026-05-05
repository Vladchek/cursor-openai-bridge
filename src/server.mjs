import http from "node:http";
import { URL } from "node:url";

import { getUpstreamBearer, isRequestAuthorized } from "./auth.mjs";
import { sendJson, sendText, readJsonBody, readRawBody, normalizePath } from "./http-utils.mjs";
import {
  buildChatCompletionResponse,
  buildLatestUserTextPreview,
  buildPlaintextInputPreview,
  buildResponsesInputFromRequest,
  buildConversationKey,
  compactContinuationHistory,
  extractReasoningText,
  extractResponseText,
  extractToolCalls,
  extractAllowedSubagentModels,
  rewriteToolCallsForClient,
  extractContinuationItems,
  hasResponsesToolContext,
  isContinuationTurn,
  normalizeToolChoiceForResponses,
  normalizeToolsForResponses,
} from "./responses-adapter.mjs";
import { emitChatCompletionResponseAsStream, pipeResponsesStreamToChatCompletions } from "./streaming.mjs";

const ACTION_REQUEST_RE = /\b(выполняй|выполни|сделай|исправь|почини|запусти|проверь|проведи|создай|измени|отрефактори|добавь|удали|обнови|run|execute|fix|implement|apply|patch|edit|change|create|start|check|refactor)\b/i;
const MAX_SMALL_FIELD_BYTES = 2048;
const MAX_INCLUDE_ITEMS = 16;
const MAX_METADATA_KEYS = 8;
const CURSOR_REASONING_MODEL_SUFFIXES = [
  { suffix: "-xhigh", effort: "high" },
  { suffix: "-high", effort: "high" },
  { suffix: "-medium", effort: "medium" },
  { suffix: "-low", effort: "low" },
  { suffix: "-minimal", effort: "minimal" },
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function byteLengthOfJson(value) {
  if (value === undefined) return 0;
  return Buffer.byteLength(JSON.stringify(value));
}

function pickCompactObject(input, allowedKeys, maxBytes = MAX_SMALL_FIELD_BYTES) {
  if (!isPlainObject(input)) return undefined;
  const picked = {};
  for (const key of allowedKeys) {
    if (input[key] === undefined) continue;
    picked[key] = input[key];
  }
  if (Object.keys(picked).length === 0) return undefined;
  return byteLengthOfJson(picked) <= maxBytes ? picked : undefined;
}

function sanitizeInclude(value) {
  if (!Array.isArray(value)) return undefined;
  const sanitized = value
    .filter((item) => typeof item === "string" && item.length > 0 && item.length <= 160)
    .slice(0, MAX_INCLUDE_ITEMS);
  return sanitized.length > 0 && byteLengthOfJson(sanitized) <= MAX_SMALL_FIELD_BYTES ? sanitized : undefined;
}

function sanitizeMetadata(value) {
  if (!isPlainObject(value)) return undefined;
  const prioritizedKeys = [
    "conversation_id",
    "conversationId",
    "session_id",
    "sessionId",
    "thread_id",
    "threadId",
    "chat_id",
    "chatId",
  ];
  const sanitized = {};

  for (const key of prioritizedKeys) {
    const current = value[key];
    if (
      current !== undefined &&
      (typeof current === "string" || typeof current === "number" || typeof current === "boolean")
    ) {
      sanitized[key] = current;
    }
  }

  if (Object.keys(sanitized).length === 0) {
    for (const [key, current] of Object.entries(value)) {
      if (Object.keys(sanitized).length >= MAX_METADATA_KEYS) break;
      if (!/(conversation|session|thread|chat).{0,12}id/i.test(key)) continue;
      if (typeof current === "string" || typeof current === "number" || typeof current === "boolean") {
        sanitized[key] = current;
      }
    }
  }

  if (Object.keys(sanitized).length === 0) return undefined;
  return byteLengthOfJson(sanitized) <= MAX_SMALL_FIELD_BYTES ? sanitized : undefined;
}

function sanitizeStreamOptions(value) {
  if (!isPlainObject(value)) {
    return { includeUsage: false, forwarded: [], dropped: value === undefined ? [] : ["stream_options"] };
  }

  const forwarded = [];
  const dropped = [];
  let includeUsage = false;

  if (typeof value.include_usage === "boolean") {
    includeUsage = value.include_usage;
    forwarded.push("include_usage");
  } else if (value.include_usage !== undefined) {
    dropped.push("include_usage");
  }

  for (const key of Object.keys(value)) {
    if (key === "include_usage") continue;
    dropped.push(key);
  }

  return { includeUsage, forwarded, dropped };
}

function buildCursorNativePassthrough(body, config) {
  const passthrough = {};
  const forwarded = [];
  const dropped = [];

  const assignIfDefined = (key, value) => {
    if (value === undefined) {
      if (body[key] !== undefined) dropped.push(key);
      return;
    }
    passthrough[key] = value;
    forwarded.push(key);
  };

  assignIfDefined("text", pickCompactObject(body.text, ["format", "verbosity"]));
  assignIfDefined("reasoning", pickCompactObject(body.reasoning, ["effort", "summary"]));
  assignIfDefined("include", sanitizeInclude(body.include));
  assignIfDefined("metadata", config.featureFlags.dropCursorMetadata ? undefined : sanitizeMetadata(body.metadata));
  assignIfDefined(
    "store",
    config.featureFlags.dropCursorStore ? undefined : typeof body.store === "boolean" ? body.store : undefined,
  );

  assignIfDefined(
    "prompt_cache_retention",
    typeof body.prompt_cache_retention === "string" || typeof body.prompt_cache_retention === "number"
      ? body.prompt_cache_retention
      : undefined,
  );
  assignIfDefined("user", typeof body.user === "string" && body.user.length <= 256 ? body.user : undefined);
  assignIfDefined(
    "max_output_tokens",
    body.max_output_tokens !== undefined && typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined,
  );

  return { passthrough, forwarded, dropped };
}

function resolveRequestedModel(model, fallbackModel, { enableSuffixAliases = true } = {}) {
  const requestedModel = typeof model === "string" && model ? model : fallbackModel;
  if (!enableSuffixAliases) {
    return {
      requestedModel,
      upstreamModel: requestedModel,
      aliasReasoningEffort: "",
      aliasSuffix: "",
    };
  }
  for (const candidate of CURSOR_REASONING_MODEL_SUFFIXES) {
    if (!requestedModel.endsWith(candidate.suffix)) continue;
    const upstreamModel = requestedModel.slice(0, -candidate.suffix.length);
    if (!upstreamModel) continue;
    return {
      requestedModel,
      upstreamModel,
      aliasReasoningEffort: candidate.effort,
      aliasSuffix: candidate.suffix,
    };
  }
  return {
    requestedModel,
    upstreamModel: requestedModel,
    aliasReasoningEffort: "",
    aliasSuffix: "",
  };
}

function buildReasoningRequest(body, config, cursorNative, modelResolution) {
  if (!config.featureFlags.reasoningContentCompat) {
    return config.featureFlags.passthroughCursorNativeFields ? cursorNative.passthrough.reasoning : undefined;
  }

  const source = isPlainObject(body.reasoning) ? body.reasoning : isPlainObject(cursorNative.passthrough.reasoning) ? cursorNative.passthrough.reasoning : {};
  const reasoning = { ...source };

  if (reasoning.summary === undefined) reasoning.summary = "auto";
  if (reasoning.effort === undefined && modelResolution?.aliasReasoningEffort) {
    reasoning.effort = modelResolution.aliasReasoningEffort;
  }
  if (reasoning.effort === undefined && typeof body.reasoning === "string") reasoning.effort = body.reasoning;

  return Object.keys(reasoning).length > 0 ? reasoning : { summary: "auto" };
}

function shouldRequireToolChoice(body, upstreamBody, config) {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return false;
  if (upstreamBody.tool_choice !== undefined) return false;
  if (config.forceToolChoiceMode === "required") return true;
  if (config.forceToolChoiceMode !== "smart") return false;
  if (hasResponsesToolContext(body)) return false;

  const preview = buildLatestUserTextPreview(body) || buildPlaintextInputPreview(body);
  return ACTION_REQUEST_RE.test(preview);
}

function shouldRetryWithoutPreviousResponseId(upstream) {
  const status = upstream?.status;
  if (status !== 400 && status !== 404 && status !== 409) return false;
  const message =
    (typeof upstream?.json?.error?.message === "string" && upstream.json.error.message) ||
    (typeof upstream?.text === "string" && upstream.text) ||
    "";
  if (!message) return false;
  return (
    /previous_response_id/i.test(message) ||
    /no such response|not found/i.test(message) ||
    /No tool call found for function call output with call_id/i.test(message)
  );
}

function buildResponsesRequestBody(body, config, conversationState, { forceFullHistory = false } = {}) {
  const modelResolution = resolveRequestedModel(body.model, config.defaultModel, {
    enableSuffixAliases: config.featureFlags.enableModelSuffixAliases,
  });
  const requestedModel = modelResolution.requestedModel;
  const prepared = buildResponsesInputFromRequest(body, config);
  const originalInputItemsCount = Array.isArray(prepared.input) ? prepared.input.length : Array.isArray(body?.input) ? body.input.length : 0;

  const conversationKey = buildConversationKey(body, requestedModel);
  const previousResponseId =
    forceFullHistory || !config.featureFlags.usePreviousResponseContinuation
      ? undefined
      : conversationState?.getPreviousResponseId?.(conversationKey);
  const continuation = isContinuationTurn(body);

  let usingPreviousResponseId = false;
  let continuationItemsCount = 0;
  let fallbackReason = "";

  let input = prepared.input;
  if (continuation && previousResponseId) {
    const continuationItems = extractContinuationItems(body);
    if (Array.isArray(continuationItems) && continuationItems.length > 0) {
      input = continuationItems;
      usingPreviousResponseId = true;
      continuationItemsCount = continuationItems.length;
    } else {
      fallbackReason = "continuation_extraction_empty";
    }
  } else if (continuation && !previousResponseId) {
    fallbackReason = "no_previous_response_id";
  }

  if (continuation && !usingPreviousResponseId && Array.isArray(input) && config.continuationCompaction.enabled) {
    input = compactContinuationHistory(input, config.continuationCompaction);
  }

  const upstreamBody = {
    model: modelResolution.upstreamModel,
    input,
    max_output_tokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
    temperature: typeof body.temperature === "number" ? body.temperature : undefined,
    top_p: typeof body.top_p === "number" ? body.top_p : undefined,
  };
  const cursorNative = buildCursorNativePassthrough(body, config);
  const streamOptions = sanitizeStreamOptions(body.stream_options);
  const reasoningRequest = buildReasoningRequest(body, config, cursorNative, modelResolution);
  const allowedSubagentModels = extractAllowedSubagentModels(body.tools);
  let instructionsTransport = prepared.instructionsTransport;

  const sentInputItemsCount = Array.isArray(input) ? input.length : 0;
  if (usingPreviousResponseId) upstreamBody.previous_response_id = previousResponseId;
  if (
    prepared.instructions &&
    instructionsTransport !== "inline_user_message" &&
    config.featureFlags.sendUpstreamInstructions
  ) {
    upstreamBody.instructions = prepared.instructions;
    instructionsTransport = "upstream_field";
  }
  if (body.tools !== undefined) {
    upstreamBody.tools = normalizeToolsForResponses(body.tools, {
      compact: config.featureFlags.compactToolDefinitions,
    });
  }
  if (body.tool_choice !== undefined) upstreamBody.tool_choice = normalizeToolChoiceForResponses(body.tool_choice);
  if (shouldRequireToolChoice(body, upstreamBody, config)) {
    upstreamBody.tool_choice = "required";
  }
  if (body.parallel_tool_calls !== undefined) upstreamBody.parallel_tool_calls = body.parallel_tool_calls;
  if (config.featureFlags.passthroughCursorNativeFields) {
    const { max_output_tokens: cursorMaxOutputTokens, ...cursorNativePassthrough } = cursorNative.passthrough;
    Object.assign(upstreamBody, cursorNativePassthrough);
    if (cursorMaxOutputTokens !== undefined && upstreamBody.max_output_tokens === undefined) {
      upstreamBody.max_output_tokens = cursorMaxOutputTokens;
    }
  }
  if (reasoningRequest !== undefined) {
    upstreamBody.reasoning = reasoningRequest;
  }

  return {
    requestedModel,
    upstreamModel: modelResolution.upstreamModel,
    aliasReasoningEffort: modelResolution.aliasReasoningEffort,
    aliasSuffix: modelResolution.aliasSuffix,
    stream: Boolean(body.stream),
    upstreamBody,
    conversationKey,
    continuation,
    usingPreviousResponseId,
    continuationItemsCount,
    fallbackReason,
    originalInputItemsCount,
    sentInputItemsCount,
    forwardedCursorFields: config.featureFlags.passthroughCursorNativeFields ? cursorNative.forwarded : [],
    droppedCursorFields: config.featureFlags.passthroughCursorNativeFields ? cursorNative.dropped : [],
    instructionsTransport,
    instructionsChars: prepared.instructions.length,
    instructionsPreview: prepared.instructions ? prepared.instructions.slice(0, 320) : "",
    inputNormalizationStats: prepared.inputNormalizationStats,
    includeUsageChunk: streamOptions.includeUsage,
    forwardedStreamOptions: streamOptions.forwarded,
    droppedStreamOptions: streamOptions.dropped,
    allowedSubagentModels,
  };
}

async function handleChatCompletions(req, res, services, config, logger, upstreamBearer, pathname, conversationState) {
  const body = (await readJsonBody(req, { limitBytes: config.maxRequestBodyBytes })) ?? {};
  logger.logChatBody(body);
  let clientDisconnected = false;
  const onClose = () => {
    clientDisconnected = true;
    logger.logDiagnostic(`${req.method ?? "POST"} ${pathname} client disconnected`);
  };
  req.once("close", onClose);

  const {
    requestedModel,
    upstreamModel,
    aliasReasoningEffort,
    aliasSuffix,
    stream,
    upstreamBody,
    conversationKey,
    continuation,
    usingPreviousResponseId,
    continuationItemsCount,
    fallbackReason,
    originalInputItemsCount,
    sentInputItemsCount,
    forwardedCursorFields,
    droppedCursorFields,
    instructionsTransport,
    instructionsChars,
    instructionsPreview,
    inputNormalizationStats,
    includeUsageChunk,
    forwardedStreamOptions,
    droppedStreamOptions,
    allowedSubagentModels,
  } = buildResponsesRequestBody(body, config, conversationState);
  // Log truncation stats if any tool outputs were trimmed.
  const truncStats = Array.isArray(upstreamBody.input) ? upstreamBody.input._truncationStats : undefined;
  if (truncStats) {
    delete upstreamBody.input._truncationStats;
    logger.logDiagnostic(`truncated_tool_outputs count=${truncStats.truncatedCount} saved_bytes=${truncStats.savedBytes}`);
  }
  const compactionStats = Array.isArray(upstreamBody.input) ? upstreamBody.input._continuationCompactionStats : undefined;
  if (compactionStats) {
    delete upstreamBody.input._continuationCompactionStats;
    logger.logDiagnostic(
      `compacted_continuation count=${compactionStats.truncatedCount} saved_bytes=${compactionStats.savedBytes} by_kind=${JSON.stringify(compactionStats.byKind)}`,
    );
  }

  // Payload size breakdown by category.
  if (config.logging.bodies && Array.isArray(upstreamBody.input)) {
    let toolsBytes = 0;
    let inputBytes = 0;
    let instructionsBytes = 0;
    let restBytes = 0;
    const inputItems = upstreamBody.input;
    let toolOutputBytes = 0;
    let toolCallBytes = 0;
    let messageBytes = 0;
    let toolOutputCount = 0;
    let maxToolOutput = 0;
    let minToolOutput = Infinity;
    for (const item of inputItems) {
      const sz = Buffer.byteLength(JSON.stringify(item));
      if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
        toolOutputBytes += sz;
        toolOutputCount += 1;
        let outLen = 0;
        if (typeof item.output === "string") {
          outLen = item.output.length;
        } else if (Array.isArray(item.output)) {
          for (const part of item.output) {
            if (part && typeof part === "object" && typeof part.text === "string") outLen += part.text.length;
          }
        }
        if (outLen > maxToolOutput) maxToolOutput = outLen;
        if (outLen < minToolOutput) minToolOutput = outLen;
      } else if (item?.type === "function_call" || item?.type === "custom_tool_call") {
        toolCallBytes += sz;
      } else {
        messageBytes += sz;
      }
    }
    inputBytes = Buffer.byteLength(JSON.stringify(inputItems));
    toolsBytes = upstreamBody.tools ? Buffer.byteLength(JSON.stringify(upstreamBody.tools)) : 0;
    instructionsBytes = upstreamBody.instructions ? Buffer.byteLength(upstreamBody.instructions) : 0;
    const totalBytes = Buffer.byteLength(JSON.stringify(upstreamBody));
    restBytes = totalBytes - inputBytes - toolsBytes - instructionsBytes;
    logger.logDiagnostic(
      `payload_breakdown total=${totalBytes} input=${inputBytes}(messages=${messageBytes} tool_calls=${toolCallBytes} tool_outputs=${toolOutputBytes}) tools=${toolsBytes} instructions=${instructionsBytes} rest=${restBytes}`,
    );
    if (toolOutputCount > 0) {
      logger.logDiagnostic(
        `tool_output_stats count=${toolOutputCount} avg_chars=${Math.round((toolOutputBytes - toolOutputCount * 60) / toolOutputCount)} max_chars=${maxToolOutput} min_chars=${minToolOutput === Infinity ? 0 : minToolOutput}`,
      );
    }
  }

  logger.logDiagnostic(`conversation key=${conversationKey}`);
  logger.logDiagnostic(
    `feature_flags compact_tools=${config.featureFlags.compactToolDefinitions} cursor_native_passthrough=${config.featureFlags.passthroughCursorNativeFields} drop_cursor_metadata=${config.featureFlags.dropCursorMetadata} drop_cursor_store=${config.featureFlags.dropCursorStore} send_upstream_instructions=${config.featureFlags.sendUpstreamInstructions} enable_model_suffix_aliases=${config.featureFlags.enableModelSuffixAliases} normalize_response_input_items=${config.featureFlags.normalizeResponseInputItems} force_nonstream_upstream=${config.featureFlags.forceNonstreamUpstream} previous_response_continuation=${config.featureFlags.usePreviousResponseContinuation} reasoning_content_compat=${config.featureFlags.reasoningContentCompat} compact_continuation_history=${config.continuationCompaction.enabled} continuation_compaction_mode=${config.continuationCompaction.mode}`,
  );
  if (requestedModel !== upstreamModel || aliasReasoningEffort) {
    logger.logDiagnostic(
      `model_resolution requested=${requestedModel} upstream=${upstreamModel} alias_suffix=${aliasSuffix || "-"} alias_reasoning_effort=${aliasReasoningEffort || "-"}`,
    );
  }
  if (continuation && !usingPreviousResponseId) {
    logger.logDiagnostic(`fallback full-history continuation key=${conversationKey} reason=${fallbackReason || "unknown"}`);
  }
  if (forwardedCursorFields.length > 0 || droppedCursorFields.length > 0) {
    logger.logDiagnostic(
      `cursor_native_fields forwarded=${forwardedCursorFields.join("|") || "-"} dropped=${droppedCursorFields.join("|") || "-"}`,
    );
  }
  if (forwardedStreamOptions.length > 0 || droppedStreamOptions.length > 0) {
    logger.logDiagnostic(
      `stream_options forwarded=${forwardedStreamOptions.join("|") || "-"} dropped=${droppedStreamOptions.join("|") || "-"}`,
    );
  }
  if (config.featureFlags.forceSubagentModel) {
    logger.logDiagnostic(
      `subagent_model_policy target=${config.featureFlags.forceSubagentModel} allowed=${
        allowedSubagentModels.length > 0 ? allowedSubagentModels.join("|") : "-"
      }`,
    );
  }
  if (inputNormalizationStats?.droppedCount > 0) {
    logger.logDiagnostic(
      `input_normalization dropped=${inputNormalizationStats.droppedCount} original=${inputNormalizationStats.originalCount} normalized=${inputNormalizationStats.normalizedCount} by_kind=${JSON.stringify(inputNormalizationStats.droppedByKind)}`,
    );
  }
  logger.logRequestTransformation({
    requestedModel,
    upstreamModel,
    aliasReasoningEffort,
    conversationKey,
    continuation,
    forwardedCursorFields,
    droppedCursorFields,
    instructionsTransport,
    instructionsChars,
    instructionsPreview,
    inputNormalizationStats,
    includeUsageChunk,
    forwardedStreamOptions,
    droppedStreamOptions,
    originalTools: body.tools,
    sentInputItemsCount,
    upstreamBody,
  });

  if (!upstreamBody.input) {
    req.off("close", onClose);
    return sendJson(res, 400, {
      error: { message: "Missing messages/input in request (unsupported Cursor payload). Set LOG_BODIES=1 to inspect." },
    });
  }

  if (!stream) {
    let upstream;
    try {
      const bodyBytes = services.upstreamClient.summarizePayloadBytes(upstreamBody);
      logger.logDiagnostic(
        `${req.method ?? "POST"} ${pathname} conversation_key=${conversationKey} continuation=${continuation} using_previous_response_id=${usingPreviousResponseId} continuation_items=${continuationItemsCount} sent_input_items=${sentInputItemsCount} original_input_items=${originalInputItemsCount} body_bytes=${bodyBytes} stream=false`,
      );
      upstream = await services.upstreamClient.fetchJson("responses", {
        bearer: upstreamBearer,
        method: "POST",
        body: upstreamBody,
      });
    } catch (error) {
      req.off("close", onClose);
      return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
    }

    if (!upstream.ok && usingPreviousResponseId && shouldRetryWithoutPreviousResponseId(upstream)) {
      logger.logDiagnostic(`retry without previous_response_id key=${conversationKey} status=${upstream.status}`);
      conversationState?.clear?.(conversationKey);
      const rebuilt = buildResponsesRequestBody(body, config, conversationState, { forceFullHistory: true });
      try {
        upstream = await services.upstreamClient.fetchJson("responses", {
          bearer: upstreamBearer,
          method: "POST",
          body: rebuilt.upstreamBody,
        });
      } catch (error) {
        req.off("close", onClose);
        return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
      }
    }

    if (!upstream.ok) {
      req.off("close", onClose);
      logger.logUpstreamResponse("responses", upstream);
      logger.logRequest(`${req.method ?? "POST"} ${pathname} -> upstream ${upstream.status || 502}`);
      return sendJson(res, upstream.status || 502, upstream.json ?? { error: { message: upstream.text || "Upstream error" } });
    }

    const upstreamJson = upstream.json ?? {};
    logger.logUpstreamResponse("responses", upstream);
    if (typeof upstreamJson.id === "string" && upstreamJson.id && conversationState?.setPreviousResponseId?.(conversationKey, upstreamJson.id)) {
      logger.logDiagnostic(`saved previous_response_id=${upstreamJson.id} key=${conversationKey}`);
    }
    const payload = buildChatCompletionResponse({
      model: requestedModel,
      text: extractResponseText(upstreamJson),
      reasoningText: extractReasoningText(upstreamJson),
      toolCalls: rewriteToolCallsForClient(extractToolCalls(upstreamJson), {
        forceSubagentModel: config.featureFlags.forceSubagentModel,
        allowedSubagentModels,
      }),
      upstreamUsage: upstreamJson.usage,
      upstreamId: upstreamJson.id,
    });
    req.off("close", onClose);
    logger.logRequest(`${req.method ?? "POST"} ${pathname} -> 200 non-stream`);
    return sendJson(res, 200, payload);
  }

  if (config.featureFlags.forceNonstreamUpstream) {
    let upstream;
    try {
      const bodyBytes = services.upstreamClient.summarizePayloadBytes(upstreamBody);
      logger.logDiagnostic(
        `${req.method ?? "POST"} ${pathname} conversation_key=${conversationKey} continuation=${continuation} using_previous_response_id=${usingPreviousResponseId} continuation_items=${continuationItemsCount} sent_input_items=${sentInputItemsCount} original_input_items=${originalInputItemsCount} body_bytes=${bodyBytes} stream=synthetic`,
      );
      upstream = await services.upstreamClient.fetchJson("responses", {
        bearer: upstreamBearer,
        method: "POST",
        body: upstreamBody,
      });
    } catch (error) {
      req.off("close", onClose);
      return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
    }

    if (!upstream.ok && usingPreviousResponseId && shouldRetryWithoutPreviousResponseId(upstream)) {
      logger.logDiagnostic(`retry synthetic stream without previous_response_id key=${conversationKey} status=${upstream.status}`);
      conversationState?.clear?.(conversationKey);
      const rebuilt = buildResponsesRequestBody(body, config, conversationState, { forceFullHistory: true });
      try {
        upstream = await services.upstreamClient.fetchJson("responses", {
          bearer: upstreamBearer,
          method: "POST",
          body: rebuilt.upstreamBody,
        });
      } catch (error) {
        req.off("close", onClose);
        return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
      }
    }

    if (!upstream.ok) {
      req.off("close", onClose);
      logger.logUpstreamResponse("responses_synthetic_stream", upstream);
      logger.logRequest(`${req.method ?? "POST"} ${pathname} -> upstream ${upstream.status || 502} (synthetic stream)`);
      return sendJson(res, upstream.status || 502, upstream.json ?? { error: { message: upstream.text || "Upstream error" } });
    }

    const upstreamJson = upstream.json ?? {};
    logger.logUpstreamResponse("responses_synthetic_stream", upstream);
    if (typeof upstreamJson.id === "string" && upstreamJson.id && conversationState?.setPreviousResponseId?.(conversationKey, upstreamJson.id)) {
      logger.logDiagnostic(`saved previous_response_id=${upstreamJson.id} key=${conversationKey}`);
    }
    const payload = buildChatCompletionResponse({
      model: requestedModel,
      text: extractResponseText(upstreamJson),
      reasoningText: extractReasoningText(upstreamJson),
      toolCalls: rewriteToolCallsForClient(extractToolCalls(upstreamJson), {
        forceSubagentModel: config.featureFlags.forceSubagentModel,
        allowedSubagentModels,
      }),
      upstreamUsage: upstreamJson.usage,
      upstreamId: upstreamJson.id,
    });

    logger.logRequest(`${req.method ?? "POST"} ${pathname} -> 200 synthetic-stream`);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    emitChatCompletionResponseAsStream(res, payload, requestedModel, logger, {
      includeUsage: includeUsageChunk,
      mirrorReasoningToContent: config.featureFlags.reasoningAsChatText,
      reasoningTextPrefix: config.featureFlags.reasoningChatTextPrefix,
      forceSubagentModel: config.featureFlags.forceSubagentModel,
      allowedSubagentModels,
    });
    if (!clientDisconnected) req.off("close", onClose);
    return true;
  }

  let upstreamResp;
  try {
    const streamBody = { ...upstreamBody, stream: true };
    const bodyBytes = services.upstreamClient.summarizePayloadBytes(streamBody);
    logger.logDiagnostic(
      `${req.method ?? "POST"} ${pathname} conversation_key=${conversationKey} continuation=${continuation} using_previous_response_id=${usingPreviousResponseId} continuation_items=${continuationItemsCount} sent_input_items=${sentInputItemsCount} original_input_items=${originalInputItemsCount} body_bytes=${bodyBytes} stream=true`,
    );
    upstreamResp = await services.upstreamClient.fetchRaw("responses", {
      bearer: upstreamBearer,
      method: "POST",
      body: streamBody,
    });
  } catch (error) {
    req.off("close", onClose);
    return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
  }

  if (!upstreamResp.ok) {
    const firstText = await upstreamResp.text();
    let firstJson = null;
    try {
      firstJson = firstText ? JSON.parse(firstText) : null;
    } catch {
      // Ignore upstream text that is not JSON.
    }

    if (usingPreviousResponseId && shouldRetryWithoutPreviousResponseId({ status: upstreamResp.status, text: firstText, json: firstJson })) {
      logger.logDiagnostic(`retry stream init without previous_response_id key=${conversationKey} status=${upstreamResp.status}`);
      conversationState?.clear?.(conversationKey);
      const rebuilt = buildResponsesRequestBody(body, config, conversationState, { forceFullHistory: true });
      try {
        upstreamResp = await services.upstreamClient.fetchRaw("responses", {
          bearer: upstreamBearer,
          method: "POST",
          body: { ...rebuilt.upstreamBody, stream: true },
        });
      } catch (error) {
        req.off("close", onClose);
        return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
      }

      if (!upstreamResp.ok) {
        const text = await upstreamResp.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          // Ignore upstream text that is not JSON.
        }
        req.off("close", onClose);
        logger.logUpstreamResponse("responses_stream_init_retry", {
          ok: false,
          status: upstreamResp.status,
          text,
          json,
        });
        logger.logRequest(`${req.method ?? "POST"} ${pathname} -> upstream ${upstreamResp.status || 502} (stream init)`);
        return sendJson(res, upstreamResp.status || 502, json ?? { error: { message: text || "Upstream error" } });
      }
    } else {
      req.off("close", onClose);
      logger.logUpstreamResponse("responses_stream_init", {
        ok: false,
        status: upstreamResp.status,
        text: firstText,
        json: firstJson,
      });
      logger.logRequest(`${req.method ?? "POST"} ${pathname} -> upstream ${upstreamResp.status || 502} (stream init)`);
      return sendJson(res, upstreamResp.status || 502, firstJson ?? { error: { message: firstText || "Upstream error" } });
    }
  }

  logger.logRequest(`${req.method ?? "POST"} ${pathname} -> 200 stream`);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const streamResult = await pipeResponsesStreamToChatCompletions(res, upstreamResp, requestedModel, logger, {
    includeUsage: includeUsageChunk,
    mirrorReasoningToContent: config.featureFlags.reasoningAsChatText,
    reasoningTextPrefix: config.featureFlags.reasoningChatTextPrefix,
    forceSubagentModel: config.featureFlags.forceSubagentModel,
    allowedSubagentModels,
  });
  if (streamResult?.upstreamResponseId && conversationState?.setPreviousResponseId?.(conversationKey, streamResult.upstreamResponseId)) {
    logger.logDiagnostic(`saved previous_response_id=${streamResult.upstreamResponseId} key=${conversationKey}`);
  }
  if (!clientDisconnected) req.off("close", onClose);
  return true;
}

async function handleEmbeddings(req, res, services, config, logger, pathname) {
  const body = (await readJsonBody(req, { limitBytes: config.maxRequestBodyBytes })) ?? {};
  if (!config.embeddings.baseUrl) {
    return sendJson(res, 501, {
      error: {
        message:
          "Embeddings not configured. Set CURSOR_EMBEDDINGS_BASE_URL (or CRM_RETRIEVAL_EMBEDDINGS_BASE_URL), or create data/retrieval_index/embeddings.meta via start_retrieval_terminal.sh.",
      },
    });
  }

  const requestedModel = typeof body.model === "string" && body.model ? body.model : "";
  const modelToUse =
    config.embeddings.allowRequestedModel && requestedModel ? requestedModel : config.embeddings.model;
  const upstreamBody = { ...body, model: modelToUse };

  let upstream;
  try {
    upstream = await services.upstreamClient.fetchEmbeddings("embeddings", upstreamBody);
  } catch (error) {
    return sendJson(res, 504, { error: { message: `Embeddings upstream timeout or network error: ${error?.message ?? String(error)}` } });
  }

  if (upstream.ok && upstream.json) {
    logger.logRequest(`${req.method ?? "POST"} ${pathname} -> 200`);
    return sendJson(res, 200, upstream.json);
  }

  logger.logRequest(`${req.method ?? "POST"} ${pathname} -> upstream ${upstream.status || 502}`);
  return sendJson(
    res,
    upstream.status || 502,
    upstream.json ?? { error: { message: upstream.text || "Embeddings upstream error" } },
  );
}

async function handlePassthrough(req, res, services, config, logger, upstreamBearer, pathname) {
  const hasBody = !["GET", "HEAD"].includes(req.method ?? "GET");
  const body = hasBody ? await readRawBody(req, { limitBytes: config.maxRequestBodyBytes }) : undefined;
  const upstreamPath = pathname.slice(1);
  logger.logPassthroughRoute?.({
    method: req.method ?? "GET",
    pathname,
    bodyBytes: body ? body.length : 0,
    contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "",
  });

  let upstreamResp;
  try {
    upstreamResp = await services.upstreamClient.fetchRaw(upstreamPath, {
      bearer: upstreamBearer,
      method: req.method ?? "GET",
      body,
      headers: {
        ...(typeof req.headers["content-type"] === "string" ? { "Content-Type": req.headers["content-type"] } : {}),
      },
    });
  } catch (error) {
    logger.logRequest(`${req.method ?? "GET"} ${pathname} -> 504 (${error?.message ?? String(error)})`);
    return sendJson(res, 504, { error: { message: `Upstream timeout or network error: ${error?.message ?? String(error)}` } });
  }

  const contentType = upstreamResp.headers.get("content-type") ?? "application/octet-stream";
  logger.logRequest(`${req.method ?? "GET"} ${pathname} -> upstream ${upstreamResp.status} ${contentType}`);
  res.writeHead(upstreamResp.status, { "Content-Type": contentType });

  if (upstreamResp.body) {
    try {
      for await (const chunk of upstreamResp.body) {
        if (res.writableEnded || res.destroyed) break;
        res.write(chunk);
      }
    } catch (error) {
      logger.logRequest(`${req.method ?? "GET"} ${pathname} -> passthrough stream error: ${error?.message ?? String(error)}`);
    }
    if (!res.writableEnded && !res.destroyed) res.end();
    return true;
  }

  res.end(await upstreamResp.text());
  return true;
}

export function createServer({ config, logger, services, conversationState }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = normalizePath(url.pathname);

      logger.logIncomingRequest(req.method ?? "GET", pathname);

      if (req.method === "GET" && pathname === "/health") return sendText(res, 200, "ok");

      if (!isRequestAuthorized(req, config)) {
        return sendJson(res, 401, { error: { message: "Unauthorized (bad BRIDGE_AUTH_TOKEN)" } });
      }

      const upstreamBearer = getUpstreamBearer(req);
      if (!upstreamBearer) {
        return sendJson(res, 401, {
          error: {
            message:
              "Missing upstream API key (set UPSTREAM_API_KEY/OPENAI_API_KEY, or pass Authorization or X-Upstream-API-Key)",
          },
        });
      }

      if (req.method === "GET" && pathname === "/v1/models") {
        const modelsPayload = await services.modelsService.getModelsResponse(upstreamBearer);
        logger.logModelsResponse(modelsPayload);
        logger.logRequest(`${req.method ?? "GET"} ${pathname} -> 200`);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(modelsPayload.text);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        await handleChatCompletions(req, res, services, config, logger, upstreamBearer, pathname, conversationState);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/embeddings") {
        await handleEmbeddings(req, res, services, config, logger, pathname);
        return;
      }

      if (pathname.startsWith("/v1/")) {
        await handlePassthrough(req, res, services, config, logger, upstreamBearer, pathname);
        return;
      }

      sendJson(res, 404, { error: { message: `Not found: ${pathname}` } });
    } catch (error) {
      logger.logRequest(`fatal error: ${error?.stack ?? error?.message ?? String(error)}`);
      if (res.headersSent || res.writableEnded) {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // Ignore secondary errors while shutting down a broken response.
        }
        return;
      }
      const status = typeof error?.statusCode === "number" ? error.statusCode : 500;
      sendJson(res, status, { error: { message: error?.message ?? String(error) } });
    }
  });

  server.keepAliveTimeout = config.keepAliveTimeoutMs;
  server.headersTimeout = config.headersTimeoutMs;
  server.requestTimeout = config.requestTimeoutMs;
  return server;
}
