import type { ChatMessage } from "../../backend/chat";
import type { Translate } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/types.ts";
import { defaultTranslate } from "./assistantTranslate.ts";

const BY_CODE: Record<string, MessageKey> = {
  dsh_workspace_denied: "assistant.failure.dsh.workspace",
  dsh_launch_denied: "assistant.failure.dsh.launch",
  dsh_sandbox_denied: "assistant.failure.dsh.sandbox",
  agent_cli_login: "assistant.failure.login",
  agent_cli_cleanup_failed: "assistant.failure.cleanup",
  agent_cli_exit: "assistant.failure.exit",
  agent_cli_output_invalid: "assistant.failure.output",
  chat_reasoning_effort_rejected: "assistant.failure.reasoningEffort",
  context_budget_exceeded: "assistant.failure.budget",
  pi_compaction_failed: "assistant.failure.compaction",
};

export function assistantFailureText(
  message: Pick<ChatMessage, "error" | "errorCode" | "errorWorkspace">,
  t: Translate = defaultTranslate,
): string {
  const key = message.errorCode ? BY_CODE[message.errorCode] : undefined;
  if (key) return [t(key), message.errorWorkspace].filter(Boolean).join(" ");
  return message.error ?? "";
}
