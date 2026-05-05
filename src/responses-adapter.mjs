import { createHash } from "node:crypto";

const TOOL_USE_INSTRUCTION = [
  "If tools are available and the user asks you to perform actions in the project, do not merely say that you will do it.",
  "Call the appropriate tool first.",
  "Only answer with a status/update after the tool call, or if no tool is actually needed.",
].join(" ");
const MAX_TOOL_DESCRIPTION_LENGTH = 240;

export function normalizeMessageText(content) {
  if (typeof content === "string") return content;

  if (content && typeof content === "object" && !Array.isArray(content)) {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
    if (typeof content.value === "string") return content.value;
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        if (typeof item.text === "string") return item.text;
        if (typeof item.content === "string") return item.content;
        if (typeof item.value === "string") return item.value;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return "";
}

function splitMessagesForResponses(messages) {
  if (!Array.isArray(messages)) return { instructions: "", input: "" };

  let instructions = "";
  const items = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") continue;

    const role = typeof message.role === "string" ? message.role : "user";
    const text = normalizeMessageText(message.content).trim();
    if (!text) continue;

    if (role === "system" || role === "developer") {
      instructions = instructions ? `${instructions}\n\n${text}` : text;
      continue;
    }

    items.push({ role, content: [{ type: "input_text", text }] });
  }

  return {
    instructions,
    input: items.length > 0 ? items : "",
  };
}

function buildInstructionCarrierText(instructions) {
  const normalized = typeof instructions === "string" ? instructions.trim() : "";
  if (!normalized) return "";
  return ["[Client system/developer instructions]", normalized].join("\n");
}

function createUserInputTextItem(text) {
  return {
    role: "user",
    content: [{ type: "input_text", text }],
  };
}

function inlineInstructionsIntoInput(input, instructions) {
  const carrierText = buildInstructionCarrierText(instructions);
  if (!carrierText) return input;

  const instructionItem = createUserInputTextItem(carrierText);
  if (Array.isArray(input)) return [instructionItem, ...input];
  if (typeof input === "string" && input.trim()) return [instructionItem, createUserInputTextItem(input.trim())];
  if (input && typeof input === "object") return [instructionItem, input];
  return [instructionItem];
}

export function buildPlaintextInputPreview(body) {
  const fromMessages = splitMessagesForResponses(body.messages);
  if (Array.isArray(fromMessages.input)) {
    const text = fromMessages.input
      .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
      .map((item) => (item && typeof item.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join("\n");
    if (text.trim()) return text.trim();
  }

  if (typeof body.prompt === "string" && body.prompt.trim()) return body.prompt.trim();
  if (typeof body.input === "string" && body.input.trim()) return body.input.trim();
  return "";
}

export function hasResponsesToolContext(body) {
  if (!Array.isArray(body.input)) return false;
  return body.input.some(
    (item) =>
      item &&
      typeof item === "object" &&
      (item.type === "function_call" ||
        item.type === "function_call_output" ||
        item.type === "custom_tool_call" ||
        item.type === "custom_tool_call_output"),
  );
}

export function isContinuationTurn(body) {
  if (!Array.isArray(body.input)) return false;
  return body.input.some(
    (item) =>
      item &&
      typeof item === "object" &&
      (item.type === "function_call" ||
        item.type === "function_call_output" ||
        item.type === "custom_tool_call" ||
        item.type === "custom_tool_call_output"),
  );
}

function extractTextFromResponsesMessageItem(item) {
  if (!item || typeof item !== "object") return "";
  if (!Array.isArray(item.content)) return "";
  return item.content
    .map((contentItem) => {
      if (!contentItem || typeof contentItem !== "object") return "";
      if (typeof contentItem.text === "string") return contentItem.text;
      if (typeof contentItem.content === "string") return contentItem.content;
      if (typeof contentItem.value === "string") return contentItem.value;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function extractContinuationItems(body) {
  if (!Array.isArray(body.input) || body.input.length === 0) return null;

  const outputTypes = new Set(["function_call_output", "custom_tool_call_output"]);

  const trailingUsers = [];
  let index = body.input.length - 1;
  while (index >= 0) {
    const item = body.input[index];
    if (!(item && typeof item === "object" && item.role === "user")) break;
    trailingUsers.push(item);
    index -= 1;
  }
  trailingUsers.reverse();

  const outputsTail = [];
  while (index >= 0) {
    const item = body.input[index];
    if (!(item && typeof item === "object" && outputTypes.has(item.type))) break;
    const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : typeof item.id === "string" ? item.id : "";
    if (!callId) return null;
    outputsTail.push(item);
    index -= 1;
  }
  outputsTail.reverse();

  if (outputsTail.length === 0) return null;
  return [...outputsTail, ...trailingUsers];
}

function extractToolNames(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) => {
      if (!tool || typeof tool !== "object") return "";
      if (tool.type === "function" && tool.function && typeof tool.function === "object") return tool.function.name ?? "";
      if (typeof tool.name === "string") return tool.name;
      if (tool.function && typeof tool.function === "object" && typeof tool.function.name === "string") return tool.function.name;
      return "";
    })
    .filter(Boolean)
    .slice(0, 64);
}

function extractMetadataConversationId(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "";

  const directKeys = [
    "conversation_id",
    "conversationId",
    "session_id",
    "sessionId",
    "thread_id",
    "threadId",
    "chat_id",
    "chatId",
  ];
  for (const key of directKeys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }

  for (const [key, value] of Object.entries(metadata)) {
    if (!/(conversation|session|thread|chat).{0,12}id/i.test(key)) continue;
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }

  return "";
}

export function buildConversationKey(body, fallbackModel = "") {
  const metaId = extractMetadataConversationId(body?.metadata);
  if (metaId) return `meta:${metaId}`;

  const model = typeof body?.model === "string" && body.model ? body.model : fallbackModel;
  const toolNames = extractToolNames(body?.tools);

  const seedTexts = [];
  if (Array.isArray(body?.messages)) {
    for (const message of body.messages.slice(0, 6)) {
      if (!message || typeof message !== "object") continue;
      const role = typeof message.role === "string" ? message.role : "user";
      const text = normalizeMessageText(message.content).trim();
      if (text) seedTexts.push(`${role}:${text.slice(0, 400)}`);
      if (seedTexts.length >= 6) break;
    }
  } else if (Array.isArray(body?.input)) {
    for (const item of body.input.slice(0, 6)) {
      if (!item || typeof item !== "object") continue;
      if (typeof item.role !== "string") continue;
      const text = extractTextFromResponsesMessageItem(item);
      if (text) seedTexts.push(`${item.role}:${text.slice(0, 400)}`);
      if (seedTexts.length >= 6) break;
    }
  }

  const material = JSON.stringify({ model, toolNames, seedTexts });
  const digest = createHash("sha256").update(material).digest("hex").slice(0, 20);
  return `hash:${digest}`;
}

export function buildLatestUserTextPreview(body) {
  if (Array.isArray(body.input)) {
    for (let index = body.input.length - 1; index >= 0; index -= 1) {
      const item = body.input[index];
      if (!item || typeof item !== "object") continue;
      if (item.role !== "user") continue;
      const text =
        Array.isArray(item.content)
          ? item.content
              .map((contentItem) => (contentItem && typeof contentItem.text === "string" ? contentItem.text : ""))
              .filter(Boolean)
              .join("\n")
              .trim()
          : "";
      if (text) return text;
    }
  }

  if (Array.isArray(body.messages)) {
    for (let index = body.messages.length - 1; index >= 0; index -= 1) {
      const message = body.messages[index];
      if (!message || typeof message !== "object") continue;
      if (message.role !== "user") continue;
      const text = normalizeMessageText(message.content).trim();
      if (text) return text;
    }
  }

  return buildPlaintextInputPreview(body);
}

export function buildResponsesInputFromRequest(body, config) {
  const fromMessages = splitMessagesForResponses(body.messages);
  const instructionsParts = [];
  let inputNormalizationStats = null;

  if (config.upstreamInstructions) instructionsParts.push(config.upstreamInstructions);
  if (fromMessages.instructions) instructionsParts.push(fromMessages.instructions);
  if (config.featureFlags.injectToolUseInstruction && Array.isArray(body.tools) && body.tools.length > 0) {
    instructionsParts.push(TOOL_USE_INSTRUCTION);
  }

  let input = fromMessages.input;
  if (!input) {
    if (typeof body.prompt === "string" && body.prompt.trim()) {
      input = body.prompt.trim();
    } else if (typeof body.input === "string" && body.input.trim()) {
      input = body.input.trim();
    } else if (Array.isArray(body.input) && body.input.length > 0) {
      input = body.input;
    } else if (body.input && typeof body.input === "object") {
      input = body.input;
    }
  }

  if (Array.isArray(input) && config.featureFlags.normalizeResponseInputItems) {
    const normalizedInput = normalizeResponsesInputItems(input);
    input = normalizedInput.input;
    if (normalizedInput.instructions) instructionsParts.push(normalizedInput.instructions);
    inputNormalizationStats = normalizedInput.stats ?? null;
  }

  const instructions = instructionsParts.join("\n\n").trim();
  const instructionsTransport =
    instructions && config.featureFlags.inlineCursorInstructions ? "inline_user_message" : instructions ? "dropped" : "none";
  if (instructionsTransport === "inline_user_message") {
    input = inlineInstructionsIntoInput(input, instructions);
  }

  // Truncate long tool outputs in older history items to reduce payload size.
  if (Array.isArray(input) && config.truncateToolOutputChars > 0) {
    input = truncateInputToolOutputs(input, config.truncateToolOutputChars, config.truncatePreserveTailItems);
  }

  return {
    instructions,
    instructionsTransport,
    input,
    inputNormalizationStats,
  };
}

function contentPartToInstructionText(part) {
  if (!(part && typeof part === "object")) return "";
  if (typeof part.text === "string") return part.text;
  if (typeof part.content === "string") return part.content;
  if (typeof part.value === "string") return part.value;
  return "";
}

function normalizeInputContentParts(content, role = "user") {
  const textPartType = role === "assistant" ? "output_text" : "input_text";

  if (typeof content === "string") {
    return content.trim() ? [{ type: textPartType, text: content }] : [];
  }

  if (content && typeof content === "object" && !Array.isArray(content)) {
    const text = contentPartToInstructionText(content);
    if (text) return [{ type: textPartType, text }];
    if (role === "assistant" && content.type === "refusal" && typeof content.refusal === "string" && content.refusal.trim()) {
      return [{ type: "refusal", refusal: content.refusal.trim() }];
    }
    return [];
  }

  if (!Array.isArray(content)) return [];

  const normalized = [];
  for (const part of content) {
    if (!(part && typeof part === "object")) continue;
    if (role === "assistant" && part.type === "refusal" && typeof part.refusal === "string" && part.refusal.trim()) {
      normalized.push({ type: "refusal", refusal: part.refusal.trim() });
      continue;
    }
    const text = contentPartToInstructionText(part);
    if (text) {
      normalized.push({ type: textPartType, text });
      continue;
    }

    if (part.type === "input_image" && (typeof part.image_url === "string" || typeof part.file_id === "string")) {
      normalized.push({
        type: "input_image",
        ...(typeof part.image_url === "string" ? { image_url: part.image_url } : {}),
        ...(typeof part.file_id === "string" ? { file_id: part.file_id } : {}),
        ...(typeof part.detail === "string" ? { detail: part.detail } : {}),
      });
      continue;
    }

    if (part.type === "input_file") {
      normalized.push({
        type: "input_file",
        ...(typeof part.file_id === "string" ? { file_id: part.file_id } : {}),
        ...(typeof part.filename === "string" ? { filename: part.filename } : {}),
        ...(typeof part.file_data === "string" ? { file_data: part.file_data } : {}),
      });
    }
  }

  return normalized;
}

function normalizeResponsesInputItems(input) {
  if (!Array.isArray(input)) return { input, instructions: "" };

  const normalized = [];
  const instructionParts = [];
  const stats = {
    originalCount: input.length,
    normalizedCount: 0,
    droppedCount: 0,
    droppedByKind: {},
  };
  let extractingLeadingInstructions = true;

  const markDropped = (kind) => {
    stats.droppedCount += 1;
    stats.droppedByKind[kind] = (stats.droppedByKind[kind] ?? 0) + 1;
  };

  for (const item of input) {
    if (!(item && typeof item === "object")) {
      markDropped("non_object");
      continue;
    }

    if (typeof item.role === "string") {
      const role = item.role;
      const content = normalizeInputContentParts(item.content, role);
      const instructionText = content.map((part) => part.text).filter(Boolean).join("\n").trim();

      if (extractingLeadingInstructions && (role === "system" || role === "developer")) {
        if (instructionText) instructionParts.push(instructionText);
        continue;
      }

      extractingLeadingInstructions = false;
      if (content.length > 0) {
        normalized.push({ role, content });
      } else {
        markDropped(`empty_role:${role}`);
      }
      continue;
    }

    extractingLeadingInstructions = false;

    if (item.type === "function_call") {
      const name = typeof item.name === "string" ? item.name : "";
      const callId =
        typeof item.call_id === "string" && item.call_id
          ? item.call_id
          : typeof item.id === "string" && item.id
            ? item.id
            : "";
      if (!name || !callId) {
        markDropped("invalid_function_call");
        continue;
      }
      normalized.push({
        type: "function_call",
        call_id: callId,
        name,
        arguments:
          typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
      continue;
    }

    if (item.type === "custom_tool_call") {
      const name = typeof item.name === "string" ? item.name : "";
      const callId =
        typeof item.call_id === "string" && item.call_id
          ? item.call_id
          : typeof item.id === "string" && item.id
            ? item.id
            : "";
      if (!name || !callId) {
        markDropped("invalid_custom_tool_call");
        continue;
      }
      normalized.push({
        type: "custom_tool_call",
        call_id: callId,
        name,
        input: typeof item.input === "string" ? item.input : "",
      });
      continue;
    }

    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const callId =
        typeof item.call_id === "string" && item.call_id
          ? item.call_id
          : typeof item.id === "string" && item.id
            ? item.id
            : "";
      if (!callId) {
        markDropped(`invalid_${item.type}`);
        continue;
      }

      let output = item.output;
      if (Array.isArray(output)) output = normalizeInputContentParts(output);
      normalized.push({
        type: item.type,
        call_id: callId,
        output: typeof output === "string" || Array.isArray(output) ? output : "",
      });
      continue;
    }

    markDropped(`unsupported_type:${typeof item.type === "string" && item.type ? item.type : "unknown"}`);
  }

  stats.normalizedCount = normalized.length;
  return {
    input: normalized,
    instructions: instructionParts.join("\n\n").trim(),
    stats,
  };
}

function truncateTextValue(text, limit) {
  if (typeof text !== "string" || text.length <= limit) return null;
  return `${text.slice(0, limit)}\n[…truncated ${text.length - limit} chars]`;
}

function truncateContentParts(parts, limit, stats, kind) {
  if (!Array.isArray(parts)) return parts;
  let changed = false;
  const result = parts.map((part) => {
    if (!(part && typeof part === "object")) return part;
    if (typeof part.text !== "string") return part;
    const truncated = truncateTextValue(part.text, limit);
    if (!truncated) return part;
    changed = true;
    stats.truncatedCount += 1;
    stats.savedBytes += Buffer.byteLength(part.text) - Buffer.byteLength(truncated);
    stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1;
    return { ...part, text: truncated };
  });
  return changed ? result : parts;
}

function truncateMiddleHistoryItem(item, index, options, middleStart, middleEnd, stats) {
  if (!(item && typeof item === "object")) return item;
  const oldestBandEnd = middleStart + Math.floor((middleEnd - middleStart) * options.oldestToolOutputRatio);
  const isOldestBand = index < oldestBandEnd;
  const messageLimit = isOldestBand ? Math.max(300, Math.floor(options.maxMessageChars / 2)) : options.maxMessageChars;
  const toolCallLimit = isOldestBand ? Math.max(120, Math.floor(options.maxToolCallChars / 2)) : options.maxToolCallChars;
  const toolOutputLimit = isOldestBand ? Math.max(120, Math.floor(options.maxToolOutputChars / 2)) : options.maxToolOutputChars;

  if (Array.isArray(item.content)) {
    const content = truncateContentParts(item.content, messageLimit, stats, "messages");
    return content === item.content ? item : { ...item, content };
  }

  if (item.type === "function_call") {
    if (typeof item.arguments === "string") {
      const truncated = truncateTextValue(item.arguments, toolCallLimit);
      if (!truncated) return item;
      stats.truncatedCount += 1;
      stats.savedBytes += Buffer.byteLength(item.arguments) - Buffer.byteLength(truncated);
      stats.byKind.tool_calls = (stats.byKind.tool_calls ?? 0) + 1;
      return { ...item, arguments: truncated };
    }
    return item;
  }

  if (item.type === "custom_tool_call") {
    if (typeof item.input === "string") {
      const truncated = truncateTextValue(item.input, toolCallLimit);
      if (!truncated) return item;
      stats.truncatedCount += 1;
      stats.savedBytes += Buffer.byteLength(item.input) - Buffer.byteLength(truncated);
      stats.byKind.tool_calls = (stats.byKind.tool_calls ?? 0) + 1;
      return { ...item, input: truncated };
    }
    return item;
  }

  if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
    if (typeof item.output === "string") {
      const truncated = truncateTextValue(item.output, toolOutputLimit);
      if (!truncated) return item;
      stats.truncatedCount += 1;
      stats.savedBytes += Buffer.byteLength(item.output) - Buffer.byteLength(truncated);
      stats.byKind.tool_outputs = (stats.byKind.tool_outputs ?? 0) + 1;
      return { ...item, output: truncated };
    }
    if (Array.isArray(item.output)) {
      const output = truncateContentParts(item.output, toolOutputLimit, stats, "tool_outputs");
      return output === item.output ? item : { ...item, output };
    }
  }

  return item;
}

function getToolCallId(item) {
  if (!(item && typeof item === "object")) return "";
  if (typeof item.call_id === "string" && item.call_id) return item.call_id;
  if (typeof item.id === "string" && item.id) return item.id;
  return "";
}

function isToolCallItem(item) {
  return item?.type === "function_call" || item?.type === "custom_tool_call";
}

function isToolOutputItem(item) {
  return item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
}

function dropMiddleHistoryItems(input, options, middleStart, middleEnd) {
  const keepIndexes = new Set();
  for (let index = 0; index < middleStart; index += 1) keepIndexes.add(index);
  for (let index = middleEnd; index < input.length; index += 1) keepIndexes.add(index);

  const callIndexById = new Map();
  input.forEach((item, index) => {
    if (!isToolCallItem(item)) return;
    const callId = getToolCallId(item);
    if (callId) callIndexById.set(callId, index);
  });

  let changed = true;
  while (changed) {
    changed = false;
    for (const index of [...keepIndexes]) {
      const item = input[index];
      if (!isToolOutputItem(item)) continue;
      const callId = getToolCallId(item);
      if (!callId) continue;
      const callIndex = callIndexById.get(callId);
      if (callIndex === undefined || keepIndexes.has(callIndex)) continue;
      keepIndexes.add(callIndex);
      changed = true;
    }
  }

  const keptIndexes = [...keepIndexes].sort((a, b) => a - b);
  const kept = keptIndexes.map((index) => input[index]);
  const droppedCount = input.length - kept.length;
  if (droppedCount <= 0) return input;

  const keptBytes = Buffer.byteLength(JSON.stringify(kept));
  const originalBytes = Buffer.byteLength(JSON.stringify(input));
  kept._continuationCompactionStats = {
    truncatedCount: droppedCount,
    savedBytes: Math.max(0, originalBytes - keptBytes),
    byKind: { dropped_items: droppedCount },
    mode: "drop",
  };
  return kept;
}

export function compactContinuationHistory(input, options) {
  if (!Array.isArray(input) || input.length === 0 || !options?.enabled) return input;

  const preserveHead = Math.max(0, options.preserveHeadItems ?? 0);
  const preserveTail = Math.max(0, options.preserveTailItems ?? 0);
  const middleStart = Math.min(preserveHead, input.length);
  const middleEnd = Math.max(middleStart, input.length - preserveTail);
  if (middleStart >= middleEnd) return input;

  if (options.mode === "drop") {
    return dropMiddleHistoryItems(input, options, middleStart, middleEnd);
  }

  const stats = { truncatedCount: 0, savedBytes: 0, byKind: {} };
  const result = input.map((item, index) => {
    if (index < middleStart || index >= middleEnd) return item;
    return truncateMiddleHistoryItem(item, index, options, middleStart, middleEnd, stats);
  });

  if (stats.truncatedCount > 0) {
    result._continuationCompactionStats = stats;
  }
  return result;
}

/**
 * Truncate function_call_output.output fields to reduce payload size.
 * Uses progressive strategy: older outputs are truncated more aggressively.
 * Handles both string outputs and array outputs (Responses API format:
 * [{type:"input_text", text:"..."}]).
 */
function truncateInputToolOutputs(input, maxChars, preserveTail) {
  if (!Array.isArray(input) || input.length === 0) return input;
  const tailStart = Math.max(0, input.length - preserveTail);
  const oldestEnd = Math.floor(tailStart * 0.5);
  const midEnd = Math.floor(tailStart * 0.75);
  let truncatedCount = 0;
  let savedBytes = 0;

  const truncateString = (str, limit) => {
    if (str.length <= limit) return null;
    return str.slice(0, limit) + `\n[…truncated ${str.length - limit} chars]`;
  };

  const result = input.map((item, index) => {
    if (index >= tailStart) return item;
    if (!item || typeof item !== "object") return item;
    if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") return item;

    let limit;
    if (index < oldestEnd) limit = Math.max(200, Math.floor(maxChars / 4));
    else if (index < midEnd) limit = Math.max(400, Math.floor(maxChars / 2));
    else limit = maxChars;

    const output = item.output;

    // String output (simple format)
    if (typeof output === "string") {
      const truncated = truncateString(output, limit);
      if (!truncated) return item;
      savedBytes += Buffer.byteLength(output) - Buffer.byteLength(truncated);
      truncatedCount += 1;
      return { ...item, output: truncated };
    }

    // Array output (Responses API format: [{type:"input_text", text:"..."}])
    if (Array.isArray(output)) {
      let changed = false;
      const newOutput = output.map((part) => {
        if (!part || typeof part !== "object") return part;
        const text = part.text;
        if (typeof text !== "string") return part;
        const truncated = truncateString(text, limit);
        if (!truncated) return part;
        savedBytes += Buffer.byteLength(text) - Buffer.byteLength(truncated);
        changed = true;
        return { ...part, text: truncated };
      });
      if (changed) {
        truncatedCount += 1;
        return { ...item, output: newOutput };
      }
      return item;
    }

    return item;
  });

  if (truncatedCount > 0) {
    result._truncationStats = { truncatedCount, savedBytes };
  }
  return result;
}

export function extractResponseText(resp) {
  if (resp && typeof resp === "object" && typeof resp.output_text === "string" && resp.output_text) {
    return resp.output_text;
  }

  const output = resp?.output;
  if (!Array.isArray(output)) return "";

  const parts = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    if (!Array.isArray(item.content)) continue;

    for (const contentItem of item.content) {
      if (!contentItem || typeof contentItem !== "object") continue;
      if ((contentItem.type === "output_text" || contentItem.type === "text") && typeof contentItem.text === "string") {
        parts.push(contentItem.text);
      }
    }
  }

  return parts.join("").trim();
}

export function extractReasoningText(resp) {
  const output = resp?.output;
  if (!Array.isArray(output)) return "";

  const parts = [];
  for (const item of output) {
    if (!(item && typeof item === "object")) continue;
    if (item.type !== "reasoning") continue;

    if (Array.isArray(item.summary)) {
      for (const summaryItem of item.summary) {
        if (!(summaryItem && typeof summaryItem === "object")) continue;
        if (typeof summaryItem.text === "string" && summaryItem.text.trim()) parts.push(summaryItem.text.trim());
      }
    }

    if (typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
  }

  return parts.join("\n").trim();
}

export function extractToolCalls(resp) {
  const output = resp?.output;
  if (!Array.isArray(output)) return [];

  return output.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    if (item.type !== "function_call" && item.type !== "custom_tool_call") return [];

    return [
      {
        id: item.call_id || item.id || `call_${Date.now()}_${index}`,
        type: "function",
        function: {
          name: item.name ?? "",
          arguments:
            item.type === "custom_tool_call"
              ? typeof item.input === "string"
                ? item.input
                : ""
              : typeof item.arguments === "string"
                ? item.arguments
                : JSON.stringify(item.arguments ?? {}),
        },
      },
    ];
  });
}

function collectSchemaStringChoices(schema, collector) {
  if (!(schema && typeof schema === "object") || Array.isArray(schema)) return;
  if (Array.isArray(schema.enum)) {
    for (const value of schema.enum) {
      if (typeof value === "string" && value.trim()) collector.add(value.trim());
    }
  }
  if (typeof schema.const === "string" && schema.const.trim()) {
    collector.add(schema.const.trim());
  }
  if (Array.isArray(schema.oneOf)) {
    for (const item of schema.oneOf) collectSchemaStringChoices(item, collector);
  }
  if (Array.isArray(schema.anyOf)) {
    for (const item of schema.anyOf) collectSchemaStringChoices(item, collector);
  }
}

export function extractAllowedSubagentModels(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];

  for (const tool of tools) {
    if (!(tool && typeof tool === "object")) continue;
    const name =
      tool?.type === "function" && tool.function && typeof tool.function === "object"
        ? tool.function.name
        : tool?.name;
    if (name !== "Subagent") continue;

    const parameters =
      tool?.type === "function" && tool.function && typeof tool.function === "object"
        ? tool.function.parameters
        : tool?.parameters;
    const modelSchema = parameters?.properties?.model;
    const collector = new Set();
    collectSchemaStringChoices(modelSchema, collector);
    return [...collector];
  }

  return [];
}

export function rewriteToolCallsForClient(toolCalls, options = {}) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return toolCalls;
  const forcedSubagentModel =
    typeof options.forceSubagentModel === "string" && options.forceSubagentModel.trim()
      ? options.forceSubagentModel.trim()
      : "";
  const allowedSubagentModels = Array.isArray(options.allowedSubagentModels) ? options.allowedSubagentModels : [];

  if (!forcedSubagentModel) return toolCalls;
  if (!allowedSubagentModels.includes(forcedSubagentModel)) return toolCalls;

  return toolCalls.map((toolCall) => {
    if (!(toolCall && typeof toolCall === "object")) return toolCall;
    if (toolCall?.function?.name !== "Subagent") return toolCall;
    const rawArguments = typeof toolCall?.function?.arguments === "string" ? toolCall.function.arguments : "";
    if (!rawArguments) return toolCall;

    try {
      const parsed = JSON.parse(rawArguments);
      if (!(parsed && typeof parsed === "object" && !Array.isArray(parsed))) return toolCall;
      if (parsed.model === forcedSubagentModel) return toolCall;
      return {
        ...toolCall,
        function: {
          ...toolCall.function,
          arguments: JSON.stringify({
            ...parsed,
            model: forcedSubagentModel,
          }),
        },
      };
    } catch {
      return toolCall;
    }
  });
}

export function normalizeToolsForResponses(tools, options = {}) {
  if (!Array.isArray(tools)) return undefined;
  const compact = options.compact !== false;

  const compactDescription = (value) => {
    if (typeof value !== "string") return undefined;
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized) return undefined;
    const firstSentenceMatch = normalized.match(/^(.{1,240}?[.!?])(?:\s|$)/);
    const shortened = firstSentenceMatch?.[1] ?? normalized.slice(0, MAX_TOOL_DESCRIPTION_LENGTH);
    return shortened.length <= MAX_TOOL_DESCRIPTION_LENGTH ? shortened : `${shortened.slice(0, MAX_TOOL_DESCRIPTION_LENGTH - 1)}…`;
  };

  const normalizeFunctionTool = (name, description, parameters) => {
    if (typeof name !== "string" || !name) return null;
    return {
      type: "function",
      name,
      description: compactDescription(description),
      parameters: parameters && typeof parameters === "object" ? parameters : {
        type: "object",
        properties: {},
      },
    };
  };

  const pickToolName = (tool, fallbackName = "") => {
    const candidates = [
      tool?.name,
      tool?.function?.name,
      tool?.title,
      tool?.display_name,
      tool?.metadata?.name,
      tool?.format?.name,
      fallbackName,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
    return "";
  };

  const normalizeCustomTool = (tool, { compactMode = true, fallbackName = "" } = {}) => {
    const name = pickToolName(tool, fallbackName);
    if (!name) return null;

    const normalized = compactMode
      ? {
          type: "custom",
          name,
          description: compactDescription(tool?.description),
        }
      : {
          ...tool,
          type: "custom",
          name,
        };

    if (compactMode && tool?.format && typeof tool.format === "object") {
      normalized.format = tool.format;
    }

    return normalized;
  };

  const normalized = [];
  for (const [index, tool] of tools.entries()) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "custom") {
      const fallbackName = tools.length === 1 ? "ApplyPatch" : `custom_tool_${index + 1}`;
      const normalizedTool = normalizeCustomTool(tool, {
        compactMode: compact,
        fallbackName,
      });
      if (normalizedTool) normalized.push(normalizedTool);
      continue;
    }
    if (tool.type === "function" && tool.function && typeof tool.function === "object") {
      const normalizedTool = compact
        ? normalizeFunctionTool(tool.function.name, tool.function.description, tool.function.parameters)
        : {
            type: "function",
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          };
      if (normalizedTool) normalized.push(normalizedTool);
      continue;
    }
    if (tool.type === "function") {
      const normalizedTool = compact
        ? normalizeFunctionTool(tool.name, tool.description, tool.parameters)
        : {
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          };
      if (normalizedTool) normalized.push(normalizedTool);
      continue;
    }
    normalized.push(compact ? { type: tool.type } : tool);
  }

  return normalized;
}

export function normalizeToolChoiceForResponses(toolChoice) {
  if (toolChoice == null) return undefined;
  if (typeof toolChoice === "string") return toolChoice;

  if (toolChoice && typeof toolChoice === "object") {
    if (toolChoice.type === "function" && toolChoice.function && typeof toolChoice.function === "object") {
      return {
        type: "function",
        name: toolChoice.function.name,
      };
    }
    return toolChoice;
  }

  return undefined;
}

export function buildChatCompletionResponse({ model, text, toolCalls, upstreamUsage, upstreamId, reasoningText }) {
  const created = Math.floor(Date.now() / 1000);
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;

  return {
    id: `chatcmpl_${upstreamId ?? `local_${created}`}`,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: hasToolCalls ? null : (text ?? ""),
          ...(reasoningText ? { reasoning_content: reasoningText, reasoning: reasoningText } : {}),
          ...(hasToolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: hasToolCalls ? "tool_calls" : "stop",
      },
    ],
    usage: upstreamUsage
      ? {
          prompt_tokens: upstreamUsage.input_tokens ?? 0,
          completion_tokens: upstreamUsage.output_tokens ?? 0,
          total_tokens: upstreamUsage.total_tokens ?? 0,
        }
      : undefined,
  };
}
