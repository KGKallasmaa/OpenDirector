const SUMMARY_MAX_TOKENS = 4096;
const SUMMARY_CHARS_PER_TOKEN = 0.75;
const PREVIOUS_SUMMARY_MAX_CHARS = 16000;
const CONVERSATION_MAX_CHARS = 60000;
const MIN_INPUT_TOKENS = 1024;
const PROMPT_OVERHEAD_TOKENS = 256;
const CUSTOM_INSTRUCTIONS_MAX_CHARS = 2000;
const TOOL_RESULT_MAX_CHARS = 2000;
const MESSAGE_TEXT_MAX_CHARS = 8000;
const SUMMARY_SYSTEM_PROMPT =
  "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\n" +
  "Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function clip(text, maxChars) {
  const value = String(text ?? "");
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (value.length <= limit) return value;
  if (limit === 0) return "";
  const suffix = `\n[... ${value.length - limit} more characters truncated]`;
  if (limit <= suffix.length) return value.slice(0, limit);
  return `${value.slice(0, limit - suffix.length)}${suffix}`;
}

export function summaryBudget(modelMaxTokens, modelContextWindow) {
  const modelLimit = positiveNumber(modelMaxTokens);
  const contextWindow = positiveNumber(modelContextWindow);
  let maxTokens = Math.min(
    SUMMARY_MAX_TOKENS,
    modelLimit ? Math.max(1, Math.floor(modelLimit)) : SUMMARY_MAX_TOKENS,
  );
  if (contextWindow) {
    maxTokens = Math.max(
      1,
      Math.min(maxTokens, Math.floor(contextWindow - MIN_INPUT_TOKENS)),
    );
  }
  return {
    maxTokens,
    maxChars: Math.max(1, Math.floor(maxTokens * SUMMARY_CHARS_PER_TOKEN)),
    targetTokens: Math.max(1, Math.floor(maxTokens / 2)),
    contextWindow,
  };
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function serializeMessages(messages) {
  const parts = [];
  for (const message of messages ?? []) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "user") {
      const text = contentText(message.content).trim();
      if (text) parts.push(`[User]: ${clip(text, MESSAGE_TEXT_MAX_CHARS)}`);
    } else if (message.role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const text = contentText(message.content).trim();
      if (text) parts.push(`[Assistant]: ${clip(text, MESSAGE_TEXT_MAX_CHARS)}`);
      const toolCalls = blocks
        .filter((block) => block && block.type === "toolCall")
        .map((block) => {
          const args = Object.entries(block.arguments ?? {})
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(", ");
          return `${block.name}(${args})`;
        });
      if (toolCalls.length) parts.push(`[Assistant tool calls]: ${clip(toolCalls.join("; "), MESSAGE_TEXT_MAX_CHARS)}`);
    } else if (message.role === "toolResult") {
      const text = contentText(message.content).trim();
      if (text) parts.push(`[Tool result]: ${clip(text, TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts.join("\n\n");
}

function fileLists(fileOps) {
  const read = new Set(fileOps?.read ?? []);
  const modified = new Set([...(fileOps?.edited ?? []), ...(fileOps?.written ?? [])]);
  return {
    readFiles: [...read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function formatFileOperations(readFiles, modifiedFiles) {
  const sections = [];
  if (readFiles.length) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

export function buildSummaryPrompt(
  preparation,
  customInstructions,
  budget = summaryBudget(SUMMARY_MAX_TOKENS),
) {
  const baseInstructions =
    "You are a context summarization assistant for a long running agent task. " +
    "Rewrite and compress the optional previous summary plus the new conversation into one fresh, compact checkpoint. " +
    "Do NOT preserve every detail from the previous summary: drop superseded details, resolved blockers, old logs, " +
    "repeated tool output, and any information no longer needed to continue the task. " +
    "Keep only the goal, constraints, current state, key decisions, blockers, next steps, and exact file paths, " +
    "function names, and error messages still needed. " +
    `Keep the entire summary under roughly ${budget.targetTokens} tokens and at most ${budget.maxChars} characters. ` +
    "Use this exact structure:\n\n" +
    "## Goal\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n" +
    "## Key Decisions\n## Next Steps\n## Critical Context\n\n" +
    "Do NOT continue the conversation and do NOT call tools. Output only the summary.";
  const customLimit = budget.contextWindow
    ? Math.min(
        CUSTOM_INSTRUCTIONS_MAX_CHARS,
        Math.max(
          0,
          Math.floor(
            Math.max(0, budget.contextWindow - budget.maxTokens) *
              0.15 *
              SUMMARY_CHARS_PER_TOKEN,
          ),
        ),
      )
    : CUSTOM_INSTRUCTIONS_MAX_CHARS;
  const custom = clip(String(customInstructions ?? "").trim(), customLimit);
  const customSection = custom ? `\n\nAdditional focus: ${custom}` : "";
  const instructions = `${baseInstructions}${customSection}`;
  const overheadTokens =
    Math.ceil((SUMMARY_SYSTEM_PROMPT.length + baseInstructions.length) / 3) +
    Math.ceil(customSection.length / SUMMARY_CHARS_PER_TOKEN) +
    PROMPT_OVERHEAD_TOKENS;
  const inputCharLimit = budget.contextWindow
    ? Math.floor(
        Math.max(
          0,
          budget.contextWindow - budget.maxTokens - overheadTokens,
        ) * SUMMARY_CHARS_PER_TOKEN,
      )
    : PREVIOUS_SUMMARY_MAX_CHARS + CONVERSATION_MAX_CHARS;
  const previousRaw = String(preparation.previousSummary ?? "").trim();
  const previous = previousRaw
    ? clip(
        previousRaw,
        Math.min(PREVIOUS_SUMMARY_MAX_CHARS, Math.floor(inputCharLimit * 0.25)),
      )
    : "";
  const conversationLimit = Math.min(
    CONVERSATION_MAX_CHARS,
    Math.max(0, inputCharLimit - previous.length - (previous ? 37 : 0)),
  );
  const messages = [...(preparation.messagesToSummarize ?? []), ...(preparation.turnPrefixMessages ?? [])];
  const conversation = clip(serializeMessages(messages), conversationLimit);
  const parts = [];
  if (previous) {
    parts.push(`<previous-summary>\n${previous}\n</previous-summary>`);
  }
  parts.push(`<conversation>\n${conversation}\n</conversation>`);
  parts.push(instructions);
  return parts.join("\n\n");
}

export default function piCompactionExtension(pi) {
  pi.on("session_before_compact", async (event, ctx) => {
    const preparation = event?.preparation;
    const model = ctx?.model;
    const registry = ctx?.modelRegistry;
    const streamSimple = registry?.streamSimple;
    if (!preparation || !model || typeof streamSimple !== "function") return undefined;
    const budget = summaryBudget(model.maxTokens, model.contextWindow);
    const prompt = buildSummaryPrompt(preparation, event.customInstructions, budget);
    let response;
    try {
      const stream = streamSimple.call(
        registry,
        model,
        {
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: prompt }],
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxTokens: budget.maxTokens,
          signal: event.signal,
          cacheRetention: "none",
          sessionId: event.sessionId,
        },
      );
      response = await stream?.result?.();
    } catch {
      return undefined;
    }
    if (!response || ["error", "length", "aborted"].includes(response.stopReason)) return undefined;
    if (response.errorMessage) return undefined;
    const summaryText = contentText(response.content).trim();
    if (!summaryText) return undefined;
    const { readFiles, modifiedFiles } = fileLists(preparation.fileOps);
    const summary = clip(summaryText + formatFileOperations(readFiles, modifiedFiles), budget.maxChars);
    return {
      compaction: {
        summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
        details: { readFiles, modifiedFiles },
      },
    };
  });
}
