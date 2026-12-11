import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import goalExtension from "../extensions/goal/index.ts";
import { readJudgeRole, judgeModelCandidates } from "../extensions/goal/judge-role.ts";
import { parseJudgeOutput, type GoalState } from "../extensions/goal/pure.ts";

test("the standalone judge reads the existing /config preference and keeps its fallback order", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-goal-roles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "model-roles.json");
  assert.equal(readJudgeRole(dir), undefined);
  const fallback = judgeModelCandidates(undefined);
  assert.deepEqual(fallback.slice(0, 4), [
    ["anthropic", "claude-opus-4-5"], ["anthropic", "claude-sonnet-4-5"],
    ["openai", "gpt-4o"], ["openai-codex", "gpt-5.5"],
  ]);

  for (const text of ["{", "null", '{"roles":{"judge":false}}', '{"roles":{"judge":"auto"}}']) {
    await writeFile(path, text);
    assert.equal(readJudgeRole(dir), undefined);
  }

  const stored = '{"roles":{"recap":"provider/recap","judge":"openrouter/org/model:free:high"}}\n';
  await writeFile(path, stored);
  const configured = readJudgeRole(dir);
  assert.deepEqual(configured, { model: ["openrouter", "org/model:free"], thinking: "high" });
  assert.deepEqual(judgeModelCandidates(configured), [["openrouter", "org/model:free"], ...fallback]);
  assert.equal(await readFile(path, "utf8"), stored);

  await writeFile(path, '{"roles":{"judge":"openai/gpt-4o:off"}}');
  const off = readJudgeRole(dir);
  assert.deepEqual(off, { model: ["openai", "gpt-4o"], thinking: "off" });
  assert.deepEqual(judgeModelCandidates(off), [
    ["openai", "gpt-4o"], ...fallback.filter(([provider, id]) => provider !== "openai" || id !== "gpt-4o"),
  ]);
});

test("a restored active goal ignores ordinary turns until explicit resume", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-resume-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const ts = "2026-10-11T12:00:00Z";
  const state: GoalState = {
    id: "existing-goal", condition: "Verify the baseline", status: "active",
    createdAt: ts, updatedAt: ts, turnsUsed: 5, lifetimeTurnsUsed: 17, maxTurns: 23,
    source: "interactive", judgeCallCount: 2, taskPlan: "1. Verify the package",
  };
  const path = join(cwd, "bundled-session.jsonl");
  const entries = [
    { type: "session", version: 3, id: "bundled-session", timestamp: ts, cwd },
    { type: "custom", id: "prior", parentId: null, timestamp: ts,
      customType: "goal-state", data: { ...state, condition: "Earlier goal" } },
    { type: "custom", id: "latest", parentId: "prior", timestamp: ts, customType: "goal-state", data: state },
  ];
  const content = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  await writeFile(path, content);

  const sessionManager = SessionManager.open(path);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => Promise<void>>();
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const writes: { kind: string; data: GoalState | undefined }[] = [];
  const notices: string[] = [];
  const prompts: string[] = [];
  goalExtension({
    on(name: string, handler: (event: unknown, ctx: ExtensionCommandContext) => Promise<void>) {
      handlers.set(name, handler);
    },
    registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      assert.ok(!commands.has(name));
      commands.set(name, command.handler);
    },
    appendEntry(kind: string, data?: GoalState) {
      writes.push({ kind, data });
      sessionManager.appendCustomEntry(kind, data);
    },
    sendUserMessage(message: string) { prompts.push(message); },
  } as unknown as ExtensionAPI);
  const ctx = {
    sessionManager, modelRegistry: {}, hasUI: true,
    ui: { setStatus() {}, notify(message: string) { notices.push(message); } },
  } as unknown as ExtensionCommandContext;
  const start = handlers.get("session_start");
  const command = commands.get("goal");
  assert.deepEqual([...commands.keys()], ["goal"]);
  assert.ok(start && command);

  await start({}, ctx);
  const end = handlers.get("agent_end");
  assert.ok(end);
  await end({ messages: [
    { role: "user", content: "What time is it?" },
    { role: "assistant", content: [{ type: "text", text: "Noon." }] },
  ] }, ctx);
  assert.equal(prompts.length, 0);
  assert.equal(writes.length, 0);
  await command("status", ctx);
  assert.match(notices.at(-1) ?? "", /Goal is paused/);
  assert.match(notices.at(-1) ?? "", /Verify the baseline/);
  assert.match(notices.at(-1) ?? "", /Lifetime turns: 17/);
  assert.equal(await readFile(path, "utf8"), content);

  await command("resume", ctx);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Standing goal: Verify the baseline/);
  assert.match(prompts[0], /Verify the package/);
  assert.deepEqual(writes.map(({ kind }) => kind), ["goal-state"]);
  assert.equal(writes[0].data?.id, state.id);
  assert.equal(writes[0].data?.turnsUsed, 0);
  assert.equal(writes[0].data?.lifetimeTurnsUsed, 17);

  await command("pause", ctx);
  assert.equal(writes[1].data?.status, "paused");
  assert.equal(writes[0].data?.status, "active", "later updates must not mutate the prior persisted goal");
  await command("clear", ctx);
  const reopened = SessionManager.open(path);
  Object.assign(ctx, { sessionManager: reopened });
  await start({}, ctx);
  await command("status", ctx);
  assert.match(notices.at(-1) ?? "", /No active goal/);
});

test("the documented disable flag prevents Goal from registering", (t) => {
  const saved = process.env.PI_GOAL_DISABLED;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_GOAL_DISABLED;
    else process.env.PI_GOAL_DISABLED = saved;
  });
  process.env.PI_GOAL_DISABLED = "1";
  goalExtension({
    on() { assert.fail("disabled Goal registered a lifecycle hook"); },
    registerCommand() { assert.fail("disabled Goal registered /goal"); },
  } as unknown as ExtensionAPI);
});

test("a blocking issue overrides the judge's done flag", () => {
  for (const severity of ["critical", "major"]) {
    const verdict = parseJudgeOutput(JSON.stringify({
      done: true, blocked: false, reason: "Review complete",
      issues: [{ description: "A required check still fails", severity }],
    }));
    assert.equal(verdict?.done, false);
    assert.equal(verdict?.issues[0].severity, severity);
  }
});

test("automatic judging tries the next candidate when auth is missing", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-goal-auth-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const saved = { agentDir: process.env.PI_CODING_AGENT_DIR, judge: process.env.PI_GOAL_JUDGE_MODEL };
  t.after(() => {
    if (saved.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.agentDir;
    if (saved.judge === undefined) delete process.env.PI_GOAL_JUDGE_MODEL;
    else process.env.PI_GOAL_JUDGE_MODEL = saved.judge;
  });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_GOAL_JUDGE_MODEL;

  let goalCommand: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const attempts: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => Promise<void>>();
  const state: GoalState = {
    id: "auth-fixture", condition: "Complete the check", status: "paused",
    createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", turnsUsed: 0,
    lifetimeTurnsUsed: 0, maxTurns: 20, source: "interactive",
  };
  const ctx = {
    modelRegistry: {
      find(provider: string, id: string) {
        if (id === "claude-opus-4-5" || id === "gpt-4o") return { provider, id };
      },
      async getApiKeyAndHeaders(model: { provider: string }) {
        attempts.push(model.provider);
        return { ok: false, error: "offline test fixture" };
      },
    },
    sessionManager: {
      getEntries() { return [{ type: "custom", customType: "goal-state", data: state }]; },
      getBranch() { return []; },
    },
    hasUI: false,
  } as unknown as ExtensionCommandContext;
  goalExtension({
    on(name: string, handler: (event: unknown, ctx: ExtensionCommandContext) => Promise<void>) {
      handlers.set(name, handler);
    },
    registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      if (name === "goal") goalCommand = command.handler;
    },
    appendEntry() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI);
  await handlers.get("session_start")?.({}, ctx);
  assert.ok(goalCommand);
  await goalCommand("resume", ctx);
  await handlers.get("agent_end")?.({
    messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] }],
  }, ctx);
  assert.deepEqual(attempts, ["anthropic", "openai"]);
});

test("failed turns stall at the configured positive limit or the default", async (t) => {
  const saved = process.env.PI_GOAL_STALL_LIMIT;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_GOAL_STALL_LIMIT;
    else process.env.PI_GOAL_STALL_LIMIT = saved;
  });

  for (const [value, limit] of [[undefined, 3], ["0", 3], ["2abc", 3], ["2", 2]] as const) {
    if (value === undefined) delete process.env.PI_GOAL_STALL_LIMIT;
    else process.env.PI_GOAL_STALL_LIMIT = value;
    // Each extension instance caches its environment on first use.
    const { default: extension } = await import(`../extensions/goal/index.ts?limit=${value}`);
    const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => Promise<void>>();
    const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
    const writes: GoalState[] = [];
    extension({
      on(name: string, handler: (event: unknown, ctx: ExtensionCommandContext) => Promise<void>) {
        handlers.set(name, handler);
      },
      registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        commands.set(name, command.handler);
      },
      appendEntry(_kind: string, data: GoalState) { writes.push(data); },
      sendUserMessage() {},
    } as unknown as ExtensionAPI);
    const ctx = {
      hasUI: false,
      sessionManager: {
        getEntries: () => [{ type: "custom", customType: "goal-state", data: {
          id: "stall", status: "paused", condition: "Run tests", maxTurns: 20,
          turnsUsed: 0, lifetimeTurnsUsed: 0,
        } }],
      },
    } as unknown as ExtensionCommandContext;
    await handlers.get("session_start")!({}, ctx);
    await commands.get("goal")!("resume", ctx);
    for (let count = 1; count <= limit; count++) {
      await handlers.get("agent_end")!({ messages: [] }, ctx);
      assert.equal(writes.at(-1)?.consecutiveFailures, count);
      assert.equal(writes.at(-1)?.status, count === limit ? "stalled" : "active", String(value));
    }
  }
});
