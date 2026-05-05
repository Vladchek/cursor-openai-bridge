import { writeSse } from "./http-utils.mjs";

function parseSseFrame(frame) {
  const lines = frame.split("\n").map((line) => line.replace(/\r$/, ""));
  let eventName = "";
  const dataLines = [];

  for (const line of lines) {
    if (line.startsWith("event:")) eventName = line.slice("event:".length).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
  }

  const dataText = dataLines.join("\n").trim();
  if (!dataText || dataText === "[DONE]") return null;

  try {
    return {
      eventName,
      payload: JSON.parse(dataText),
    };
  } catch {
    return null;
  }
}

function createStreamState(requestedModel, logger) {
  return {
    buffer: "",
    chunkId: `chatcmpl_local_${Math.floor(Date.now() / 1000)}`,
    created: Math.floor(Date.now() / 1000),
    requestedModel,
    upstreamResponseId: "",
    sawToolCall: false,
    toolCalls: new Map(),
    pendingReasoning: "",
    emittedReasoningChunks: 0,
    mirroredReasoningChunks: 0,
    reasoningTextOpened: false,
    reasoningTextSeparatorPending: false,
    usage: null,
    logger,
    mirrorReasoningToContent: false,
    reasoningTextPrefix: "[thinking]",
    forceSubagentModel: "",
    allowedSubagentModels: [],
  };
}

function normalizeUsage(usage) {
  if (!(usage && typeof usage === "object")) return null;
  const promptTokens = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const completionTokens = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  const totalTokens = Number.isFinite(usage.total_tokens) ? usage.total_tokens : promptTokens + completionTokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
}

function emitUsageChunk(res, state) {
  if (!state.usage) return;
  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [],
    usage: state.usage,
  });
}

function emitAssistantRole(res, state) {
  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });
}

function emitContentDelta(res, state, delta) {
  if (typeof delta !== "string" || delta.length === 0) return;
  state.logger.appendTextDelta?.(delta);
  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
  });
}

function flushMirroredReasoningSeparator(res, state) {
  if (!state.mirrorReasoningToContent || !state.reasoningTextSeparatorPending) return;
  state.reasoningTextSeparatorPending = false;
  emitContentDelta(res, state, "\n\n");
}

function formatReasoningForChat(prefix, delta, isFirstChunk) {
  if (!isFirstChunk) return delta;
  const cleanPrefix = typeof prefix === "string" ? prefix.trim() : "";
  return cleanPrefix ? `${cleanPrefix}\n\n${delta}` : delta;
}

function emitMirroredReasoningDelta(res, state, delta) {
  if (!state.mirrorReasoningToContent || typeof delta !== "string" || delta.length === 0) return;
  const contentDelta = formatReasoningForChat(state.reasoningTextPrefix, delta, !state.reasoningTextOpened);
  state.reasoningTextOpened = true;
  state.reasoningTextSeparatorPending = true;
  state.mirroredReasoningChunks += 1;
  state.logger.logStream?.(`emit_reasoning_as_content[${state.mirroredReasoningChunks}]=${JSON.stringify(delta)}`);
  emitContentDelta(res, state, contentDelta);
}

function emitToolCallStart(res, state, { key, id, name }) {
  flushMirroredReasoningSeparator(res, state);
  state.logger.flushTextDelta?.("text");
  const index = state.toolCalls.size;
  state.toolCalls.set(key, {
    index,
    id,
    name,
    arguments: "",
  });
  state.sawToolCall = true;
  state.logger.logToolCallStart?.(index, name);

  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index,
              id,
              type: "function",
              function: {
                name,
                arguments: "",
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });
}

function emitToolCallArgumentsDelta(res, state, toolState, delta) {
  flushMirroredReasoningSeparator(res, state);
  state.logger.flushTextDelta?.("text");
  toolState.arguments += delta;
  state.logger.logToolCallArgsDelta?.(toolState.index, delta);

  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: toolState.index,
              function: {
                arguments: delta,
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });
}

function maybeRewriteToolArguments(
  toolName,
  rawArguments,
  forcedSubagentModel,
  allowedSubagentModels,
  logger,
  logPrefix = "tool_args",
) {
  if (toolName !== "Subagent") {
    return { arguments: rawArguments, changed: false };
  }
  if (!(typeof forcedSubagentModel === "string" && forcedSubagentModel.trim())) {
    return { arguments: rawArguments, changed: false };
  }
  if (!(Array.isArray(allowedSubagentModels) && allowedSubagentModels.includes(forcedSubagentModel.trim()))) {
    logger?.logStream?.(
      `${logPrefix}_subagent_model_rewrite skipped=unsupported_target target=${forcedSubagentModel.trim()} allowed=${
        Array.isArray(allowedSubagentModels) && allowedSubagentModels.length > 0 ? allowedSubagentModels.join("|") : "-"
      }`,
    );
    return { arguments: rawArguments, changed: false };
  }
  if (typeof rawArguments !== "string" || !rawArguments.trim()) {
    return { arguments: rawArguments, changed: false };
  }

  try {
    const parsed = JSON.parse(rawArguments);
    if (!(parsed && typeof parsed === "object" && !Array.isArray(parsed))) {
      return { arguments: rawArguments, changed: false };
    }
    const previousModel = typeof parsed.model === "string" ? parsed.model : "";
    if (previousModel === forcedSubagentModel.trim()) {
      return { arguments: rawArguments, changed: false };
    }
    const rewritten = JSON.stringify({
      ...parsed,
      model: forcedSubagentModel.trim(),
    });
    logger?.logStream?.(
      `${logPrefix}_subagent_model_rewrite from=${previousModel || "-"} to=${forcedSubagentModel.trim()}`,
    );
    return { arguments: rewritten, changed: true };
  } catch {
    logger?.logStream?.(`${logPrefix}_subagent_model_rewrite skipped=invalid_json`);
    return { arguments: rawArguments, changed: false };
  }
}

function emitReasoningDelta(res, state, delta) {
  if (typeof delta !== "string" || delta.length === 0) return;
  state.pendingReasoning += delta;
  state.emittedReasoningChunks += 1;
  state.logger.logStream?.(`emit_reasoning_chunk[${state.emittedReasoningChunks}]=${JSON.stringify(delta)}`);
  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [{ index: 0, delta: { reasoning_content: delta, reasoning: delta }, finish_reason: null }],
  });
  emitMirroredReasoningDelta(res, state, delta);
}

function handleStreamEvent(res, state, payload, eventName) {
  const type = payload?.type ?? eventName;
  if (
    type !== "response.output_text.delta" &&
    type !== "response.function_call_arguments.delta" &&
    type !== "response.reasoning_text.delta" &&
    type !== "response.reasoning_summary_text.delta"
  ) {
    state.logger.flushTextDelta?.("text");
    if (type !== "response.function_call_arguments.done" && type !== "response.output_item.done") {
      state.logger.flushAllToolArgs?.("tool_args");
    }
    state.logger.logStream(`upstream type=${type}`);
  }

  if (type === "response.created" && payload?.response?.id) {
    state.upstreamResponseId = payload.response.id;
    state.chunkId = `chatcmpl_${payload.response.id}`;
    state.logger.logStream(`set chunkId=${state.chunkId}`);
    return;
  }

  if (type === "response.completed") {
    state.usage = normalizeUsage(payload?.response?.usage);
    return;
  }

  if (type === "response.output_item.added" && payload?.item?.type === "custom_tool_call") {
    const item = payload.item;
    const key = item.id || item.call_id || `ctc_${state.toolCalls.size}`;
    emitToolCallStart(res, state, {
      key,
      id: item.call_id || item.id || `call_${Date.now()}_${state.toolCalls.size}`,
      name: item.name || "ApplyPatch",
    });
    state.logger.logStream(`custom_tool_call added item=${JSON.stringify(item).slice(0, 4000)}`);
    return;
  }

  if (type === "response.custom_tool_call_input.delta") {
    const toolState = payload?.item_id ? state.toolCalls.get(payload.item_id) : null;
    const delta = payload?.delta;
    if (toolState && typeof delta === "string" && delta.length > 0) {
      emitToolCallArgumentsDelta(res, state, toolState, delta);
    }
    state.logger.logStream(`custom_tool_call input delta=${JSON.stringify(payload?.delta ?? "")}`);
    return;
  }

  if (type === "response.custom_tool_call_input.done") {
    const toolState = payload?.item_id ? state.toolCalls.get(payload.item_id) : null;
    const finalInput = payload?.input;
    if (toolState && typeof finalInput === "string" && finalInput.length > toolState.arguments.length) {
      emitToolCallArgumentsDelta(res, state, toolState, finalInput.slice(toolState.arguments.length));
    }
    state.logger.logStream(`custom_tool_call input done payload=${JSON.stringify(payload).slice(0, 4000)}`);
    return;
  }

  if (type === "response.output_item.added" && payload?.item?.type === "function_call") {
    const item = payload.item;
    const key = item.id || item.call_id || `fc_${state.toolCalls.size}`;
    emitToolCallStart(res, state, {
      key,
      id: item.call_id || item.id || `call_${Date.now()}_${state.toolCalls.size}`,
      name: item.name || "",
    });
    return;
  }

  if (type === "response.function_call_arguments.delta") {
    const toolState = payload?.item_id ? state.toolCalls.get(payload.item_id) : null;
    if (toolState && typeof payload?.delta === "string") {
      if (toolState.name === "Subagent" && state.forceSubagentModel) {
        toolState.arguments += payload.delta;
      } else {
        emitToolCallArgumentsDelta(res, state, toolState, payload.delta);
      }
    }
    return;
  }

  if (type === "response.function_call_arguments.done") {
    const toolState = payload?.item_id ? state.toolCalls.get(payload.item_id) : null;
    if (toolState) {
      if (toolState.name === "Subagent" && state.forceSubagentModel) {
        const finalArguments =
          typeof payload?.arguments === "string" && payload.arguments.length > toolState.arguments.length
            ? payload.arguments
            : toolState.arguments;
        const rewritten = maybeRewriteToolArguments(
          toolState.name,
          finalArguments,
          state.forceSubagentModel,
          state.allowedSubagentModels,
          state.logger,
          "stream",
        );
        toolState.arguments = "";
        if (rewritten.arguments) emitToolCallArgumentsDelta(res, state, toolState, rewritten.arguments);
      }
      state.logger.flushToolArgs?.(toolState.index, "tool_args");
    }
    return;
  }

  if (type === "response.output_text.delta") {
    const delta = payload?.delta;
    if (typeof delta === "string" && delta.length > 0) {
      flushMirroredReasoningSeparator(res, state);
      emitContentDelta(res, state, delta);
    }
    return;
  }

  if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") {
    const delta = payload?.delta;
    if (typeof delta === "string" && delta.length > 0) {
      state.logger.logStream(`reasoning_delta=${JSON.stringify(delta)}`);
      emitReasoningDelta(res, state, delta);
    }
    return;
  }

  if (type === "response.reasoning_text.done" || type === "response.reasoning_summary_text.done") {
    const text = payload?.text;
    if (typeof text === "string" && text.length > state.pendingReasoning.length) {
      const tail = text.slice(state.pendingReasoning.length);
      state.logger.logStream(`reasoning_done=${JSON.stringify(text)}`);
      emitReasoningDelta(res, state, tail);
    }
    return;
  }

  if (type === "response.output_text.done" || type === "response.content_part.done" || type === "response.output_item.done") {
    state.logger.flushTextDelta?.("text");
  }
}

function flushFrames(res, state) {
  while (true) {
    const index = state.buffer.indexOf("\n\n");
    if (index < 0) break;

    const frame = state.buffer.slice(0, index);
    state.buffer = state.buffer.slice(index + 2);

    const parsed = parseSseFrame(frame);
    if (!parsed) continue;
    handleStreamEvent(res, state, parsed.payload, parsed.eventName);
  }
}

export async function pipeResponsesStreamToChatCompletions(res, upstreamResp, requestedModel, logger, options = {}) {
  const state = createStreamState(requestedModel, logger);
  state.mirrorReasoningToContent = options.mirrorReasoningToContent === true;
  if (typeof options.reasoningTextPrefix === "string") state.reasoningTextPrefix = options.reasoningTextPrefix;
  if (typeof options.forceSubagentModel === "string") state.forceSubagentModel = options.forceSubagentModel.trim();
  if (Array.isArray(options.allowedSubagentModels)) state.allowedSubagentModels = options.allowedSubagentModels;
  const decoder = new TextDecoder();

  emitAssistantRole(res, state);

  let streamError = null;
  try {
    for await (const chunk of upstreamResp.body) {
      if (res.writableEnded || res.destroyed) break;
      state.buffer += decoder.decode(chunk, { stream: true });
      flushFrames(res, state);
    }
    state.buffer += decoder.decode();
    if (!res.writableEnded && !res.destroyed) flushFrames(res, state);
  } catch (error) {
    streamError = error;
    logger.flushTextDelta?.("text");
    logger.flushAllToolArgs?.("tool_args");
    logger.logStream(`upstream stream error: ${error?.message ?? String(error)}`);
  }

  if (res.writableEnded || res.destroyed) {
    return { upstreamResponseId: state.upstreamResponseId, sawToolCall: state.sawToolCall };
  }

  state.logger.flushTextDelta?.("text");
  state.logger.flushAllToolArgs?.("tool_args");
  flushMirroredReasoningSeparator(res, state);
  writeSse(res, {
    id: state.chunkId,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.requestedModel,
    choices: [{ index: 0, delta: {}, finish_reason: state.sawToolCall ? "tool_calls" : "stop" }],
  });
  if (options.includeUsage) emitUsageChunk(res, state);
  state.logger.logStream(
    `emit finish_reason=${state.sawToolCall ? "tool_calls" : "stop"} reasoning_chunks=${state.emittedReasoningChunks}${streamError ? " (after upstream error)" : ""}`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
  return { upstreamResponseId: state.upstreamResponseId, sawToolCall: state.sawToolCall };
}

export function emitChatCompletionResponseAsStream(res, payload, requestedModel, logger, options = {}) {
  const created = Math.floor(Date.now() / 1000);
  const chunkId = payload?.id ?? `chatcmpl_local_${created}`;
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const message = choice?.message ?? {};
  const finishReason = choice?.finish_reason ?? "stop";
  const usage = normalizeUsage(payload?.usage);
  let emittedReasoningChunks = 0;
  let reasoningMirrored = false;
  const reasoningTextPrefix = typeof options.reasoningTextPrefix === "string" ? options.reasoningTextPrefix : "[thinking]";
  const forceSubagentModel = typeof options.forceSubagentModel === "string" ? options.forceSubagentModel.trim() : "";
  const allowedSubagentModels = Array.isArray(options.allowedSubagentModels) ? options.allowedSubagentModels : [];

  writeSse(res, {
    id: chunkId,
    object: "chat.completion.chunk",
    created,
    model: requestedModel,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });

  if (typeof message.reasoning_content === "string" && message.reasoning_content.length > 0) {
    emittedReasoningChunks += 1;
    logger?.logStream?.(`emit_reasoning_chunk[${emittedReasoningChunks}]=${JSON.stringify(message.reasoning_content)}`);
    writeSse(res, {
      id: chunkId,
      object: "chat.completion.chunk",
      created,
      model: requestedModel,
      choices: [{ index: 0, delta: { reasoning_content: message.reasoning_content, reasoning: message.reasoning_content }, finish_reason: null }],
    });
    if (options.mirrorReasoningToContent === true) {
      reasoningMirrored = true;
      logger?.logStream?.(`emit_reasoning_as_content[1]=${JSON.stringify(message.reasoning_content)}`);
      const mirroredText = formatReasoningForChat(reasoningTextPrefix, message.reasoning_content, true);
      logger?.appendTextDelta?.(mirroredText);
      logger?.flushTextDelta?.("text");
      writeSse(res, {
        id: chunkId,
        object: "chat.completion.chunk",
        created,
        model: requestedModel,
        choices: [{ index: 0, delta: { content: mirroredText }, finish_reason: null }],
      });
    }
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    if (reasoningMirrored) {
      logger?.appendTextDelta?.("\n\n");
      logger?.flushTextDelta?.("text");
      writeSse(res, {
        id: chunkId,
        object: "chat.completion.chunk",
        created,
        model: requestedModel,
        choices: [{ index: 0, delta: { content: "\n\n" }, finish_reason: null }],
      });
    }
    message.tool_calls.forEach((toolCall, index) => {
      let toolArguments = toolCall?.function?.arguments ?? "";
      if ((toolCall?.function?.name ?? "") === "Subagent" && forceSubagentModel) {
        const rewritten = maybeRewriteToolArguments(
          "Subagent",
          toolArguments,
          forceSubagentModel,
          allowedSubagentModels,
          logger,
          "synthetic",
        );
        toolArguments = rewritten.arguments;
      }
      writeSse(res, {
        id: chunkId,
        object: "chat.completion.chunk",
        created,
        model: requestedModel,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: toolCall.id,
                  type: "function",
                  function: {
                    name: toolCall?.function?.name ?? "",
                    arguments: toolArguments,
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    });
  } else if (typeof message.content === "string" && message.content.length > 0) {
    if (reasoningMirrored) logger?.appendTextDelta?.("\n\n");
    if (reasoningMirrored) writeSse(res, {
      id: chunkId,
      object: "chat.completion.chunk",
      created,
      model: requestedModel,
      choices: [{ index: 0, delta: { content: "\n\n" }, finish_reason: null }],
    });
    logger?.appendTextDelta?.(message.content);
    logger?.flushTextDelta?.("text");
    writeSse(res, {
      id: chunkId,
      object: "chat.completion.chunk",
      created,
      model: requestedModel,
      choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }],
    });
  }

  writeSse(res, {
    id: chunkId,
    object: "chat.completion.chunk",
    created,
    model: requestedModel,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });
  if (options.includeUsage && usage) {
    writeSse(res, {
      id: chunkId,
      object: "chat.completion.chunk",
      created,
      model: requestedModel,
      choices: [],
      usage,
    });
  }
  logger?.logStream?.(`emit synthetic_stream finish_reason=${finishReason} reasoning_chunks=${emittedReasoningChunks}`);
  res.write("data: [DONE]\n\n");
  res.end();
}
