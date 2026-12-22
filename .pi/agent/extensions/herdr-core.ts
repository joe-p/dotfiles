/**
 * Herdr Core integration (herdr_list, herdr_read, herdr_spawn).
 *
 * Talks to herdr-core through the `hc` CLI with JSON output, so it inherits
 * the user's core socket, machines, relays, and configuration.
 *
 * Spawned agents are top-level siblings (--no-parent) with a herdr.space
 * label. They run independently of the current Pi session and outlive it;
 * Herdr adopts them into the given space when its window is open.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { accessSync, constants } from "node:fs";
import { delimiter, basename, join } from "node:path";
import { Type, type Static } from "typebox";

const HC_TIMEOUT_MS = 30_000;
const SPAWN_TIMEOUT_MS = 90_000;
const MAX_READ_LINES = 2000;
const MAX_READ_CHARS = 120_000;

const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "tcsh",
  "csh",
  "nu",
  "pwsh",
  "powershell",
  "cmd",
]);

const AGENT_PRESETS = {
  pi: { command: "pi", taskArgs: (task: string) => ["--", task] },
  claude: { command: "claude", taskArgs: (task: string) => [task] },
  antigravity: { command: "antigravity", taskArgs: (task: string) => ["-i", task] },
  codex: { command: "codex", taskArgs: (task: string) => [task] },
} as const;

const AGENT_NAMES = ["pi", "claude", "antigravity", "codex"] as const;
type AgentName = (typeof AGENT_NAMES)[number];

interface ExecResultLike {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

interface HerdrSession {
  address?: string;
  name?: string;
  template?: string;
  parent?: string;
  state?: string;
  turn?: number;
  exit_code?: number | null;
  signal?: number | null;
  reason?: string | null;
  cwd?: string;
  status?: string;
  agent?: string;
  where?: string;
}

interface HerdrListResult {
  terminals?: HerdrSession[];
  hidden_finished?: number;
}

interface HerdrReadResult {
  text?: string;
  complete?: boolean;
  how?: string;
  why?: string | null;
}

interface FirstMessage {
  sent?: boolean;
  reason?: string | null;
}

interface HerdrRunResult {
  address?: string;
  name?: string;
  agent?: string;
  cwd?: string;
  first_message?: FirstMessage;
  [key: string]: unknown;
}

const ListParams = Type.Object({
  all: Type.Optional(
    Type.Boolean({
      description:
        "Include finished terminals. Finished records no longer retain their agent identity, so they are included as finished terminals.",
    }),
  ),
  include_shells: Type.Optional(
    Type.Boolean({
      description:
        "Include plain shell terminals. Defaults to false: only agent sessions are listed.",
    }),
  ),
  agent: Type.Optional(
    Type.String({
      description: "Only sessions whose agent name matches exactly, case-insensitive.",
    }),
  ),
  status: Type.Optional(
    Type.String({
      description:
        "Only sessions with this status: idle, working, done, blocked, error, running (live with no status), or finished.",
    }),
  ),
});

const ReadParams = Type.Object({
  terminal: Type.String({
    description: "Terminal address, name, or machine/address (for example t7 or review).",
  }),
  lines: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: MAX_READ_LINES,
      description: `Lines of history above the visible screen (default 100, max ${MAX_READ_LINES}).`,
    }),
  ),
});

const SpawnParams = Type.Object({
  space: Type.String({
    description:
      "Herdr space id (for example sp...). For a space on another machine use machine/sp...; only the local id is written to the label.",
  }),
  name: Type.Optional(
    Type.String({
      description: "Unique terminal name: 1-32 characters of a-z 0-9 - _ .",
    }),
  ),
  agent: Type.Optional(
    StringEnum(AGENT_NAMES, {
      description:
        "Start an interactive agent preset. Mutually exclusive with argv and template.",
    }),
  ),
  argv: Type.Optional(
    Type.Array(Type.String(), {
      minItems: 1,
      description:
        "Custom command argv to run instead of a preset. Mutually exclusive with agent and template. If task is also given, it is appended as the final argument.",
    }),
  ),
  args: Type.Optional(
    Type.Array(Type.String(), {
      description: "Extra arguments for an agent preset, placed before the task.",
    }),
  ),
  task: Type.Optional(
    Type.String({
      description:
        "Initial task or prompt. Presets place it correctly for their CLI; templates receive it as the first message.",
    }),
  ),
  template: Type.Optional(
    Type.String({
      description:
        "Herdr template name to run with task as its first message. Mutually exclusive with agent and argv.",
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory. Defaults to Pi's cwd on this machine, or the machine's home when machine is set.",
    }),
  ),
  machine: Type.Optional(
    Type.String({
      description: "Run on another herdr machine (hc --on). Derived from machine/sp... when present.",
    }),
  ),
});

type ListInput = Static<typeof ListParams>;
type ReadInput = Static<typeof ReadParams>;
type SpawnInput = Static<typeof SpawnParams>;

function normalizeAgentName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.split("/").pop() ?? value;
  return name.toLowerCase().replace(/\.exe$/, "");
}

function isShellSession(row: HerdrSession): boolean {
  return SHELLS.has(normalizeAgentName(row.agent));
}

function isAgentSession(row: HerdrSession): boolean {
  // Finished records have already cleared status and lost their original
  // argv/foreground. Include them rather than hiding possible agent history.
  if (row.state && row.state !== "live") return true;
  if (row.status) return true;
  return !isShellSession(row);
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
    const error = (parsed as { error?: string | { message?: string; hint?: string } }).error;
    const message =
      typeof error === "string"
        ? error
        : error?.message ?? "request failed";
    const hint = typeof error === "object" && error?.hint ? ` (${error.hint})` : "";
    throw new Error(`hc ${command} failed: ${message}${hint}`);
  }

  return parsed as T;
}

function formatSession(row: HerdrSession): string {
  const parts = [row.address ?? "?"];
  if (row.name) parts.push(`name=${row.name}`);
  if (row.template) parts.push(`template=${row.template}`);
  parts.push(`agent=${row.agent || "?"}`);
  if (row.state) parts.push(`state=${row.state}`);
  if (row.status) parts.push(`status=${row.status}`);
  if (row.reason) parts.push(`reason=${row.reason}`);
  if (row.exit_code != null) parts.push(`exit=${row.exit_code}`);
  if (row.signal != null) parts.push(`signal=${row.signal}`);
  if (row.turn != null) parts.push(`turn=${row.turn}`);
  if (row.parent) parts.push(`parent=${row.parent}`);
  if (row.where) parts.push(`where=${JSON.stringify(row.where)}`);
  if (row.cwd) parts.push(`cwd=${row.cwd}`);
  return parts.join("  ");
}

function matchesStatus(row: HerdrSession, filter: string): boolean {
  const status = filter.trim().toLowerCase();
  if (!status) return true;
  if (status === "finished" || status === "ended") {
    return row.state !== undefined && row.state !== "live";
  }
  if (status === "live") return !row.state || row.state === "live";
  if (status === "running") return (!row.state || row.state === "live") && !row.status;
  return (row.status ?? "").toLowerCase() === status;
}

function splitSpace(
  space: string,
  machineInput: string | undefined,
): { spaceId: string; machine: string | undefined } {
  const raw = space.trim();
  if (!raw) {
    throw new Error("space is required: pass a Herdr space id (for example sp...).");
  }
  if (/\s/.test(raw)) {
    throw new Error("space must be a single Herdr space id without whitespace.");
  }

  let machine = machineInput?.trim() || undefined;
  let spaceId = raw;
  const slash = raw.indexOf("/");
  if (slash !== -1) {
    const prefix = raw.slice(0, slash);
    const rest = raw.slice(slash + 1);
    if (!prefix || !rest || rest.includes("/")) {
      throw new Error("space must be a space id or machine/space-id.");
    }
    if (machine && machine !== prefix) {
      throw new Error(`space prefix "${prefix}" conflicts with machine "${machine}".`);
    }
    machine = prefix;
    spaceId = rest;
  }

  return { spaceId, machine };
}

interface Launch {
  argv: string[];
  label: string;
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
    const name = basename(current).toLowerCase().replace(/\.exe$/, "");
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

function resolveLaunch(
  params: SpawnInput,
  options: { resolveLocalCommands: boolean },
): Launch {
  const task = params.task !== undefined && params.task.trim() !== "" ? params.task : undefined;
  const modes = [
    params.agent !== undefined,
    params.argv !== undefined,
    params.template !== undefined && params.template.trim() !== "",
  ].filter(Boolean).length;
  if (modes !== 1) {
    throw new Error("Provide exactly one of agent, argv, or template.");
  }

  if (params.agent !== undefined) {
    const preset = AGENT_PRESETS[params.agent as AgentName];
    if (!preset) {
      throw new Error(`unknown agent preset: ${params.agent}`);
    }
    const extra = params.args ?? [];
    const command = options.resolveLocalCommands
      ? resolveCommand(preset.command)
      : preset.command;
    const argv = [command, ...extra, ...(task ? preset.taskArgs(task) : [])];
    return { argv, label: params.agent };
  }

  if (params.template !== undefined) {
    const template = params.template.trim();
    if (!template) throw new Error("template must not be empty.");
    if (params.args && params.args.length > 0) {
      throw new Error("args is only valid with an agent preset.");
    }
    return {
      argv: [template, ...(task ? [task] : [])],
      label: template,
    };
  }

  const argv = params.argv ?? [];
  if (argv.length === 0) throw new Error("argv must contain at least one argument.");
  if (params.args && params.args.length > 0) {
    throw new Error("args is only valid with an agent preset.");
  }
  const label = argv[0] ?? "command";
  return {
    argv: [
      ...(options.resolveLocalCommands
        ? [resolveCommand(label), ...argv.slice(1)]
        : argv),
      ...(task ? [task] : []),
    ],
    label,
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "herdr_list",
    label: "List Herdr Sessions",
    description:
      "List herdr-core agent sessions in persistent terminals. Shows terminal address, name, agent, status, cwd, where label, parent, and turn. By default lists live agent sessions (OSC status reporters or non-shell programs); set include_shells for plain shells and all for finished terminals.",
    promptSnippet:
      "List herdr-core agent sessions (address, agent, status, cwd, parent, turn).",
    promptGuidelines: [
      "Use herdr_list before herdr_read or herdr_spawn when you need a herdr terminal address or available sessions.",
    ],
    parameters: ListParams,

    async execute(_toolCallId, params: ListInput, signal, _onUpdate, ctx) {
      const args = ["ls", "--json"];
      if (params.all) args.push("--all");

      const result = await runHcJson<HerdrListResult>(pi, args, {
        signal,
        cwd: ctx.cwd,
      });
      const allRows = Array.isArray(result.terminals) ? result.terminals : [];
      const hiddenFinished = params.all ? 0 : (result.hidden_finished ?? 0);
      const hiddenShells = params.include_shells
        ? 0
        : allRows.filter(
            (row) => (!row.state || row.state === "live") && isShellSession(row),
          ).length;

      const agentFilter = params.agent?.trim().toLowerCase();
      const statusFilter = params.status?.trim().toLowerCase() ?? "";
      const baseRows = params.include_shells
        ? allRows
        : allRows.filter(isAgentSession);
      const sessions = baseRows.filter((row) => {
        if (agentFilter && normalizeAgentName(row.agent) !== normalizeAgentName(agentFilter)) {
          return false;
        }
        if (statusFilter && !matchesStatus(row, statusFilter)) return false;
        return true;
      });

      const notes: string[] = [];
      if (hiddenFinished > 0) {
        notes.push(`${hiddenFinished} finished hidden (set all=true to include)`);
      }
      if (hiddenShells > 0) {
        notes.push(
          `${hiddenShells} shells hidden (set include_shells=true to include)`,
        );
      }

      const lines: string[] = [];
      lines.push(
        `${sessions.length} herdr session${sessions.length === 1 ? "" : "s"}${
          notes.length ? ` - ${notes.join("; ")}` : ""
        }`,
      );
      if (sessions.some((row) => row.state && row.state !== "live")) {
        lines.push(
          "Note: finished terminals no longer retain their agent identity in herdr.",
        );
      }
      if (sessions.length === 0) {
        lines.push("No matching sessions.");
      } else {
        lines.push(...sessions.map(formatSession));
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          sessions,
          total: allRows.length,
          shown: sessions.length,
          hiddenFinished,
          hiddenShells,
          includeShells: params.include_shells === true,
        },
      };
    },
  });

  pi.registerTool({
    name: "herdr_read",
    label: "Read Herdr Session",
    description:
      "Read a herdr-core terminal's visible screen plus lines of scrollback history. Works for live and finished terminals. Use the address returned by herdr_list (or a known name/address).",
    promptSnippet:
      "Read a herdr-core terminal's screen and scrollback history.",
    promptGuidelines: [
      "Use herdr_read with a terminal address from herdr_list to inspect what a herdr agent is doing or what it printed.",
    ],
    parameters: ReadParams,

    async execute(_toolCallId, params: ReadInput, signal, _onUpdate, ctx) {
      const terminal = params.terminal.trim();
      if (!terminal) throw new Error("terminal is required.");
      const rawLines = params.lines ?? 100;
      const lines = Number.isFinite(rawLines)
        ? Math.max(0, Math.min(MAX_READ_LINES, Math.trunc(rawLines)))
        : 100;

      const result = await runHcJson<HerdrReadResult>(
        pi,
        ["read", "--json", "--lines", String(lines), "--", terminal],
        { signal, cwd: ctx.cwd },
      );

      const fullText = typeof result.text === "string" ? result.text : "";
      let text = fullText;
      let truncated = false;
      if (text.length > MAX_READ_CHARS) {
        text = text.slice(-MAX_READ_CHARS);
        truncated = true;
      }

      const meta = [
        `terminal=${terminal}`,
        `how=${result.how ?? "unknown"}`,
        `complete=${result.complete !== false}`,
      ];
      if (result.why) meta.push(`why=${result.why}`);

      const body: string[] = [meta.join("  ")];
      if (result.complete === false && result.why) {
        body.push(
          `Note: only the screen was returned because the terminal is ${result.why}.`,
        );
      }
      if (truncated) body.push("[earlier output truncated]");
      body.push("");
      body.push(text || "(empty)");

      return {
        content: [{ type: "text", text: body.join("\n") }],
        details: {
          terminal,
          lines,
          complete: result.complete !== false,
          how: result.how ?? "unknown",
          why: result.why ?? null,
          truncated,
          characters: fullText.length,
        },
      };
    },
  });

  pi.registerTool({
    name: "herdr_spawn",
    label: "Spawn Herdr Agent",
    description:
      "Spawn a new top-level agent in herdr-core attached to a Herdr space via a herdr.space label. The terminal has no parent, so it outlives this Pi session; Herdr adopts it into that space as a new tab when open. Launch an agent preset (pi, claude, antigravity, codex), custom argv, or a herdr template. Requires an exact Herdr space id.",
    promptSnippet:
      "Spawn an independent agent in herdr-core attached to a Herdr space.",
    promptGuidelines: [
      "Use herdr_spawn only when the user asks to start a new agent; space must be an exact Herdr space id (or machine/space-id).",
      "After herdr_spawn, use herdr_read on the returned address to check the new agent; if first_message was not sent, read before retrying.",
    ],
    parameters: SpawnParams,

    async execute(_toolCallId, params: SpawnInput, signal, _onUpdate, ctx) {
      const { spaceId, machine } = splitSpace(params.space, params.machine);
      const launch = resolveLaunch(params, { resolveLocalCommands: !machine });

      const name = params.name?.trim() || undefined;
      const cwd = params.cwd?.trim() || undefined;

      const args = [
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--label",
        `herdr.space=${spaceId}`,
      ];
      if (name) args.push("--name", name);
      if (cwd) args.push("--cwd", cwd);
      if (machine) args.push("--on", machine);
      args.push("--", ...launch.argv);

      const result = await runHcJson<HerdrRunResult>(pi, args, {
        signal,
        cwd: ctx.cwd,
        timeout: SPAWN_TIMEOUT_MS,
      });

      const address = typeof result.address === "string" ? result.address : "?";
      const summary = [
        `address=${address}`,
        `agent=${result.agent ?? launch.label}`,
      ];
      if (result.name) summary.push(`name=${result.name}`);
      summary.push(`space=${spaceId}`);
      if (machine) summary.push(`machine=${machine}`);
      if (result.cwd) summary.push(`cwd=${result.cwd}`);

      const lines = [
        `Spawned ${launch.label} as ${address} in Herdr space ${spaceId}${
          machine ? ` on ${machine}` : ""
        }.`,
        summary.join("  "),
      ];

      if (result.first_message) {
        if (result.first_message.sent === true) {
          lines.push("First message: sent.");
        } else {
          lines.push(
            `WARNING: first message was NOT sent${
              result.first_message.reason
                ? ` (${result.first_message.reason})`
                : ""
            }. Read the terminal before retrying.`,
          );
        }
      }
      lines.push(`Inspect it with herdr_read using terminal="${address}".`);

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          space: spaceId,
          machine: machine ?? null,
          terminal: result,
        },
      };
    },
  });
}
