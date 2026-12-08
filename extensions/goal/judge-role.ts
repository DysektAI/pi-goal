import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// These suffixes are persisted by the pi-extensions /config command.
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type JudgeModelPair = [provider: string, modelId: string];
export interface JudgeRole {
  model: JudgeModelPair;
  thinking?: ThinkingLevel;
}

// Preserve the bundled judge fallback order, including its preferred role models.
const FALLBACKS: JudgeModelPair[] = [
  ["anthropic", "claude-opus-4-5"],
  ["anthropic", "claude-sonnet-4-5"],
  ["openai", "gpt-4o"],
  ["openai-codex", "gpt-5.5"],
  ["openai-codex", "gpt-5.4"],
  ["openai-codex", "gpt-5.2"],
  ["anthropic", "claude-haiku-4-5"],
  ["openai", "gpt-5.2"],
  ["openai", "gpt-4o-mini"],
  ["freemodel", "gpt-5.5"],
  ["freemodel", "gpt-5.4"],
  ["fireworks", "accounts/fireworks/models/glm-5p1"],
  ["xiaomi-token-plan-sgp", "mimo-v2.5-pro"],
];

export function readJudgeRole(agentDir = getAgentDir()): JudgeRole | undefined {
  let value: unknown;
  try {
    const settings = JSON.parse(readFileSync(join(agentDir, "model-roles.json"), "utf8")) as {
      roles?: { judge?: unknown };
    } | null;
    value = settings?.roles?.judge;
  } catch {
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  const key = value.trim();
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return undefined;

  const provider = key.slice(0, slash);
  const modelId = key.slice(slash + 1);
  const colon = modelId.lastIndexOf(":");
  const thinking = colon > 0
    ? THINKING_LEVELS.find((level) => level === modelId.slice(colon + 1))
    : undefined;
  return thinking ? { model: [provider, modelId.slice(0, colon)], thinking } : { model: [provider, modelId] };
}

export function judgeModelCandidates(role: JudgeRole | undefined): JudgeModelPair[] {
  if (!role) return [...FALLBACKS];
  const [provider, modelId] = role.model;
  return [role.model, ...FALLBACKS.filter(([name, id]) => name !== provider || id !== modelId)];
}
