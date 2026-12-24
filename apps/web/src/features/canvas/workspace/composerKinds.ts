import type { CanvasNodeKind } from "../../providers/model.ts";

export const COMPOSER_NODE_KINDS: ReadonlySet<CanvasNodeKind> =
  new Set<CanvasNodeKind>(["text", "image", "video", "audio", "motion"]);

export function supportsGenerationComposer(
  kind: CanvasNodeKind,
  extraKinds?: ReadonlySet<CanvasNodeKind>,
): boolean {
  return COMPOSER_NODE_KINDS.has(kind) || Boolean(extraKinds?.has(kind));
}
