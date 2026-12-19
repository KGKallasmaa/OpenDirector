import type { ChatEvent } from "../../backend/chat";

export function nextCompactingNow(current: boolean, event: ChatEvent): boolean {
  if (event.type === "compaction") return event.active;
  if (
    event.type === "start" ||
    event.type === "delta" ||
    event.type === "replace" ||
    event.type === "thinking" ||
    event.type === "tool" ||
    event.type === "end"
  ) return false;
  return current;
}
