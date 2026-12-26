/**
 * Herdr subagent integration.
 *
 * Spawns an interactive coding-agent harness (claude, agy, or pi) in a
 * persistent herdr-core terminal as a child of the current Pi terminal. The
 * child receives its task as the initial prompt and writes its final response
 * to a unique result file, which this tool returns to Pi.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { Type, type Static } from "typebox";

const HC_TIMEOUT_MS = 30_000;
const SPAWN_TIMEOUT_MS = 90_000;
const WAIT_TIMEOUT_SECONDS = 1800;
const WAIT_STARTUP_POLL_MS = 250;
const WAIT_STATUS_GRACE_MS = 15_000;
const MAX_RESPONSE_CHARS = 120_000;
const READ_LINES = 100;

const HARNESSES = ["claude", "agy", "pi"] as const;
type Harness = (typeof HARNESSES)[number];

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
  first_message?: HerdrFirstMessage;
  [key: string]: unknown;
}

interface HerdrWaitResult {
  terminal?: string;
  ended?: boolean;
  reason?: string;
  status?: string | null;
  turn?: number;
  exit_code?: number | null;
  signal?: number | null;
  from?: string | null;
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

// Status words a harness uses to report that the current turn is over.
const TERMINAL_STATUS_WORDS = new Set(["done", "blocked", "error"]);

const HerdrSubagentParams = Type.Object({
  harness: StringEnum(HARNESSES, {
    description:
      "Interactive coding-agent harness to launch in the herdr terminal.",
  }),
  task: Type.String({
    description:
      "Task or prompt for the subagent. It is passed as the initial prompt; a final-response file instruction is appended automatically.",
  }),
  model: Type.Optional(
    Type.String({
      description:
        "Model to use (passed as --model; pi accepts provider/model or model:id forms).",
    }),
  ),
  reasoning_effort: Type.Optional(
    Type.String({
      description: "Reasoning effort (claude/agy: --effort, pi: --thinking).",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Return immediately after spawning instead of waiting for the response. Defaults to false.",
    }),
  ),
});

type HerdrSubagentInput = Static<typeof HerdrSubagentParams>;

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

async function runHc(
  pi: ExtensionAPI,
  args: string[],
  options: { signal?: AbortSignal; cwd?: string; timeout?: number },
): Promise<string> {
  const result = await pi.exec("hc", args, {
    signal: options.signal,
    timeout: options.timeout ?? HC_TIMEOUT_MS,
    cwd: options.cwd,
  });
  if (result.code !== 0) {
    throw new Error(hcErrorMessage(result, args[0] ?? "command"));
  }
  return result.stdout;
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
 */
function resolveCommand(command: string): string {
  if (!command || command.includes("/") || command.includes("\\")) {
    return command;
  }

  // The current Pi process may have been started from Herdr's minimal PATH
  // environment, where `pi` is not discoverable. Its executable path is still
  // the exact Pi binary that should be launched.
  if (command === "pi") {
    const current = process.execPath;
    const name = basename(current)
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (name === "pi" && isExecutable(current)) return current;
  }

  const pathValue = process.env.PATH;
  if (!pathValue) return command;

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
  return command;
}

function buildHarnessArgs(
  harness: Harness,
  prompt: string,
  model: string | undefined,
  effort: string | undefined,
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
      args.push("--", prompt);
      return args;
  }
}

function truncateText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_RESPONSE_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_RESPONSE_CHARS), truncated: true };
}

function readResultFile(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8");
    return text.trim() ? text : undefined;
  } catch {
    return undefined;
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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
 * Wait until the spawned agent actually finishes its launch turn.
 *
 * `hc wait <address>` returns immediately when the terminal is idle, but a
 * freshly spawned harness reports `status: idle` (turn 0) while it is still
 * booting and before it has read its launch task. Treating that startup idle
 * as completion made the tool return the boot screen instead of the answer.
 *
 * So: ignore idle until the agent has been seen working or has completed a
 * turn (turn > 0); accept done/blocked/error or process exit as completion;
 * and check the result file on every iteration.
 */
async function waitForSubagentTurn(
  pi: ExtensionAPI,
  address: string,
  resultPath: string,
  options: { signal?: AbortSignal; cwd?: string },
): Promise<HerdrWaitResult> {
  const deadline = Date.now() + WAIT_TIMEOUT_SECONDS * 1000;
  const startedAt = Date.now();
  let waitResult: HerdrWaitResult = {
    terminal: address,
    ended: false,
    reason: "timeout",
    status: null,
    turn: 0,
  };
  let sawWorking = false;
  let lastStatus: string | null = null;
  let lastTurn = 0;

  const settle = (update: Partial<HerdrWaitResult>): HerdrWaitResult => {
    waitResult = { ...waitResult, ...update };
    return waitResult;
  };

  while (Date.now() < deadline) {
    if (readResultFile(resultPath) !== undefined) {
      return settle({ ended: true, reason: "result_file" });
    }

    let info: HerdrTerminalInfo | undefined;
    try {
      info = await runHcJson<HerdrTerminalInfo>(
        pi,
        ["get", "--json", "--", address],
        { signal: options.signal, cwd: options.cwd },
      );
    } catch {
      info = undefined;
    }

    if (info) {
      lastStatus = info.status?.state ?? lastStatus;
      if (typeof info.turn === "number") lastTurn = info.turn;
      if (
        info.state === "finished" ||
        info.exit_code != null ||
        info.signal != null
      ) {
        return settle({
          ended: true,
          reason: info.reason ?? "exited",
          status: lastStatus,
          turn: lastTurn,
          exit_code: info.exit_code ?? null,
          signal: info.signal ?? null,
        });
      }
    }
    if (!lastStatus && Date.now() - startedAt < WAIT_STATUS_GRACE_MS) {
      // The harness has not reported its OSC 7501 status yet (still booting,
      // or a program that never reports one). Poll briefly instead of
      // blocking in `hc wait` while the terminal looks like a plain program.
      await sleep(WAIT_STARTUP_POLL_MS, options.signal);
      continue;
    }
    if (info) {
      if (lastStatus === "working") sawWorking = true;
      if (lastStatus && TERMINAL_STATUS_WORDS.has(lastStatus)) {
        return settle({
          ended: true,
          reason: "status",
          status: lastStatus,
          turn: lastTurn,
        });
      }
      if (lastStatus === "idle") {
        // Startup idle: no turn has run yet, so the agent has not read its
        // launch task. Wait briefly and look again instead of returning.
        if (!sawWorking && lastTurn === 0) {
          await sleep(WAIT_STARTUP_POLL_MS, options.signal);
          continue;
        }
        return settle({
          ended: true,
          reason: "status",
          status: "idle",
          turn: lastTurn,
        });
      }
    }

    // Working, or a program that reports no status: block until it stops,
    // exits, or the remaining overall wait elapses.
    const remainingSeconds = Math.max(
      1,
      Math.ceil((deadline - Date.now()) / 1000),
    );
    waitResult = await runHcJson<HerdrWaitResult>(
      pi,
      ["wait", "--json", "--timeout", String(remainingSeconds), "--", address],
      {
        signal: options.signal,
        cwd: options.cwd,
        timeout: (remainingSeconds + 60) * 1000,
      },
    );
    if (readResultFile(resultPath) !== undefined) {
      return settle({ ended: true, reason: "result_file" });
    }

    const status = waitResult.status ?? null;
    if (status) lastStatus = status;
    if (typeof waitResult.turn === "number") lastTurn = waitResult.turn;
    if (status === "working") {
      sawWorking = true;
      continue;
    }
    if (waitResult.ended === false) {
      // Timeout check-in, still running.
      continue;
    }
    if (status && TERMINAL_STATUS_WORDS.has(status)) return waitResult;
    if (status === "idle") {
      if (!sawWorking && lastTurn === 0) {
        // Startup idle returned immediately by hc wait; avoid a tight loop.
        await sleep(WAIT_STARTUP_POLL_MS, options.signal);
        continue;
      }
      return waitResult;
    }
    // Exit, blocked/error reported without a status word, or unknown: done.
    return waitResult;
  }

  return waitResult;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "herdr_subagent",
    label: "Herdr Subagent",
    description:
      "Spawn a claude, agy, or pi subagent in a persistent herdr terminal and return its final response. By default it waits until the agent finishes, reads the response file the agent was asked to write, and returns it; set background=true to return the terminal address and result file path immediately. The terminal is a child of the current Pi terminal and is left alive for inspection or follow-up.",
    promptSnippet:
      "Delegate a task to claude, agy, or pi in a persistent herdr terminal and receive its final response.",
    promptGuidelines: [
      "Use herdr_subagent to delegate work to a fresh claude, agy, or pi agent without ending the current Pi session.",
      "The default call waits for the response. Use background=true only when you want to continue working immediately; the result is written to the returned result file path.",
    ],
    parameters: HerdrSubagentParams,

    async execute(
      _toolCallId,
      params: HerdrSubagentInput,
      signal,
      _onUpdate,
      ctx,
    ) {
      const task = params.task.trim();
      if (!task) throw new Error("task is required.");

      const harness = params.harness as Harness;
      const model = params.model?.trim() || undefined;
      const effort = params.reasoning_effort?.trim() || undefined;
      const background = params.background === true;

      const resultDir = join(tmpdir(), "pi-herdr-subagent");
      mkdirSync(resultDir, { recursive: true });
      const resultPath = join(resultDir, `${randomUUID()}.md`);

      const prompt = [
        task,
        "",
        `When you have completed this task, write your final response to ${resultPath}. Write only the final response, not progress notes.`,
      ].join("\n");

      const command = resolveCommand(harness);
      const argv = [
        command,
        ...buildHarnessArgs(harness, prompt, model, effort),
      ];

      const currentTerminal = process.env.HC_TERMINAL_ID?.trim() || undefined;
      const hcArgs = ["run", "--bg", "--json", "--no-notify"];
      if (currentTerminal) {
        hcArgs.push("--parent", currentTerminal);
      } else {
        hcArgs.push("--no-parent");
      }
      hcArgs.push("--cwd", ctx.cwd, "--", ...argv);

      const runResult = await runHcJson<HerdrRunResult>(pi, hcArgs, {
        signal,
        cwd: ctx.cwd,
        timeout: SPAWN_TIMEOUT_MS,
      });

      const address =
        typeof runResult.address === "string" ? runResult.address : undefined;
      if (!address)
        throw new Error("hc run did not return a terminal address.");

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
            background,
            firstMessage,
            usedResultFile: false,
            terminal: runResult,
          },
        };
      }

      if (background) {
        const lines = [
          `Spawned ${harness} as ${address} in the background.`,
          summary.join("  "),
          `Result file: ${resultPath}`,
          `Read the result file after the agent finishes, or inspect it with hc read ${address}.`,
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            address,
            harness,
            model: model ?? null,
            reasoningEffort: effort ?? null,
            resultPath,
            background: true,
            firstMessage: firstMessage ?? null,
            terminal: runResult,
          },
        };
      }

      const waitResult = await waitForSubagentTurn(pi, address, resultPath, {
        signal,
        cwd: ctx.cwd,
      });

      const fileText = readResultFile(resultPath);
      let responseText: string | undefined;
      let usedResultFile = false;
      let responseSource: "result-file" | "terminal" | "none" = "none";

      if (fileText !== undefined) {
        responseText = fileText;
        usedResultFile = true;
        responseSource = "result-file";
      } else {
        const terminalText = await readTerminal(pi, address, {
          signal,
          cwd: ctx.cwd,
        });
        if (terminalText?.trim()) {
          responseText = terminalText;
          responseSource = "terminal";
        }
      }

      const truncated = responseText ? truncateText(responseText) : undefined;
      const ended = waitResult.ended !== false;
      const status = waitResult.status ?? waitResult.reason ?? "unknown";
      const lines = [
        `Spawned ${harness} as ${address}.`,
        summary.join("  "),
        `Status: ${status}${ended ? "" : " (still running; wait timed out)"}`,
        `Result file: ${resultPath}${
          usedResultFile ? "" : " (not found; used terminal fallback)"
        }`,
      ];
      if (waitResult.reason) lines.push(`Wait reason: ${waitResult.reason}`);
      if (waitResult.from) lines.push(`Message from: ${waitResult.from}`);
      lines.push("");
      if (responseSource === "terminal") {
        lines.push("[terminal fallback]", truncated?.text ?? "(empty)");
      } else {
        lines.push(truncated?.text ?? "(no response captured)");
      }
      if (truncated?.truncated) lines.push("", "[response truncated]");

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          address,
          harness,
          model: model ?? null,
          reasoningEffort: effort ?? null,
          resultPath,
          background: false,
          firstMessage: firstMessage ?? null,
          wait: waitResult,
          responseSource,
          responseChars: responseText?.length ?? 0,
          truncated: truncated?.truncated ?? false,
          terminal: runResult,
        },
      };
    },
  });
}
