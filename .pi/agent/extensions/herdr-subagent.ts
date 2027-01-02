/**
 * Herdr subagent integration.
 *
 * Spawns an interactive coding-agent harness in a persistent herdr-core
 * terminal as a child of the current Pi terminal. Only the pi harness is
 * enabled by default; enable claude or agy with `/herdr-harnesses enable`. The
 * child receives its task as the initial prompt and writes its final response
 * to a unique result file; the tool returns immediately with the terminal
 * address and result file path so the orchestrating model can wait for and
 * read the result itself (using the companion herdr_subagent_wait tool, which
 * waits on the agent's reported hc status).
 * herdr_subagent_send delivers follow-up tasks to the same live terminal with
 * a fresh result file path.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { Type } from "typebox";

const HC_TIMEOUT_MS = 30_000;
const SPAWN_TIMEOUT_MS = 90_000;
const READ_LINES = 100;
const WAIT_RETRY_MS = 250;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const HC_WAIT_EXEC_GRACE_MS = 10_000;

const HARNESSES = ["claude", "agy", "pi"] as const;
type Harness = (typeof HARNESSES)[number];
const DEFAULT_ENABLED_HARNESSES: readonly Harness[] = ["pi"];

function normalizeEnabledHarnesses(values: readonly string[]): Harness[] {
  const enabled = new Set<Harness>(["pi"]);
  for (const value of values) {
    if ((HARNESSES as readonly string[]).includes(value)) {
      enabled.add(value as Harness);
    }
  }
  // Pi is always enabled and listed first.
  return [
    "pi",
    ...HARNESSES.filter((harness) => harness !== "pi" && enabled.has(harness)),
  ];
}

interface ExecResultLike {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

interface HerdrFirstMessage {
  sent?: boolean;
  reason?: string | null;
}

interface HerdrRunResult {
  address?: string;
  name?: string;
  agent?: string;
  cwd?: string;
  state?: string;
  turn?: number;
  first_message?: HerdrFirstMessage;
  [key: string]: unknown;
}

interface HerdrReadResult {
  text?: string;
  complete?: boolean;
  how?: string;
  why?: string | null;
}

interface HerdrTerminalInfo {
  address?: string;
  state?: string;
  status?: { app?: string; state?: string } | null;
  turn?: number;
  exit_code?: number | null;
  signal?: number | null;
  reason?: string | null;
}

interface HerdrWaitResult {
  terminal?: string;
  ended?: boolean;
  reason?: string | null;
  status?: string | null;
  turn?: number;
  exit_code?: number | null;
  signal?: number | null;
  children?: HerdrWaitResult[];
  [key: string]: unknown;
}

type TerminalWaitKind =
  "completed" | "stopped" | "exited" | "timeout" | "error";

interface TerminalWaitOutcome {
  address: string;
  kind: TerminalWaitKind;
  status?: string | null;
  turn?: number;
  reason?: string | null;
  exitCode?: number | null;
  signal?: number | null;
  error?: string;
}

function createHerdrSubagentParams(enabled: readonly Harness[]) {
  return Type.Object({
    harness: StringEnum([...enabled], {
      description:
        "Interactive coding-agent harness to launch in the herdr terminal.",
    }),
    name: Type.String({
      description:
        "Short name that easily identifies this subagent's role or task, used as the herdr terminal name (e.g. \"review-auth\" or \"fix-tests\"; lowercase letters, digits, - _ .; 1-32 chars). It is sanitized, and a short suffix is added only if the name is already taken.",
    }),
    task: Type.String({
      description:
        "Task or prompt for the subagent. It is passed as the initial prompt; a final-response file instruction is appended automatically.",
    }),
    model: Type.Optional(
      Type.String({
        description:
          "Model to use (passed as --model; pi accepts provider/model or model:id forms). Defaults to the current session's model for pi subagents.",
      }),
    ),
    reasoning_effort: Type.Optional(
      Type.String({
        description: "Reasoning effort (claude/agy: --effort, pi: --thinking).",
      }),
    ),
  });
}

interface HerdrSubagentInput {
  harness: Harness;
  name: string;
  task: string;
  model?: string;
  reasoning_effort?: string;
}

function formatHarnessChoices(enabled: readonly Harness[]): string {
  if (enabled.length <= 1) return enabled[0] ?? "pi";
  if (enabled.length === 2) return `${enabled[0]} or ${enabled[1]}`;
  return `${enabled.slice(0, -1).join(", ")}, or ${enabled[enabled.length - 1]}`;
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

interface SubagentUsageBucket {
  provider: string;
  model: string;
  usage: UsageTotals;
}

interface UsageWatch {
  sessionDir: string;
  address: string;
  harness: Harness;
  recorded: Map<string, UsageTotals>;
  signature: string;
  unchangedSince: number;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function createUsageTotals(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function usageBucketKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

function copyUsageTotals(usage: UsageTotals): UsageTotals {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: { ...usage.cost },
  };
}

function usageDelta(
  full: UsageTotals,
  previous: UsageTotals | undefined,
): UsageTotals {
  if (!previous) return copyUsageTotals(full);
  const diff = (next: number, prev: number) => Math.max(0, next - prev);
  return {
    input: diff(full.input, previous.input),
    output: diff(full.output, previous.output),
    cacheRead: diff(full.cacheRead, previous.cacheRead),
    cacheWrite: diff(full.cacheWrite, previous.cacheWrite),
    totalTokens: diff(full.totalTokens, previous.totalTokens),
    cost: {
      input: diff(full.cost.input, previous.cost.input),
      output: diff(full.cost.output, previous.cost.output),
      cacheRead: diff(full.cost.cacheRead, previous.cost.cacheRead),
      cacheWrite: diff(full.cost.cacheWrite, previous.cost.cacheWrite),
      total: diff(full.cost.total, previous.cost.total),
    },
  };
}

function hasUsage(usage: UsageTotals): boolean {
  return (
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 ||
    usage.totalTokens > 0 ||
    usage.cost.total > 0
  );
}

function sessionSignature(dir: string): string {
  return findSessionFiles(dir)
    .map((file) => {
      try {
        const stats = statSync(file);
        return `${file}:${stats.size}:${stats.mtimeMs}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join("|");
}

function addUsage(target: UsageTotals, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const usage = raw as Record<string, unknown>;
  const input = finiteNumber(usage.input);
  const output = finiteNumber(usage.output);
  const cacheRead = finiteNumber(usage.cacheRead);
  const cacheWrite = finiteNumber(usage.cacheWrite);
  const reportedTotalTokens = finiteNumber(usage.totalTokens);
  target.input += input;
  target.output += output;
  target.cacheRead += cacheRead;
  target.cacheWrite += cacheWrite;
  target.totalTokens +=
    reportedTotalTokens > 0
      ? reportedTotalTokens
      : input + output + cacheRead + cacheWrite;

  const rawCost = usage.cost;
  if (!rawCost || typeof rawCost !== "object") return;
  const cost = rawCost as Record<string, unknown>;
  const costInput = finiteNumber(cost.input);
  const costOutput = finiteNumber(cost.output);
  const costCacheRead = finiteNumber(cost.cacheRead);
  const costCacheWrite = finiteNumber(cost.cacheWrite);
  const reportedTotal = finiteNumber(cost.total);
  const total =
    reportedTotal || costInput + costOutput + costCacheRead + costCacheWrite;

  target.cost.input += costInput;
  target.cost.output += costOutput;
  target.cost.cacheRead += costCacheRead;
  target.cost.cacheWrite += costCacheWrite;
  target.cost.total += total;
}

function findSessionFiles(dir: string): string[] {
  const files: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(path);
      }
    }
  };
  walk(dir, 0);
  return files;
}

/**
 * Aggregate all model usage recorded in a child Pi session directory.
 *
 * The child's session includes its own assistant messages, nested tool usage,
 * usage entries appended by nested herdr_subagent calls, compaction usage, and
 * tool-result usage, so the result is the whole subagent subtree.
 */
function readSubagentUsage(sessionDir: string): SubagentUsageBucket[] {
  const buckets = new Map<string, SubagentUsageBucket>();
  const add = (provider: string, model: string, usage: unknown) => {
    if (!usage || typeof usage !== "object") return;
    const key = usageBucketKey(provider, model);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { provider, model, usage: createUsageTotals() };
      buckets.set(key, bucket);
    }
    addUsage(bucket.usage, usage);
  };

  for (const file of findSessionFiles(sessionDir)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const entry = parsed as Record<string, unknown>;

      if (
        entry.type === "message" &&
        entry.message &&
        typeof entry.message === "object"
      ) {
        const message = entry.message as Record<string, unknown>;
        if (message.role === "assistant" && message.usage) {
          const provider =
            typeof message.provider === "string"
              ? message.provider
              : "subagent";
          const model =
            typeof message.responseModel === "string"
              ? message.responseModel
              : typeof message.model === "string"
                ? message.model
                : "unknown";
          add(provider, model, message.usage);
        } else if (message.role === "toolResult" && message.usage) {
          add("subagent", "tools-summaries", message.usage);
        }
      } else if (entry.type === "usage" && entry.usage) {
        const provider =
          typeof entry.provider === "string" ? entry.provider : "subagent";
        const model = typeof entry.model === "string" ? entry.model : "unknown";
        add(provider, model, entry.usage);
      } else if (
        (entry.type === "compaction" || entry.type === "branch_summary") &&
        entry.usage
      ) {
        add("subagent", "tools-summaries", entry.usage);
      }
    }
  }

  return [...buckets.values()].filter(
    (bucket) => bucket.usage.totalTokens > 0 || bucket.usage.cost.total > 0,
  );
}

function recordSubagentUsage(
  pi: ExtensionAPI,
  buckets: SubagentUsageBucket[],
  note: string,
): boolean {
  const appendUsage = (
    pi as unknown as {
      appendUsage?: (record: {
        kind: string;
        provider: string;
        model: string;
        usage: UsageTotals;
        note?: string;
      }) => unknown;
    }
  ).appendUsage;
  if (typeof appendUsage !== "function") return false;
  for (const bucket of buckets) {
    appendUsage.call(pi, {
      kind: "subagent",
      provider: bucket.provider,
      model: bucket.model,
      usage: bucket.usage,
      note,
    });
  }
  return true;
}

function parseHcError(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        error?: string | { message?: string; hint?: string };
      };
      if (!parsed || typeof parsed !== "object" || !parsed.error) continue;
      if (typeof parsed.error === "string") return parsed.error;
      const message = parsed.error.message ?? "request failed";
      return parsed.error.hint ? `${message} (${parsed.error.hint})` : message;
    } catch {
      // Not a JSON error line; try an earlier line.
    }
  }
  return undefined;
}

function hcErrorMessage(result: ExecResultLike, command: string): string {
  const detail =
    parseHcError(result.stderr) ??
    parseHcError(result.stdout) ??
    (result.stderr.trim() || result.stdout.trim() || "");
  if (detail) return `hc ${command} failed: ${detail}`;
  if (result.killed) return `hc ${command} was cancelled or timed out.`;
  return `hc ${command} failed (exit ${result.code}). Is the herdr-core hc binary on PATH?`;
}

/**
 * Resolve the herdr `hc` binary. Children spawned through herdr inherit the
 * server's minimal PATH, so `hc` may not be discoverable there even when it is
 * on the interactive shell's PATH.
 */
function resolveHcCommand(): string {
  const resolved = resolveCommand("hc");
  if (resolved !== "hc") return resolved;
  const fallback = join(homedir(), ".local", "bin", "hc");
  if (isExecutable(fallback)) return fallback;
  return resolved;
}

async function runHc(
  pi: ExtensionAPI,
  args: string[],
  options: { signal?: AbortSignal; cwd?: string; timeout?: number },
): Promise<string> {
  const result = await pi.exec(resolveHcCommand(), args, {
    signal: options.signal,
    timeout: options.timeout ?? HC_TIMEOUT_MS,
    cwd: options.cwd,
  });
  if (result.code !== 0) {
    throw new Error(hcErrorMessage(result, args[0] ?? "command"));
  }
  return result.stdout;
}

async function closeTerminal(pi: ExtensionAPI, address: string): Promise<void> {
  const args = ["--json", "--", address];
  // Best effort: the terminal may already be gone or finished.
  try {
    await runHc(pi, ["kill", ...args], { timeout: HC_TIMEOUT_MS });
  } catch {
    // hc rm below will fail too if the terminal is already gone.
  }
  try {
    await runHc(pi, ["rm", ...args], { timeout: HC_TIMEOUT_MS });
  } catch {
    // Already removed.
  }
}

async function runHcJson<T>(
  pi: ExtensionAPI,
  args: string[],
  options: { signal?: AbortSignal; cwd?: string; timeout?: number },
): Promise<T> {
  const command = args[0] ?? "command";
  const stdout = (await runHc(pi, args, options)).trim();
  if (!stdout) throw new Error(`hc ${command} returned no output.`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const preview = stdout.length > 200 ? `${stdout.slice(0, 200)}...` : stdout;
    throw new Error(`hc ${command} returned invalid JSON: ${preview}`);
  }

  if (parsed && typeof parsed === "object" && "error" in parsed) {
    const error = (
      parsed as { error?: string | { message?: string; hint?: string } }
    ).error;
    const message =
      typeof error === "string" ? error : (error?.message ?? "request failed");
    const hint =
      typeof error === "object" && error?.hint ? ` (${error.hint})` : "";
    throw new Error(`hc ${command} failed: ${message}${hint}`);
  }

  return parsed as T;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a bare command against Pi's PATH. The herdr-core server may have a
 * minimal PATH that does not include tools like mise-installed `pi`, so pass
 * the resolved absolute path when spawning locally.
 *
 * Prefer mise's command wrapper when available: the herdr server starts
 * children with its own minimal environment, so wrapper-configured env (for
 * example the `GIT_CONFIG_*` values in `[wrappers.*]`) is only applied when
 * the harness is launched through its wrapper shim.
 */
function resolveCommand(command: string): string {
  if (!command || command.includes("/") || command.includes("\\")) {
    return command;
  }

  const pathValue = process.env.PATH;
  if (pathValue) {
    const extensions =
      process.platform === "win32"
        ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .filter(Boolean)
        : [""];

    for (const dir of pathValue.split(delimiter)) {
      if (!dir) continue;
      for (const ext of extensions) {
        const candidate = join(dir, `${command}${ext}`);
        if (isExecutable(candidate)) return candidate;
      }
    }
  }

  // Nested subagents may not have the mise wrapper directory on PATH, and the
  // herdr server's minimal PATH does not include mise installs at all. Fall
  // back to the wrapper shim so its configured env is still applied.
  const miseWrapper = join(
    homedir(),
    ".local",
    "share",
    "mise",
    "command-wrappers",
    "bin",
    command,
  );
  if (isExecutable(miseWrapper)) return miseWrapper;

  // The current Pi process may have been started from Herdr's minimal PATH
  // environment, where `pi` is not discoverable. Its executable path is still
  // the exact Pi binary that should be launched, though it bypasses any mise
  // wrapper env if the wrapper above is unavailable.
  if (command === "pi") {
    const current = process.execPath;
    const name = basename(current)
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (name === "pi" && isExecutable(current)) return current;
  }

  return command;
}

const TERMINAL_NAME_MAX = 32;

/**
 * Sanitize a caller-provided subagent name into a herdr terminal name. hc
 * requires 1-32 of a-z 0-9 - _ . starting with a letter or digit, unique among
 * live terminals. Keep the readable name as-is; callers append a short random
 * suffix only if the name is already taken or shaped like a terminal address
 * (e.g. t7).
 */
function normalizeTerminalName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, TERMINAL_NAME_MAX)
    .replace(/[._-]+$/, "");
}

function isTerminalIdShaped(name: string): boolean {
  return /^t[1-9][a-z0-9]*$/.test(name);
}

function withRandomSuffix(name: string): string {
  const suffix = `-${randomUUID().replace(/-/g, "").slice(0, 5)}`;
  const base = name
    .slice(0, TERMINAL_NAME_MAX - suffix.length)
    .replace(/[._-]+$/, "");
  return `${base}${suffix}`;
}

function buildHarnessArgs(
  harness: Harness,
  prompt: string,
  model: string | undefined,
  effort: string | undefined,
  piSessionDir?: string,
): string[] {
  const args: string[] = [];
  if (model) args.push("--model", model);

  switch (harness) {
    case "claude":
      if (effort) args.push("--effort", effort);
      args.push(prompt);
      return args;
    case "agy":
      if (effort) args.push("--effort", effort);
      args.push("-i", prompt);
      return args;
    case "pi":
      if (effort) args.push("--thinking", effort);
      if (piSessionDir) args.push("--session-dir", piSessionDir);
      args.push("--", prompt);
      return args;
  }
}

async function readTerminal(
  pi: ExtensionAPI,
  address: string,
  options: { signal?: AbortSignal; cwd?: string },
): Promise<string | undefined> {
  try {
    const result = await runHcJson<HerdrReadResult>(
      pi,
      ["read", "--json", "--lines", String(READ_LINES), "--", address],
      options,
    );
    return typeof result.text === "string" ? result.text : undefined;
  } catch {
    return undefined;
  }
}

interface FileState {
  path: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
}

function fileState(path: string): FileState {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      return { path, exists: false, size: 0, mtimeMs: 0 };
    }
    return { path, exists: true, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { path, exists: false, size: 0, mtimeMs: 0 };
  }
}

function isFileReady(state: FileState): boolean {
  return state.exists && state.size > 0;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait until one subagent terminal finishes the task it was given.
 *
 * The expected turn count guards against the startup/stale-status race: a
 * fresh harness can report `idle` (or retain its previous `done` turn) before
 * it starts working on the new task. hc's wait returns immediately for such a
 * terminal, so keep waiting until the turn advances, the agent blocks/errors,
 * or the terminal exits.
 */
async function waitForTerminalTask(
  pi: ExtensionAPI,
  address: string,
  expectedTurn: number,
  deadline: number,
  signal: AbortSignal,
  cwd?: string,
): Promise<TerminalWaitOutcome> {
  let lastStatus: string | null = null;
  let lastTurn: number | undefined;
  for (;;) {
    if (signal.aborted) throw new Error("Cancelled");
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        address,
        kind: "timeout",
        status: lastStatus,
        turn: lastTurn,
        reason: "timeout",
      };
    }
    const waitSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
    let result: HerdrWaitResult;
    try {
      result = await runHcJson<HerdrWaitResult>(
        pi,
        ["wait", "--json", "--timeout", String(waitSeconds), "--", address],
        {
          signal,
          cwd,
          timeout: waitSeconds * 1000 + HC_WAIT_EXEC_GRACE_MS,
        },
      );
    } catch (error) {
      if (signal.aborted) throw new Error("Cancelled");
      return {
        address,
        kind: "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (signal.aborted) throw new Error("Cancelled");

    const status = typeof result.status === "string" ? result.status : null;
    const turn = typeof result.turn === "number" ? result.turn : lastTurn;
    lastStatus = status;
    lastTurn = turn;
    const reason = typeof result.reason === "string" ? result.reason : null;

    if (
      reason === "exit" ||
      result.exit_code != null ||
      result.signal != null
    ) {
      return {
        address,
        kind: "exited",
        status,
        turn,
        reason,
        exitCode: result.exit_code ?? null,
        signal: result.signal ?? null,
      };
    }
    if (status === "blocked" || status === "error") {
      return { address, kind: "stopped", status, turn, reason };
    }
    if (
      status !== null &&
      status !== "working" &&
      turn !== undefined &&
      turn >= expectedTurn
    ) {
      return { address, kind: "completed", status, turn, reason };
    }
    if (reason === "timeout") {
      return { address, kind: "timeout", status, turn, reason };
    }
    // Startup idle or a stale previous turn (or a message to the parent):
    // pause briefly and wait again instead of spinning.
    const sleepMs = Math.max(1, Math.min(WAIT_RETRY_MS, deadline - Date.now()));
    await delay(sleepMs, signal);
  }
}

async function waitForAnyTerminalTask(
  pi: ExtensionAPI,
  targets: readonly { address: string; expectedTurn: number }[],
  timeoutMs: number,
  signal?: AbortSignal,
  cwd?: string,
): Promise<{
  outcome: TerminalWaitOutcome;
  outcomes: TerminalWaitOutcome[];
  timedOut: boolean;
}> {
  const deadline = Date.now() + timeoutMs;
  const controllers = new Map<string, AbortController>();
  const abortAll = () => {
    for (const controller of controllers.values()) controller.abort();
  };
  const onAbort = () => abortAll();
  if (signal?.aborted) throw new Error("Cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });

  const tasks = targets.map((target) => {
    const controller = new AbortController();
    controllers.set(target.address, controller);
    return waitForTerminalTask(
      pi,
      target.address,
      target.expectedTurn,
      deadline,
      controller.signal,
      cwd,
    );
  });

  try {
    const first = await Promise.race(tasks);
    if (first.kind === "timeout") {
      const settled = await Promise.allSettled(tasks);
      const outcomes = settled.map((entry, index) => {
        const address = targets[index]!.address;
        if (entry.status === "fulfilled") return entry.value;
        return {
          address,
          kind: "error" as const,
          error:
            entry.reason instanceof Error
              ? entry.reason.message
              : String(entry.reason),
        };
      });
      const finished = outcomes.find(
        (outcome) => outcome.kind !== "timeout" && outcome.kind !== "error",
      );
      if (finished) {
        return { outcome: finished, outcomes, timedOut: false };
      }
      return { outcome: first, outcomes, timedOut: true };
    }
    abortAll();
    await Promise.allSettled(tasks);
    return { outcome: first, outcomes: [first], timedOut: false };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    abortAll();
  }
}

async function terminalIsAlive(
  pi: ExtensionAPI,
  address: string,
): Promise<boolean | undefined> {
  try {
    const info = await runHcJson<HerdrTerminalInfo>(
      pi,
      ["get", "--json", "--", address],
      { timeout: 10_000 },
    );
    if (
      info.state === "finished" ||
      info.exit_code != null ||
      info.signal != null
    ) {
      return false;
    }
    return true;
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  const watches = new Map<string, UsageWatch>();
  const terminals = new Set<string>();
  const resultPaths = new Map<string, string>();
  const expectedTurns = new Map<string, number>();
  let watchTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let polling = false;
  let enabledHarnesses = normalizeEnabledHarnesses(DEFAULT_ENABLED_HARNESSES);

  const stopWatchTimer = () => {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = undefined;
  };

  /**
   * Read the watched child session and append only usage not yet recorded in
   * the parent. This handles late usage entries written by nested background
   * subagents after the child's own turn has finished.
   */
  const applyUsageDeltas = (watch: UsageWatch): boolean => {
    if (disposed) return false;
    const buckets = readSubagentUsage(watch.sessionDir);
    let appended = false;
    for (const bucket of buckets) {
      const key = usageBucketKey(bucket.provider, bucket.model);
      const delta = usageDelta(bucket.usage, watch.recorded.get(key));
      watch.recorded.set(key, copyUsageTotals(bucket.usage));
      if (!hasUsage(delta)) continue;
      if (
        recordSubagentUsage(
          pi,
          [{ provider: bucket.provider, model: bucket.model, usage: delta }],
          `${watch.harness}:${watch.address}`,
        )
      ) {
        appended = true;
      }
    }
    return appended;
  };

  const pollWatches = async (): Promise<void> => {
    if (disposed || polling) return;
    if (watches.size === 0) {
      stopWatchTimer();
      return;
    }
    polling = true;
    try {
      const now = Date.now();
      for (const [key, watch] of [...watches]) {
        if (disposed) return;
        const signature = sessionSignature(watch.sessionDir);
        if (signature !== watch.signature) {
          watch.signature = signature;
          watch.unchangedSince = now;
          if (signature && applyUsageDeltas(watch)) {
            pi.events.emit("cost:changed", {});
          }
          continue;
        }
        if (now - watch.unchangedSince < 30_000) continue;
        const alive = await terminalIsAlive(pi, watch.address);
        if (disposed) return;
        if (alive === false) {
          // Terminal exited: capture any last entries, then stop watching.
          if (applyUsageDeltas(watch)) pi.events.emit("cost:changed", {});
          watches.delete(key);
        } else {
          // Live or unreadable terminal: keep watching for late nested usage.
          watch.unchangedSince = now;
        }
      }
    } finally {
      polling = false;
      if (disposed || watches.size === 0) stopWatchTimer();
    }
  };

  const trackSessionUsage = (
    sessionDir: string,
    address: string,
    harness: Harness,
    recordedBuckets?: SubagentUsageBucket[],
  ): void => {
    if (disposed) return;
    const recorded = new Map<string, UsageTotals>();
    for (const bucket of recordedBuckets ?? []) {
      recorded.set(
        usageBucketKey(bucket.provider, bucket.model),
        copyUsageTotals(bucket.usage),
      );
    }
    watches.set(sessionDir, {
      sessionDir,
      address,
      harness,
      recorded,
      // Start with an empty signature so the first poll synchronously picks up
      // any entries that were not part of recordedBuckets.
      signature: "",
      unchangedSince: Date.now(),
    });
    if (!watchTimer) {
      watchTimer = setInterval(() => {
        void pollWatches();
      }, 3000);
      watchTimer.unref?.();
    }
  };

  pi.on("session_shutdown", async () => {
    disposed = true;
    stopWatchTimer();
    watches.clear();

    const addresses = [...terminals];
    terminals.clear();
    resultPaths.clear();
    expectedTurns.clear();
    await Promise.allSettled(
      addresses.map((address) => closeTerminal(pi, address)),
    );
  });

  const registerHerdrSubagentTool = () => {
    const harnessChoices = formatHarnessChoices(enabledHarnesses);
    const enabledList = enabledHarnesses.join(", ");
    pi.registerTool({
      name: "herdr_subagent",
      label: "Herdr Subagent",
      description: `Spawn a ${harnessChoices} subagent in a persistent herdr terminal as a background job. Returns immediately with the terminal address and the result file path where the agent writes its final response. Enabled harnesses: ${enabledList} (configure with /herdr-harnesses). You can spawn multiple subagents first (in parallel), collect all of their terminal addresses, then call herdr_subagent_wait with all of them to wait for whichever finishes first, and read the finished address's result file for the response. The terminal stays alive after its turn finishes; use herdr_subagent_send with the returned address to send follow-up tasks. The terminal is a child of the current Pi terminal and is left alive for inspection or follow-up until the parent session closes, at which point Pi closes it via hc.`,
      promptSnippet: `Spawn a ${harnessChoices} subagent in a persistent herdr terminal and return its terminal address and result file path immediately.`,
      promptGuidelines: [
        `Use herdr_subagent to delegate work to a fresh ${harnessChoices} agent without ending the current Pi session.`,
        "Always pass name as a short, descriptive name that easily identifies the subagent (for example \"review-auth\" or \"fix-tests\"); it is shown as the herdr terminal name.",
        "herdr_subagent always returns immediately after spawning; you can spawn several subagents first, then call herdr_subagent_wait with all of their terminal addresses to wait for the first one to finish, then read its result file for the response.",
        "To continue a subagent after it finishes its current turn, call herdr_subagent_send with its terminal address; each send returns a fresh result file path, then call herdr_subagent_wait on that address and read the new result file.",
      ],
      parameters: createHerdrSubagentParams(enabledHarnesses),

      async execute(
        _toolCallId,
        params: HerdrSubagentInput,
        signal,
        _onUpdate,
        ctx,
      ) {
        const task = params.task.trim();
        if (!task) throw new Error("task is required.");

        const baseName = normalizeTerminalName(params.name ?? "");
        if (!baseName) {
          throw new Error(
            "name must be a short name that identifies the subagent, containing letters or digits (e.g. \"review-auth\").",
          );
        }

        const harness = params.harness as Harness;
        if (!enabledHarnesses.includes(harness)) {
          throw new Error(
            `Harness "${harness}" is disabled. Enable it with /herdr-harnesses enable ${harness}. Enabled harnesses: ${enabledHarnesses.join(", ")}.`,
          );
        }
        const currentModel = ctx.model
          ? `${ctx.model.provider}/${ctx.model.id}`
          : undefined;
        const model =
          params.model?.trim() ||
          (harness === "pi" ? currentModel : undefined);
        const effort = params.reasoning_effort?.trim() || undefined;

        const resultDir = join(tmpdir(), "pi-herdr-subagent");
        mkdirSync(resultDir, { recursive: true });
        const resultPath = join(resultDir, `${randomUUID()}.md`);
        const piSessionDir =
          harness === "pi"
            ? join(resultDir, `session-${randomUUID()}`)
            : undefined;
        if (piSessionDir) mkdirSync(piSessionDir, { recursive: true });

        const prompt = [
          task,
          "",
          `When you have completed this task, write your final response to ${resultPath}. Do not write to this file before finished. Write only the final response, not progress notes.`,
        ].join("\n");

        const command = resolveCommand(harness);
        const argv = [
          command,
          ...buildHarnessArgs(harness, prompt, model, effort, piSessionDir),
        ];

        const currentTerminal = process.env.HC_TERMINAL_ID?.trim() || undefined;
        let terminalName = isTerminalIdShaped(baseName)
          ? withRandomSuffix(baseName)
          : baseName;
        let runResult: HerdrRunResult | undefined;
        for (let attempt = 0; ; attempt++) {
          const hcArgs = [
            "run",
            "--bg",
            "--json",
            "--no-notify",
            "--name",
            terminalName,
          ];
          if (currentTerminal) {
            hcArgs.push("--parent", currentTerminal);
          } else {
            hcArgs.push("--no-parent");
          }
          hcArgs.push("--cwd", ctx.cwd, "--", ...argv);

          try {
            runResult = await runHcJson<HerdrRunResult>(pi, hcArgs, {
              signal,
              cwd: ctx.cwd,
              timeout: SPAWN_TIMEOUT_MS,
            });
            break;
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (attempt < 2 && /already named|name_taken/i.test(message)) {
              terminalName = withRandomSuffix(baseName);
              continue;
            }
            throw error;
          }
        }
        if (!runResult) throw new Error("hc run failed to start a terminal.");

        const address =
          typeof runResult.address === "string" ? runResult.address : undefined;
        if (!address)
          throw new Error("hc run did not return a terminal address.");

        const initialTurn =
          typeof runResult.turn === "number" ? runResult.turn : 0;
        terminals.add(address);
        resultPaths.set(address, resultPath);
        expectedTurns.set(address, initialTurn + 1);
        if (disposed) {
          terminals.delete(address);
          resultPaths.delete(address);
          expectedTurns.delete(address);
          await closeTerminal(pi, address);
          throw new Error("Session closed before the subagent could be used.");
        }

        const summary = [`address=${address}`, `harness=${harness}`];
        if (model) summary.push(`model=${model}`);
        if (effort) summary.push(`reasoning_effort=${effort}`);
        if (runResult.name) summary.push(`name=${runResult.name}`);
        if (runResult.cwd) summary.push(`cwd=${runResult.cwd}`);

        const firstMessage = runResult.first_message;
        if (firstMessage?.sent === false) {
          const terminalText = await readTerminal(pi, address, {
            signal,
            cwd: ctx.cwd,
          });
          const lines = [
            `Spawned ${harness} as ${address}, but the first task message was NOT sent${
              firstMessage.reason ? ` (${firstMessage.reason})` : ""
            }.`,
            summary.join("  "),
            `Result file: ${resultPath}`,
          ];
          if (terminalText?.trim()) {
            lines.push("", "[terminal fallback]", terminalText);
          }
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              address,
              harness,
              model: model ?? null,
              reasoningEffort: effort ?? null,
              resultPath,
              firstMessage,
              usedResultFile: false,
              terminal: runResult,
            },
          };
        }

        if (piSessionDir) {
          trackSessionUsage(piSessionDir, address, harness);
        }
        const lines = [
          `Spawned ${harness} as ${address} in the background.`,
          summary.join("  "),
          `Result file: ${resultPath}`,
          `Call herdr_subagent_wait with addresses=["${address}"] to wait until the subagent finishes, then read the result file. Inspect progress with hc read ${address}.`,
        ];
        if (piSessionDir) {
          lines.push(
            "Its cost and token usage will be added to this session's totals when it finishes.",
          );
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            address,
            harness,
            model: model ?? null,
            reasoningEffort: effort ?? null,
            resultPath,
            firstMessage: firstMessage ?? null,
            terminal: runResult,
          },
        };
      },
    });
  };

  const registerHerdrSubagentSendTool = () => {
    pi.registerTool({
      name: "herdr_subagent_send",
      label: "Herdr Subagent Send",
      description:
        "Send a follow-up task to a subagent terminal previously spawned by herdr_subagent, after its current turn has finished. Returns a fresh result file path where the subagent will write its final response; wait for the terminal with herdr_subagent_wait, then read the result file. Does not accept tasks while the subagent is still working.",
      promptSnippet:
        "Send a follow-up task to a herdr subagent terminal and return a fresh result file path.",
      promptGuidelines: [
        "Use herdr_subagent_send to continue a subagent after its current turn has finished; wait for it with herdr_subagent_wait before sending another task.",
        "Each herdr_subagent_send call returns a new result file path; wait for the terminal with herdr_subagent_wait and read the new result file for the response.",
      ],
      parameters: Type.Object({
        address: Type.String({
          description:
            "Terminal address returned by herdr_subagent, e.g. t7 or a terminal name.",
        }),
        task: Type.String({
          description:
            "Follow-up task or prompt for the subagent. A final-response file instruction is appended automatically.",
        }),
      }),

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const address = params.address.trim();
        if (!address) throw new Error("address is required.");
        const task = params.task.trim();
        if (!task) throw new Error("task is required.");
        if (!terminals.has(address)) {
          throw new Error(
            `Unknown subagent address "${address}". Only terminals spawned by herdr_subagent in this session can receive follow-up tasks.`,
          );
        }

        let info: HerdrTerminalInfo | undefined;
        try {
          info = await runHcJson<HerdrTerminalInfo>(
            pi,
            ["get", "--json", "--", address],
            { signal, cwd: ctx.cwd, timeout: HC_TIMEOUT_MS },
          );
        } catch {
          info = undefined;
        }
        if (info) {
          if (
            info.state === "finished" ||
            info.exit_code != null ||
            info.signal != null
          ) {
            terminals.delete(address);
            resultPaths.delete(address);
            expectedTurns.delete(address);
            throw new Error(
              `Subagent ${address} has exited and cannot receive more tasks.`,
            );
          }
          if (info.status?.state === "working") {
            throw new Error(
              `Subagent ${address} is still working. Wait for it with herdr_subagent_wait before sending another task.`,
            );
          }
        }

        const previousExpected = expectedTurns.get(address);
        const currentTurn =
          typeof info?.turn === "number" ? info.turn : (previousExpected ?? 0);

        const resultDir = join(tmpdir(), "pi-herdr-subagent");
        mkdirSync(resultDir, { recursive: true });
        const resultPath = join(resultDir, `${randomUUID()}.md`);
        const prompt = [
          task,
          "",
          `When you have completed this task, write your final response to ${resultPath}. Write only the final response, not progress notes.`,
        ].join("\n");

        await runHc(pi, ["send", "--json", "--", address, prompt], {
          signal,
          cwd: ctx.cwd,
          timeout: SPAWN_TIMEOUT_MS,
        });
        resultPaths.set(address, resultPath);
        expectedTurns.set(address, currentTurn + 1);

        const lines = [
          `Sent follow-up task to ${address}.`,
          `Result file: ${resultPath}`,
          `Call herdr_subagent_wait with addresses=["${address}"] to wait until the subagent finishes, then read the new result file.`,
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            address,
            resultPath,
          },
        };
      },
    });
  };

  const registerHerdrSubagentWaitTool = () => {
    pi.registerTool({
      name: "herdr_subagent_wait",
      label: "Herdr Subagent Wait",
      description:
        "Wait until any of the given herdr subagent terminals stops working (its current turn ends, it blocks, errors, or exits), using the agent status reported through hc. After spawning several subagents, pass all of their terminal addresses at once to wait for whichever finishes first. Returns a timeout status instead of erroring if the deadline passes; call again to keep waiting.",
      promptSnippet:
        "Wait until any of the given herdr subagent terminals stops working and return the first finished one.",
      promptGuidelines: [
        "Use herdr_subagent_wait with the terminal addresses returned by herdr_subagent or herdr_subagent_send to wait until a subagent finishes its turn; then read its result file for the final response.",
      ],
      parameters: Type.Object({
        addresses: Type.Array(Type.String(), {
          description:
            "Terminal addresses returned by herdr_subagent or herdr_subagent_send, e.g. t7.",
        }),
        timeout_ms: Type.Optional(
          Type.Number({
            description:
              "Maximum time to wait in milliseconds. Defaults to 120000 (2 minutes).",
          }),
        ),
      }),

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (!Array.isArray(params.addresses) || params.addresses.length === 0) {
          throw new Error(
            "addresses must contain at least one terminal address.",
          );
        }
        const addresses = params.addresses.map((value) => value.trim());
        if (addresses.some((value) => !value)) {
          throw new Error("addresses must not contain empty strings.");
        }
        const unknown = addresses.filter((address) => !terminals.has(address));
        if (unknown.length > 0) {
          throw new Error(
            `Unknown subagent address${unknown.length === 1 ? "" : "es"}: ${unknown.join(", ")}. Only terminals spawned by herdr_subagent in this session can be waited on.`,
          );
        }
        let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
        if (params.timeout_ms !== undefined) {
          if (!Number.isFinite(params.timeout_ms) || params.timeout_ms <= 0) {
            throw new Error("timeout_ms must be a positive number.");
          }
          timeoutMs = Math.floor(params.timeout_ms);
        }

        const targets = addresses.map((address) => ({
          address,
          expectedTurn: expectedTurns.get(address) ?? 1,
        }));
        const result = await waitForAnyTerminalTask(
          pi,
          targets,
          timeoutMs,
          signal,
          ctx.cwd,
        );

        const summary = (outcome: TerminalWaitOutcome) => {
          const parts = [`status=${outcome.status ?? "unknown"}`];
          if (outcome.turn !== undefined) parts.push(`turn=${outcome.turn}`);
          if (outcome.reason) parts.push(`reason=${outcome.reason}`);
          if (outcome.exitCode != null) {
            parts.push(`exit_code=${outcome.exitCode}`);
          }
          if (outcome.signal != null) {
            parts.push(`signal=${outcome.signal}`);
          }
          return parts.join(", ");
        };

        if (result.timedOut) {
          const lines = [
            `Timed out after ${timeoutMs}ms waiting for any subagent to stop working.`,
            ...result.outcomes.map((outcome) =>
              outcome.kind === "error"
                ? `${outcome.address}: ${outcome.error ?? "failed to check status"}`
                : `${outcome.address}: ${summary(outcome)}`,
            ),
            "Call herdr_subagent_wait again to keep waiting.",
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              addresses,
              ready: null,
              timedOut: true,
              outcomes: result.outcomes,
            },
          };
        }

        const outcome = result.outcome;
        const resultPath = resultPaths.get(outcome.address);
        const file = resultPath ? fileState(resultPath) : undefined;
        const ready = {
          address: outcome.address,
          kind: outcome.kind,
          status: outcome.status ?? null,
          turn: outcome.turn ?? null,
          reason: outcome.reason ?? null,
          exitCode: outcome.exitCode ?? null,
          signal: outcome.signal ?? null,
          error: outcome.error ?? null,
          resultPath: resultPath ?? null,
          resultFile: file ?? null,
        };
        const lines: string[] = [];

        if (outcome.kind === "error") {
          lines.push(
            `Could not wait for subagent ${outcome.address}: ${outcome.error ?? "unknown error"}`,
          );
        } else if (outcome.kind === "exited") {
          lines.push(
            `Subagent ${outcome.address} exited (${summary(outcome)}).`,
          );
        } else if (outcome.kind === "stopped") {
          lines.push(
            `Subagent ${outcome.address} stopped and needs attention (${summary(outcome)}).`,
          );
        } else {
          lines.push(
            `Subagent ${outcome.address} finished (${summary(outcome)}).`,
          );
        }

        if (resultPath) {
          if (file && isFileReady(file)) {
            lines.push(
              `Result file: ${resultPath} (${file.size} bytes); read it for the final response.`,
            );
          } else {
            lines.push(
              `Result file: ${resultPath} (${file?.exists ? "empty" : "missing"}).`,
            );
          }
        }

        if (outcome.kind !== "error" && !(file && isFileReady(file))) {
          const terminalText = await readTerminal(pi, outcome.address, {
            signal,
            cwd: ctx.cwd,
          });
          if (terminalText?.trim()) {
            lines.push("", "[terminal fallback]", terminalText);
          }
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            addresses,
            ready,
            timedOut: false,
            outcomes: result.outcomes,
          },
        };
      },
    });
  };

  const HARNESSES_ENTRY_TYPE = "herdr-harnesses-config";

  const persistHarnesses = () => {
    pi.appendEntry<{ enabledHarnesses: Harness[] }>(HARNESSES_ENTRY_TYPE, {
      enabledHarnesses: [...enabledHarnesses],
    });
  };

  const restoreHarnessesFromBranch = (ctx: ExtensionContext) => {
    let saved: string[] | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (
        entry.type === "custom" &&
        entry.customType === HARNESSES_ENTRY_TYPE
      ) {
        const data = entry.data as { enabledHarnesses?: unknown } | undefined;
        if (data && Array.isArray(data.enabledHarnesses)) {
          saved = data.enabledHarnesses.filter(
            (value): value is string => typeof value === "string",
          );
        }
      }
    }
    enabledHarnesses = normalizeEnabledHarnesses(
      saved ?? DEFAULT_ENABLED_HARNESSES,
    );
    registerHerdrSubagentTool();
  };

  pi.on("session_start", async (_event, ctx) => {
    restoreHarnessesFromBranch(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    restoreHarnessesFromBranch(ctx);
  });

  registerHerdrSubagentTool();
  registerHerdrSubagentSendTool();
  registerHerdrSubagentWaitTool();

  pi.registerCommand("herdr-harnesses", {
    description:
      "Enable or disable non-pi herdr subagent harnesses (default: pi only)",
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trimStart();
      const parts = trimmed.split(/\s+/).filter(Boolean);
      const actions = ["status", "enable", "disable", "reset"];
      if (
        parts.length === 0 ||
        (parts.length === 1 && !trimmed.endsWith(" "))
      ) {
        const current = (parts[0] ?? "").toLowerCase();
        const matches = actions.filter((action) => action.startsWith(current));
        return matches.length > 0
          ? matches.map((action) => ({
              value:
                action === "enable" || action === "disable"
                  ? `${action} `
                  : action,
              label: action,
            }))
          : null;
      }
      const action = (parts[0] ?? "").toLowerCase();
      if (action !== "enable" && action !== "disable") return null;
      const endsWithSpace = trimmed.endsWith(" ");
      const current = endsWithSpace ? "" : (parts.at(-1) ?? "").toLowerCase();
      const prior = parts.slice(
        1,
        endsWithSpace ? parts.length : Math.max(1, parts.length - 1),
      );
      const used = new Set(prior.map((part) => part.toLowerCase()));
      const names = HARNESSES.filter(
        (harness) =>
          harness !== "pi" && !used.has(harness) && harness.startsWith(current),
      );
      if (names.length === 0) return null;
      const base = endsWithSpace
        ? trimmed
        : trimmed.slice(0, trimmed.length - current.length);
      return names.map((harness) => ({
        value: `${base}${harness}`,
        label: harness,
      }));
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] ?? "").toLowerCase();
      const usage =
        "Usage: /herdr-harnesses [enable|disable <harness...> | reset]";

      const showStatus = () => {
        const disabled = HARNESSES.filter(
          (harness) => !enabledHarnesses.includes(harness),
        );
        const lines = [
          `Enabled herdr harnesses: ${enabledHarnesses.join(", ")}.`,
        ];
        if (disabled.length > 0) {
          lines.push(
            `Disabled: ${disabled.join(", ")}. Enable with /herdr-harnesses enable ${disabled.join(" ")}`,
          );
        }
        ctx.ui.notify(lines.join(" "), "info");
      };

      if (parts.length === 0 || action === "status" || action === "list") {
        showStatus();
        return;
      }

      if (action === "reset") {
        enabledHarnesses = normalizeEnabledHarnesses(DEFAULT_ENABLED_HARNESSES);
        registerHerdrSubagentTool();
        persistHarnesses();
        ctx.ui.notify(
          `Reset herdr harnesses to: ${enabledHarnesses.join(", ")}.`,
          "info",
        );
        return;
      }

      if (action !== "enable" && action !== "disable") {
        ctx.ui.notify(usage, "warning");
        return;
      }

      const names = parts.slice(1).map((name) => name.toLowerCase());
      if (names.length === 0) {
        ctx.ui.notify(usage, "warning");
        return;
      }
      const unknown = names.filter(
        (name) => !(HARNESSES as readonly string[]).includes(name),
      );
      if (unknown.length > 0) {
        ctx.ui.notify(
          `Unknown harness${unknown.length === 1 ? "" : "es"}: ${unknown.join(", ")}. Valid harnesses: ${HARNESSES.join(", ")}.`,
          "error",
        );
        return;
      }
      if (action === "disable" && names.includes("pi")) {
        ctx.ui.notify(
          "The pi harness is always enabled and cannot be disabled.",
          "warning",
        );
        return;
      }

      const current = new Set(enabledHarnesses);
      for (const name of names) {
        if (action === "enable") current.add(name as Harness);
        if (action === "disable") current.delete(name as Harness);
      }
      // Pi is always enabled.
      current.add("pi");
      enabledHarnesses = normalizeEnabledHarnesses([...current]);
      registerHerdrSubagentTool();
      persistHarnesses();
      ctx.ui.notify(
        `Enabled herdr harnesses: ${enabledHarnesses.join(", ")}.`,
        "info",
      );
    },
  });
}
