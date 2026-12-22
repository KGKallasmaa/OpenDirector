import { RULE_FACTS, bailianUrlParts } from "../../contracts/ruleFacts.generated.ts";

export const BAILIAN_REGIONS = RULE_FACTS.bailianRegions;

export type BailianRegion = (typeof BAILIAN_REGIONS)[number];

export const BAILIAN_DEFAULT_URL = `https://${RULE_FACTS.bailianCanonicalHosts[0]}/compatible-mode/v1`;

export const BAILIAN_CANONICAL_PATTERN = new RegExp(
  RULE_FACTS.bailianCanonicalPattern,
  "i",
);

export const BAILIAN_WORKSPACE_PATTERN = new RegExp(
  RULE_FACTS.bailianWorkspacePattern,
  "i",
);

export function bailianWorkspace(input: string): {
  id: string;
  region: BailianRegion;
  url: string;
} | null {
  const parts = bailianUrlParts(input);
  if (!parts || parts.kind !== "workspace") return null;
  return {
    id: parts.id!,
    region: parts.region as BailianRegion,
    url: `https://${parts.host}/api/v1`,
  };
}

export function bailianCanonicalBase(input: string): string | null {
  const parts = bailianUrlParts(input);
  if (!parts || parts.kind !== "canonical") return null;
  return `https://${parts.host}/compatible-mode/v1`;
}

export function bailianCanonicalRegion(input: string): BailianRegion | null {
  const parts = bailianUrlParts(input);
  if (!parts || parts.kind !== "canonical") return null;
  return parts.region as BailianRegion;
}

export function bailianUrlRegion(input: string): BailianRegion | null {
  const parts = bailianUrlParts(input);
  return parts ? (parts.region as BailianRegion) : null;
}

export function isBailianUrl(input: string): boolean {
  return bailianUrlParts(input) !== null;
}

export function connectionUrlsMatch(savedUrl: string, inputUrl: string): boolean {
  const saved = savedUrl.trim();
  const input = inputUrl.trim();
  if (saved === input) return true;
  const savedParts = bailianUrlParts(saved);
  const inputParts = bailianUrlParts(input);
  return Boolean(savedParts && inputParts && savedParts.host === inputParts.host);
}

export function bailianCompatibleUrl(input: string): string | null {
  const parts = bailianUrlParts(input);
  if (!parts) return null;
  return `https://${parts.host}/compatible-mode/v1`;
}

export function bailianBaseUrl(input: string): {
  workspace: { id: string; region: BailianRegion; url: string } | null;
  url: string;
} | null {
  const parts = bailianUrlParts(input);
  if (!parts) return null;
  if (parts.kind === "workspace") {
    const workspace = {
      id: parts.id!,
      region: parts.region as BailianRegion,
      url: `https://${parts.host}/api/v1`,
    };
    return { workspace, url: workspace.url };
  }
  return { workspace: null, url: `https://${parts.host}/api/v1` };
}

export function isBailianProtocol(protocol?: string | null): boolean {
  return protocol === "happywan_video"
    || protocol === "bailian_image"
    || protocol === "bailian_audio";
}
