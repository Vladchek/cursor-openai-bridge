function truncate(value, maxLen = 240) {
  if (typeof value !== "string") return "";
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}...`;
}

function safeJson(value, maxLen = 1000) {
  try {
    return truncate(JSON.stringify(value), maxLen);
  } catch {
    return truncate(String(value), maxLen);
  }
}

function prettyJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function previewTextContent(content, maxLen = 120) {
  if (typeof content === "string") return truncate(content.replace(/\s+/g, " ").trim(), maxLen);
  if (Array.isArray(content)) {
    const text = content
      .map((item) => {
        if (!(item && typeof item === "object")) return "";
        if (typeof item.text === "string") return item.text;
        if (typeof item.content === "string") return item.content;
        if (typeof item.value === "string") return item.value;
        return "";
      })
      .filter(Boolean)
      .join(" ");
    return truncate(text.replace(/\s+/g, " ").trim(), maxLen);
  }
  if (isPlainObject(content)) {
    if (typeof content.text === "string") return truncate(content.text.replace(/\s+/g, " ").trim(), maxLen);
    if (typeof content.content === "string") return truncate(content.content.replace(/\s+/g, " ").trim(), maxLen);
    if (typeof content.value === "string") return truncate(content.value.replace(/\s+/g, " ").trim(), maxLen);
  }
  return "";
}

function summarizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "none";
  return messages
    .slice(0, 8)
    .map((message) => {
      if (!(message && typeof message === "object")) return typeof message;
      const role = typeof message.role === "string" ? message.role : "unknown";
      const preview = previewTextContent(message.content);
      return preview ? `${role}:${preview}` : role;
    })
    .join(" | ");
}

function summarizeInputItems(input) {
  if (typeof input === "string") return truncate(input.replace(/\s+/g, " ").trim(), 120);
  if (!Array.isArray(input) || input.length === 0) return "none";
  return input
    .slice(0, 8)
    .map((item) => {
      if (!(item && typeof item === "object")) return typeof item;
      const kind = item.type ?? item.role ?? "object";
      const preview =
        previewTextContent(item.content) ||
        previewTextContent(item.output) ||
        (typeof item.arguments === "string" ? truncate(item.arguments.replace(/\s+/g, " ").trim(), 80) : "");
      return preview ? `${kind}:${preview}` : kind;
    })
    .join(" | ");
}

function summarizeInputKinds(input) {
  if (!Array.isArray(input) || input.length === 0) return "-";
  const counts = new Map();
  for (const item of input) {
    const key =
      item && typeof item === "object"
        ? typeof item.type === "string" && item.type
          ? item.type
          : typeof item.role === "string" && item.role
            ? `role:${item.role}`
            : "object"
        : typeof item;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .slice(0, 16)
    .map(([key, count]) => `${key}:${count}`)
    .join(",");
}

function summarizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "none";
  return tools
    .slice(0, 12)
    .map((tool) => {
      if (!(tool && typeof tool === "object")) return typeof tool;
      if (tool.type === "function" && tool.function && typeof tool.function === "object") {
        return `${tool.type}:${tool.function.name ?? "unnamed"}`;
      }
      if (tool.type === "function") return `${tool.type}:${tool.name ?? "unnamed"}`;
      if (tool.type === "custom") return `${tool.type}:${tool.name ?? "unnamed"}`;
      return String(tool.type ?? "object");
    })
    .join(",");
}

function summarizeUsage(usage) {
  if (!(usage && typeof usage === "object")) return "-";
  const inputTokens = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const outputTokens = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  const totalTokens = Number.isFinite(usage.total_tokens) ? usage.total_tokens : inputTokens + outputTokens;
  return `input=${inputTokens} output=${outputTokens} total=${totalTokens}`;
}

const KNOWN_CHAT_BODY_KEYS = new Set([
  "model",
  "messages",
  "prompt",
  "input",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "max_tokens",
  "max_output_tokens",
  "temperature",
  "top_p",
  "text",
  "reasoning",
  "include",
  "metadata",
  "store",
  "prompt_cache_retention",
  "user",
]);

const KNOWN_INPUT_ITEM_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "function_call_output",
  "custom_tool_call_output",
]);

const KNOWN_INPUT_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const KNOWN_TOOL_TYPES = new Set(["function", "custom"]);

function summarizeUnknownRequestKeys(body) {
  if (!(body && typeof body === "object" && !Array.isArray(body))) return "-";
  const unknown = Object.keys(body).filter((key) => !KNOWN_CHAT_BODY_KEYS.has(key));
  return unknown.length > 0 ? unknown.join(",") : "-";
}

function summarizeUnknownInputTypes(input) {
  if (!Array.isArray(input) || input.length === 0) return "-";
  const counts = new Map();
  for (const item of input) {
    if (!(item && typeof item === "object")) continue;
    if (typeof item.type === "string" && item.type) {
      if (KNOWN_INPUT_ITEM_TYPES.has(item.type)) continue;
      counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
      continue;
    }
    if (typeof item.role === "string" && item.role) {
      if (KNOWN_INPUT_ROLES.has(item.role)) continue;
      const key = `role:${item.role}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      continue;
    }
    counts.set("object", (counts.get("object") ?? 0) + 1);
  }
  if (counts.size === 0) return "-";
  return [...counts.entries()]
    .map(([key, count]) => `${key}:${count}`)
    .join(",");
}

function summarizeUnknownToolTypes(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "-";
  const counts = new Map();
  for (const tool of tools) {
    if (!(tool && typeof tool === "object")) continue;
    const type = typeof tool.type === "string" && tool.type ? tool.type : "object";
    if (KNOWN_TOOL_TYPES.has(type)) continue;
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  if (counts.size === 0) return "-";
  return [...counts.entries()]
    .map(([key, count]) => `${key}:${count}`)
    .join(",");
}

export function createLogger(config) {
  let pendingText = "";
  const pendingToolArgs = new Map();

  function isDebugStreamMode() {
    return config.logging.streamMode === "debug";
  }

  function logRequest(message) {
    if (!config.logging.requests) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge:req] ${message}`);
  }

  function logDiagnostic(message) {
    if (!config.logging.requests) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge:diag] ${message}`);
  }

  function logStream(message) {
    if (!config.logging.streamEvents) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge:stream] ${message}`);
  }

  function appendTextDelta(delta) {
    if (!config.logging.streamEvents || !delta) return;
    pendingText += delta;
  }

  function flushTextDelta(reason = "text") {
    if (!config.logging.streamEvents || !pendingText) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge:stream] ${reason}=${JSON.stringify(pendingText)}`);
    pendingText = "";
  }

  function startToolArgs(index, name) {
    if (!config.logging.streamEvents) return;
    pendingToolArgs.set(index, { name, value: "" });
    if (!isDebugStreamMode()) {
      // eslint-disable-next-line no-console
      console.log(`[bridge:stream] tool_call[${index}] ${name}`);
    }
  }

  function appendToolArgs(index, delta) {
    if (!config.logging.streamEvents || !delta) return;
    const entry = pendingToolArgs.get(index);
    if (!entry) return;
    entry.value += delta;
    pendingToolArgs.set(index, entry);
  }

  function flushToolArgs(index, reason = "tool_args") {
    if (!config.logging.streamEvents) return;
    const entry = pendingToolArgs.get(index);
    if (!entry) return;
    pendingToolArgs.delete(index);
    if (!entry.value) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge:stream] ${reason}[${index}] ${entry.name}=${JSON.stringify(truncate(entry.value, 240))}`);
  }

  function flushAllToolArgs(reason = "tool_args") {
    for (const index of [...pendingToolArgs.keys()]) flushToolArgs(index, reason);
  }

  function logToolCallStart(index, name) {
    if (!config.logging.streamEvents) return;
    startToolArgs(index, name);
    if (isDebugStreamMode()) {
      // eslint-disable-next-line no-console
      console.log(`[bridge:stream] emit tool_call start index=${index} name=${name}`);
    }
  }

  function logToolCallArgsDelta(index, delta) {
    if (!config.logging.streamEvents) return;
    appendToolArgs(index, delta);
    if (isDebugStreamMode()) {
      // eslint-disable-next-line no-console
      console.log(`[bridge:stream] emit tool_call args index=${index} delta=${JSON.stringify(delta)}`);
    }
  }

  function logIncomingRequest(method, pathname) {
    if (!config.logging.requests) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge] ${method} ${pathname}`);
  }

  function logChatBody(body) {
    if (!config.logging.bodies) return;
    const inputSummary = Array.isArray(body.input)
      ? `array(${body.input.length})`
      : body.input && typeof body.input === "object"
        ? `object:${Object.keys(body.input).slice(0, 8).join("|")}`
        : typeof body.input;
    // eslint-disable-next-line no-console
    console.log(
      `[bridge] chat model=${body.model ?? "-"} keys=${Object.keys(body).sort().join(",")} messages=${
        Array.isArray(body.messages) ? body.messages.length : "n/a"
      } stream=${Boolean(body.stream)} input=${inputSummary} tools=${Array.isArray(body.tools) ? body.tools.length : 0}`,
    );
    const unknownKeys = summarizeUnknownRequestKeys(body);
    if (unknownKeys !== "-") {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat unknown_keys=${unknownKeys}`);
    }
    if (Array.isArray(body.messages) && body.messages.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat messages=${summarizeMessages(body.messages)}`);
    }
    if (Array.isArray(body.input) && body.input.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat input=${summarizeInputItems(body.input)}`);
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat input_kinds=${summarizeInputKinds(body.input)}`);
      const unknownInputTypes = summarizeUnknownInputTypes(body.input);
      if (unknownInputTypes !== "-") {
        // eslint-disable-next-line no-console
        console.log(`[bridge] chat unknown_input_types=${unknownInputTypes}`);
      }
    }
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat tools=${summarizeTools(body.tools)}`);
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat tool_sample=${safeJson(body.tools.slice(0, 3), 2000)}`);
      const unknownToolTypes = summarizeUnknownToolTypes(body.tools);
      if (unknownToolTypes !== "-") {
        // eslint-disable-next-line no-console
        console.log(`[bridge] chat unknown_tool_types=${unknownToolTypes}`);
      }
    }
    if (body.metadata !== undefined) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat metadata=${safeJson(body.metadata, 800)}`);
    }
    if (body.include !== undefined) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat include=${safeJson(body.include, 400)}`);
    }
    if (body.reasoning !== undefined || body.text !== undefined || body.store !== undefined) {
      // eslint-disable-next-line no-console
      console.log(
        `[bridge] chat cursor_native reasoning=${safeJson(body.reasoning, 240)} text=${safeJson(body.text, 240)} store=${safeJson(body.store, 120)}`,
      );
    }
    if (body.stream_options !== undefined) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] chat stream_options=${safeJson(body.stream_options, 240)}`);
    }
    logRawJson("cursor_request_body", body);
  }

  function logRequestTransformation(details) {
    if (!config.logging.bodies) return;
    const upstreamKeys = Object.keys(details.upstreamBody ?? {}).sort().join(",");
    const toolInCount = Array.isArray(details.originalTools) ? details.originalTools.length : 0;
    const toolOutCount = Array.isArray(details.upstreamBody?.tools) ? details.upstreamBody.tools.length : 0;
    // eslint-disable-next-line no-console
    console.log(
      `[bridge] transform model=${details.requestedModel} upstream_model=${details.upstreamModel ?? details.requestedModel} alias_reasoning_effort=${details.aliasReasoningEffort || "-"} conversation_key=${details.conversationKey} instructions=${details.instructionsTransport} instructions_chars=${details.instructionsChars} continuation=${details.continuation} upstream_keys=${upstreamKeys}`,
    );
    // eslint-disable-next-line no-console
    console.log(
      `[bridge] transform cursor_fields forwarded=${details.forwardedCursorFields.join("|") || "-"} dropped=${details.droppedCursorFields.join("|") || "-"} tools_in=${toolInCount} tools_out=${toolOutCount} input_items=${details.sentInputItemsCount}`,
    );
    if (details.forwardedStreamOptions?.length || details.droppedStreamOptions?.length) {
      // eslint-disable-next-line no-console
      console.log(
        `[bridge] transform stream_options forwarded=${details.forwardedStreamOptions.join("|") || "-"} dropped=${details.droppedStreamOptions.join("|") || "-"}`,
      );
    }
    if (details.inputNormalizationStats?.droppedCount > 0) {
      // eslint-disable-next-line no-console
      console.log(
        `[bridge] transform input_normalization dropped=${details.inputNormalizationStats.droppedCount} original=${details.inputNormalizationStats.originalCount} normalized=${details.inputNormalizationStats.normalizedCount} by_kind=${safeJson(details.inputNormalizationStats.droppedByKind, 800)}`,
      );
    }
    if (details.includeUsageChunk) {
      // eslint-disable-next-line no-console
      console.log("[bridge] transform stream_usage_chunk=enabled");
    }
    if (details.instructionsPreview) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] transform instructions_preview=${JSON.stringify(details.instructionsPreview)}`);
    }
    if (details.upstreamBody?.input !== undefined) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] transform upstream_input=${summarizeInputItems(details.upstreamBody.input)}`);
    }
    if (Array.isArray(details.upstreamBody?.tools) && details.upstreamBody.tools.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] transform upstream_tools=${summarizeTools(details.upstreamBody.tools)}`);
      // eslint-disable-next-line no-console
      console.log(`[bridge] transform upstream_tool_sample=${safeJson(details.upstreamBody.tools.slice(0, 3), 2000)}`);
    }
    logRawJson("upstream_request_body", details.upstreamBody);
  }

  function logUpstreamResponse(label, upstream) {
    if (!config.logging.bodies) return;
    const usage = summarizeUsage(upstream?.json?.usage);
    const outputTypes = Array.isArray(upstream?.json?.output)
      ? upstream.json.output
          .map((item) => (item && typeof item === "object" ? item.type ?? "object" : typeof item))
          .slice(0, 12)
          .join(",")
      : "-";
    const errorMessage =
      (typeof upstream?.json?.error?.message === "string" && upstream.json.error.message) ||
      (typeof upstream?.text === "string" && truncate(upstream.text.replace(/\s+/g, " ").trim(), 500)) ||
      "-";
    // eslint-disable-next-line no-console
    console.log(
      `[bridge] upstream ${label} status=${upstream?.status ?? "-"} ok=${Boolean(upstream?.ok)} id=${upstream?.json?.id ?? "-"} usage=${usage} output=${outputTypes}`,
    );
    if (!upstream?.ok || upstream?.json?.error) {
      // eslint-disable-next-line no-console
      console.log(`[bridge] upstream ${label} error=${JSON.stringify(errorMessage)}`);
    }
  }

  function logModelsResponse(info) {
    if (!config.logging.bodies) return;
    // eslint-disable-next-line no-console
    console.log(
      `[bridge] models source=${info.source} count=${Array.isArray(info.modelIds) ? info.modelIds.length : 0} added=${Array.isArray(info.addedModelIds) ? info.addedModelIds.join("|") || "-" : "-"} ids=${(info.modelIds ?? []).slice(0, 24).join("|")}`,
    );
  }

  function logPassthroughRoute({ method, pathname, bodyBytes, contentType }) {
    if (!config.logging.requests) return;
    // eslint-disable-next-line no-console
    console.log(
      `[bridge:diag] passthrough_v1 method=${method || "GET"} path=${pathname} body_bytes=${bodyBytes ?? 0} content_type=${contentType || "-"}`,
    );
  }

  function logRawJson(label, value) {
    if (!config.logging.rawBodies) return;
    // eslint-disable-next-line no-console
    console.log(`[bridge:raw] ${label} begin`);
    // eslint-disable-next-line no-console
    console.log(prettyJson(value));
    // eslint-disable-next-line no-console
    console.log(`[bridge:raw] ${label} end`);
  }

  return {
    appendTextDelta,
    flushAllToolArgs,
    flushTextDelta,
    flushToolArgs,
    logChatBody,
    logDiagnostic,
    logIncomingRequest,
    logModelsResponse,
    logPassthroughRoute,
    logRequest,
    logRequestTransformation,
    logStream,
    logToolCallArgsDelta,
    logToolCallStart,
    logUpstreamResponse,
  };
}
