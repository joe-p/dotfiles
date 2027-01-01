import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Subscription usage for model-proxy's unified usage endpoint.
 *
 * Calls `GET <model-proxy>/v1/usage?model=<model>` and renders the remaining
 * Codex (5h/7d), OpenCode Go (rolling/weekly/monthly), or omp pass
 * (5h/7d/30d) subscription quota in the Pi status line. The endpoint response
 * is:
 *
 *   { "type": "openai",   "usage": <ChatGPT usage payload> }
 *   { "type": "opencode", "usage": { rolling, weekly, monthly } }
 *   { "type": "omp",      "usage": <Stencil Cloud usage payload> }
 */

const STATUS_KEY = "model-proxy-usage";
const CONFIG_BASENAME = "model-proxy-usage.json";
const DEFAULT_TIMEOUT_MS = 10_000;
const FIVE_HOUR_SECONDS = 18_000;
const SEVEN_DAY_SECONDS = 604_800;

type UsageType = "openai" | "opencode" | "omp";
type WindowName = "fiveHour" | "sevenDay" | "monthly";

type WidgetMode = "percent" | "bar" | "bar-percent" | "hidden";
type ResetMode = "countdown" | "clock" | "both" | "hidden";
type BarStyleName = "blocks" | "thin" | "ascii" | "dots" | "squares" | "braille" | "custom";

type WindowWidgetConfig = {
  enabled: boolean;
  label: string;
  mode: WidgetMode;
};

type ResetWidgetConfig = {
  enabled: boolean;
  label: string;
  mode: ResetMode;
};

type BarConfig = {
  style: BarStyleName;
  width: number;
  partials: boolean;
  custom: {
    filled: string;
    empty: string;
    partials: string[];
  };
};

type ColorConfig = {
  scheme: "none" | "traffic" | "cyan" | "green" | "mono";
  target: "value" | "widget" | "bar" | "percent" | "none";
};

type UsageConfig = {
  enabled: boolean;
  refreshIntervalMs: number;
  baseUrl: string;
  usagePath: string;
  timeoutMs: number;
  auth: {
    provider: string;
    apiKey: string;
  };
  models: string[];
  display: {
    showAlways: boolean;
    showLabel: boolean;
    label: string;
    separator: string;
  };
  widgets: {
    fiveHour: WindowWidgetConfig;
    sevenDay: WindowWidgetConfig;
    monthly: WindowWidgetConfig;
    fiveHourReset: ResetWidgetConfig;
    sevenDayReset: ResetWidgetConfig;
    monthlyReset: ResetWidgetConfig;
  };
  bar: BarConfig;
  colors: ColorConfig;
};

type WindowUsage = {
  /** Remaining quota percentage (0-100). */
  remainingPercent: number | null;
  resetInSeconds: number | null;
  limited: boolean;
};

type UsageSnapshot = {
  type: UsageType;
  fetchedAt: number;
  windows: Partial<Record<WindowName, WindowUsage>>;
  isLimited: boolean;
};

type Theme = {
  name?: string;
  fg(token: ColorToken, text: string): string;
};

type ColorToken = "success" | "warning" | "error" | "muted" | "dim" | "text" | "accent";

type StatusContext = Pick<ExtensionContext, "cwd" | "model" | "modelRegistry" | "signal" | "ui"> & {
  ui: Pick<ExtensionContext["ui"], "setStatus"> & {
    theme?: Theme;
  };
};

type FetchResult =
  | { ok: true; snapshot: UsageSnapshot }
  | { ok: false; kind: "auth" | "http" | "network" | "timeout" | "aborted" | "parse"; message: string };

const DEFAULT_CONFIG: UsageConfig = {
  enabled: true,
  refreshIntervalMs: 60_000,
  baseUrl: "",
  usagePath: "",
  timeoutMs: DEFAULT_TIMEOUT_MS,
  auth: { provider: "", apiKey: "" },
  models: [
    "codex/*",
    "opencode-go/*",
    "omp-pass/*",
    "omp/*",
    "stencil/*",
    "*/codex/*",
    "*/opencode-go/*",
    "*/omp-pass/*",
    "*/omp/*",
    "*/stencil/*",
  ],
  display: {
    showAlways: false,
    showLabel: true,
    label: "Usage",
    separator: " | ",
  },
  widgets: {
    fiveHour: { enabled: true, label: "5h", mode: "bar-percent" },
    sevenDay: { enabled: true, label: "7d", mode: "bar-percent" },
    monthly: { enabled: true, label: "30d", mode: "bar-percent" },
    fiveHourReset: { enabled: true, label: "5h ↺", mode: "countdown" },
    sevenDayReset: { enabled: true, label: "7d ↺", mode: "countdown" },
    monthlyReset: { enabled: true, label: "30d ↺", mode: "countdown" },
  },
  bar: {
    style: "squares",
    width: 10,
    partials: true,
    custom: { filled: "▰", empty: "▱", partials: [] },
  },
  colors: { scheme: "none", target: "value" },
};

const BAR_STYLES: Record<Exclude<BarStyleName, "custom">, { filled: string; empty: string; partials: string[] }> = {
  blocks: { filled: "█", empty: "░", partials: ["▏", "▎", "▍", "▌", "▋", "▊", "▉"] },
  thin: { filled: "━", empty: "─", partials: [] },
  ascii: { filled: "#", empty: "-", partials: [] },
  dots: { filled: "●", empty: "○", partials: [] },
  squares: { filled: "■", empty: "□", partials: [] },
  braille: { filled: "⣿", empty: "⠀", partials: ["⣀", "⣤", "⣶"] },
};

const WINDOW_NAMES: WindowName[] = ["fiveHour", "sevenDay", "monthly"];

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function configPaths(cwd: string): { project: string; global: string } {
  return {
    project: join(cwd, ".pi", "extensions", CONFIG_BASENAME),
    global: join(homedir(), ".pi", "agent", "extensions", CONFIG_BASENAME),
  };
}

function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function loadConfig(cwd: string): { config: UsageConfig; paths: { project: string; global: string } } {
  const paths = configPaths(cwd);
  const project = readJsonObject(paths.project);
  const global = readJsonObject(paths.global);
  return { config: normalizeConfig(project, global), paths };
}

function normalizeConfig(project: Record<string, unknown>, global: Record<string, unknown>): UsageConfig {
  const defaults = DEFAULT_CONFIG;
  const pick = (path: string[]): unknown => firstDefined(project, global, path);

  const rawAuth = isRecord(pick(["auth"])) ? (pick(["auth"]) as Record<string, unknown>) : {};
  const rawDisplay = isRecord(pick(["display"])) ? (pick(["display"]) as Record<string, unknown>) : {};
  const rawWidgets = isRecord(pick(["widgets"])) ? (pick(["widgets"]) as Record<string, unknown>) : {};
  const rawBar = isRecord(pick(["bar"])) ? (pick(["bar"]) as Record<string, unknown>) : {};
  const rawBarCustom = isRecord(rawBar.custom) ? rawBar.custom : {};
  const rawColors = isRecord(pick(["colors"])) ? (pick(["colors"]) as Record<string, unknown>) : {};

  const barStyle = nonEmptyString(rawBar.style);
  const widthNumber = finiteNumber(rawBar.width);
  const scheme = nonEmptyString(rawColors.scheme);
  const target = nonEmptyString(rawColors.target);
  const refresh = finiteNumber(pick(["refreshIntervalMs"]));
  const timeout = finiteNumber(pick(["timeoutMs"]));
  const models = stringArray(pick(["models"]));

  return {
    enabled: booleanValue(pick(["enabled"])) ?? defaults.enabled,
    refreshIntervalMs: Math.max(5_000, refresh ?? defaults.refreshIntervalMs),
    baseUrl: stringValue(pick(["baseUrl"])) ?? defaults.baseUrl,
    usagePath: stringValue(pick(["usagePath"])) ?? defaults.usagePath,
    timeoutMs: Math.max(1_000, timeout ?? defaults.timeoutMs),
    auth: {
      provider: nonEmptyString(rawAuth.provider) ?? defaults.auth.provider,
      apiKey: nonEmptyString(rawAuth.apiKey) ?? defaults.auth.apiKey,
    },
    models: models.length > 0 ? models : defaults.models,
    display: {
      showAlways: booleanValue(rawDisplay.showAlways) ?? defaults.display.showAlways,
      showLabel: booleanValue(rawDisplay.showLabel) ?? defaults.display.showLabel,
      label: nonEmptyString(rawDisplay.label) ?? defaults.display.label,
      separator: stringValue(rawDisplay.separator) ?? defaults.display.separator,
    },
    widgets: {
      fiveHour: normalizeWindowWidget(rawWidgets.fiveHour, defaults.widgets.fiveHour),
      sevenDay: normalizeWindowWidget(rawWidgets.sevenDay, defaults.widgets.sevenDay),
      monthly: normalizeWindowWidget(rawWidgets.monthly, defaults.widgets.monthly),
      fiveHourReset: normalizeResetWidget(rawWidgets.fiveHourReset, defaults.widgets.fiveHourReset),
      sevenDayReset: normalizeResetWidget(rawWidgets.sevenDayReset, defaults.widgets.sevenDayReset),
      monthlyReset: normalizeResetWidget(rawWidgets.monthlyReset, defaults.widgets.monthlyReset),
    },
    bar: {
      style: isBarStyle(barStyle) ? barStyle : defaults.bar.style,
      width: widthNumber === undefined ? defaults.bar.width : clamp(Math.round(widthNumber), 1, 40),
      partials: booleanValue(rawBar.partials) ?? defaults.bar.partials,
      custom: {
        filled: nonEmptyString(rawBarCustom.filled) ?? defaults.bar.custom.filled,
        empty: nonEmptyString(rawBarCustom.empty) ?? defaults.bar.custom.empty,
        partials: stringArray(rawBarCustom.partials),
      },
    },
    colors: {
      scheme: isColorScheme(scheme) ? scheme : defaults.colors.scheme,
      target: isColorTarget(target) ? target : defaults.colors.target,
    },
  };
}

function normalizeWindowWidget(value: unknown, fallback: WindowWidgetConfig): WindowWidgetConfig {
  if (!isRecord(value)) return { ...fallback };
  const mode = nonEmptyString(value.mode);
  return {
    enabled: booleanValue(value.enabled) ?? fallback.enabled,
    label: nonEmptyString(value.label) ?? fallback.label,
    mode: isWidgetMode(mode) ? mode : fallback.mode,
  };
}

function normalizeResetWidget(value: unknown, fallback: ResetWidgetConfig): ResetWidgetConfig {
  if (!isRecord(value)) return { ...fallback };
  const mode = nonEmptyString(value.mode);
  return {
    enabled: booleanValue(value.enabled) ?? fallback.enabled,
    label: nonEmptyString(value.label) ?? fallback.label,
    mode: isResetMode(mode) ? mode : fallback.mode,
  };
}

// ---------------------------------------------------------------------------
// Endpoint and credential resolution
// ---------------------------------------------------------------------------

function buildUsageUrl(config: UsageConfig, model: { provider?: string; id?: string }): URL | undefined {
  const base = nonEmptyString(config.baseUrl) ?? modelBaseUrl(model);
  if (!base) return undefined;

  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }

  const configuredPath = config.usagePath.trim();
  if (configuredPath) {
    const path = configuredPath.startsWith("/") ? configuredPath : `/${configuredPath}`;
    if (path === "/v1/usage" && url.pathname.replace(/\/+$/, "").endsWith("/v1")) {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/usage`;
    } else {
      url.pathname = path;
    }
  } else {
    const basePath = url.pathname.replace(/\/+$/, "");
    url.pathname = basePath.endsWith("/v1") ? `${basePath}/usage` : `${basePath}/v1/usage`;
  }
  url.search = "";
  url.hash = "";
  url.searchParams.set("model", model.id ?? "");
  return url;
}

function modelBaseUrl(model: { provider?: string; id?: string }): string | undefined {
  const record = model as { baseUrl?: unknown };
  return stringValue(record.baseUrl);
}

async function resolveApiKey(
  config: UsageConfig,
  model: { provider?: string },
  modelRegistry: unknown,
): Promise<string | undefined> {
  if (config.auth.apiKey.trim()) return config.auth.apiKey.trim();

  const provider = config.auth.provider.trim() || model.provider || "";
  if (provider) {
    const registry = modelRegistry as
      | { getApiKeyForProvider?: (id: string) => string | undefined | Promise<string | undefined> }
      | undefined;
    try {
      const key = await registry?.getApiKeyForProvider?.(provider);
      if (typeof key === "string" && key.trim()) return key.trim();
    } catch {
      // Fall through to auth.json.
    }

    const authPath = join(agentDir(), "auth.json");
    const auth = readJsonObject(authPath);
    const entry = isRecord(auth[provider]) ? (auth[provider] as Record<string, unknown>) : undefined;
    const stored = nonEmptyString(entry?.key);
    if (stored) return stored;
  }
  return undefined;
}

function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  return configured ? configured : join(homedir(), ".pi", "agent");
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

function parseUnifiedUsageResponse(payload: unknown, nowMs = Date.now()): UsageSnapshot {
  const root = asRecord(payload);
  if (!root) {
    throw new Error("usage response is not an object");
  }
  const type = root.type;
  if (type !== "openai" && type !== "opencode" && type !== "omp") {
    throw new Error("usage response has an unknown type");
  }
  const usage = root.usage;
  if (!isRecord(usage)) {
    throw new Error("usage response is missing usage data");
  }
  if (type === "openai") return parseOpenAIUsage(usage, nowMs);
  if (type === "opencode") return parseOpenCodeUsage(usage, nowMs);
  return parseOMPUsage(usage, nowMs);
}

function parseOpenAIUsage(usage: Record<string, unknown>, nowMs: number): UsageSnapshot {
  const rateLimit = asRecord(usage.rate_limit);
  const primary = asRecord(rateLimit?.primary_window);
  const secondary = asRecord(rateLimit?.secondary_window);

  const windows: Partial<Record<WindowName, WindowUsage>> = {};
  const fiveHour = windowByDuration(primary, secondary, FIVE_HOUR_SECONDS) ?? primary;
  const sevenDay = windowByDuration(primary, secondary, SEVEN_DAY_SECONDS) ?? secondary;

  if (fiveHour) windows.fiveHour = parseOpenAIWindow(fiveHour, nowMs);
  if (sevenDay) windows.sevenDay = parseOpenAIWindow(sevenDay, nowMs);

  const isLimited = rateLimit?.allowed === false || rateLimit?.limit_reached === true;
  return { type: "openai", fetchedAt: nowMs, windows, isLimited };
}

function windowByDuration(
  primary: Record<string, unknown> | undefined,
  secondary: Record<string, unknown> | undefined,
  seconds: number,
): Record<string, unknown> | undefined {
  if (primary?.limit_window_seconds === seconds) return primary;
  if (secondary?.limit_window_seconds === seconds) return secondary;
  return undefined;
}

function parseOpenAIWindow(window: Record<string, unknown>, nowMs: number): WindowUsage {
  const used = finiteNumber(window.used_percent);
  const remaining = used === undefined ? null : clamp(100 - used, 0, 100);
  const resetAfter = finiteNumber(window.reset_after_seconds);
  const resetAt = finiteNumber(window.reset_at);
  let resetInSeconds = resetAfter === undefined ? null : Math.max(0, resetAfter);
  if (resetInSeconds === null && resetAt !== undefined) {
    const epochSeconds = resetAt > 100_000_000_000 ? resetAt / 1000 : resetAt;
    resetInSeconds = Math.max(0, epochSeconds - nowMs / 1000);
  }
  return { remainingPercent: remaining, resetInSeconds, limited: remaining === 0 };
}

function parseOpenCodeUsage(usage: Record<string, unknown>, nowMs: number): UsageSnapshot {
  const windows: Partial<Record<WindowName, WindowUsage>> = {};
  const rolling = parseOpenCodeWindow(usage.rolling, nowMs);
  const weekly = parseOpenCodeWindow(usage.weekly, nowMs);
  const monthly = parseOpenCodeWindow(usage.monthly, nowMs);
  if (rolling) windows.fiveHour = rolling;
  if (weekly) windows.sevenDay = weekly;
  if (monthly) windows.monthly = monthly;

  const isLimited = Object.values(windows).some((window) => window?.limited === true);
  return { type: "opencode", fetchedAt: nowMs, windows, isLimited };
}

function parseOpenCodeWindow(value: unknown, nowMs: number): WindowUsage | undefined {
  const window = asRecord(value);
  if (!window) return undefined;

  const used = finiteNumber(window.percent);
  const remaining = used === undefined ? null : clamp(100 - used, 0, 100);
  const status = stringValue(window.status)?.toLowerCase();
  const limited = status === "rate-limited" || status === "limited" || (used !== undefined && used >= 100);

  const resetsAt = stringValue(window.resetsAt) ?? stringValue(window.resets_at);
  const resetInSeconds = resetsAt === undefined ? null : secondsUntil(resetsAt, nowMs);

  return { remainingPercent: remaining, resetInSeconds, limited };
}

function parseOMPUsage(usage: Record<string, unknown>, nowMs: number): UsageSnapshot {
  const windows: Partial<Record<WindowName, WindowUsage>> = {};
  const rawWindows = asRecord(usage.windows);
  const rolling = parseOMPWindow(rawWindows?.rolling5h, nowMs);
  const weekly = parseOMPWindow(rawWindows?.weekly7d, nowMs);
  const media = parseOMPWindow(rawWindows?.media30d, nowMs);
  if (rolling) windows.fiveHour = rolling;
  if (weekly) windows.sevenDay = weekly;
  if (media) windows.monthly = media;

  const isLimited = Object.values(windows).some((window) => window?.limited === true);
  return { type: "omp", fetchedAt: nowMs, windows, isLimited };
}

function parseOMPWindow(value: unknown, nowMs: number): WindowUsage | undefined {
  const window = asRecord(value);
  if (!window) return undefined;

  const usedFraction = finiteNumber(window.usedFraction) ?? finiteNumber(window.used_fraction);
  let remainingPercent: number | null = null;
  if (usedFraction !== undefined) {
    remainingPercent = clamp(100 - usedFraction * 100, 0, 100);
  } else {
    const usedPercent = finiteNumber(window.usedPercent) ?? finiteNumber(window.percent);
    if (usedPercent !== undefined) remainingPercent = clamp(100 - usedPercent, 0, 100);
  }

  const state = stringValue(window.state)?.toLowerCase();
  const limited =
    (state !== undefined && (state.includes("limit") || state === "exhausted" || state === "blocked" || state === "throttled")) ||
    (remainingPercent !== null && remainingPercent <= 0);

  const resetsAt = window.resetsAt ?? window.resets_at;
  const resetInSeconds = secondsUntilValue(resetsAt, nowMs);

  return { remainingPercent, resetInSeconds, limited };
}

function secondsUntilValue(value: unknown, nowMs: number): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const epochSeconds = value > 100_000_000_000 ? value / 1000 : value;
    return Math.max(0, epochSeconds - nowMs / 1000);
  }
  const text = stringValue(value);
  return text === undefined ? null : secondsUntil(text, nowMs);
}

function secondsUntil(isoOrSeconds: string, nowMs: number): number | null {
  const numeric = Number(isoOrSeconds);
  if (Number.isFinite(numeric)) {
    const epochSeconds = numeric > 100_000_000_000 ? numeric / 1000 : numeric;
    return Math.max(0, epochSeconds - nowMs / 1000);
  }
  const timestamp = Date.parse(isoOrSeconds);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, (timestamp - nowMs) / 1000);
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchUsageSnapshot(options: {
  url: URL;
  apiKey: string;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  let abortReason: "timeout" | "external" | undefined;

  const timeout = setTimeout(() => {
    abortReason ??= "timeout";
    controller.abort();
  }, options.timeoutMs);
  (timeout as unknown as { unref?: () => void }).unref?.();

  const externalAbort = () => {
    abortReason ??= "external";
    controller.abort();
  };
  if (options.signal?.aborted) {
    externalAbort();
  } else {
    options.signal?.addEventListener("abort", externalAbort, { once: true });
  }

  try {
    const response = await fetchImpl(options.url, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.apiKey}`,
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        ok: false,
        kind: response.status === 401 || response.status === 403 ? "auth" : "http",
        message: `Usage request failed (${response.status})`,
      };
    }

    try {
      const payload = (await response.json()) as unknown;
      return {
        ok: true,
        snapshot: parseUnifiedUsageResponse(payload, options.nowMs),
      };
    } catch {
      return { ok: false, kind: "parse", message: "Usage response was not valid JSON" };
    }
  } catch (error) {
    if (abortReason === "timeout") {
      return { ok: false, kind: "timeout", message: "Usage request timed out" };
    }
    if (abortReason === "external" || isAbortError(error)) {
      return { ok: false, kind: "aborted", message: "Usage request was aborted" };
    }
    return {
      ok: false,
      kind: "network",
      message: error instanceof Error && error.message ? error.message : "Usage request failed",
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", externalAbort);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function formatUsageStatusLine(
  snapshot: UsageSnapshot,
  config: UsageConfig,
  theme?: Theme,
  nowMs = Date.now(),
): string | undefined {
  const parts: string[] = [];

  for (const windowName of WINDOW_NAMES) {
    const window = snapshot.windows[windowName];
    if (!window) continue;
    const widget = config.widgets[windowName];
    const text = formatWindowWidget(window, widget, snapshot.isLimited, config, theme);
    if (text) parts.push(text);
  }

  for (const windowName of WINDOW_NAMES) {
    const window = snapshot.windows[windowName];
    if (!window) continue;
    const resetWidget = config.widgets[`${windowName}Reset` as const];
    const text = formatResetWidget(window, resetWidget, theme, nowMs);
    if (text) parts.push(text);
  }

  if (parts.length === 0) return undefined;
  const separator = neutral(config.display.separator, theme);
  const body = parts.join(separator);
  if (!config.display.showLabel || !config.display.label.trim()) return singleLine(body);
  return singleLine(`${neutral(`${config.display.label.trim()}: `, theme)}${body}`);
}

function formatWindowWidget(
  window: WindowUsage,
  widget: WindowWidgetConfig,
  isLimited: boolean,
  config: UsageConfig,
  theme?: Theme,
): string | undefined {
  if (!widget.enabled || widget.mode === "hidden") return undefined;
  const percent = window.remainingPercent;
  if (percent === null) return undefined;

  const bar = renderBar(percent, config.bar);
  const percentText = `${Math.round(clamp(percent, 0, 100))}%`;
  let valueText: string;
  switch (widget.mode) {
    case "percent":
      valueText = percentText;
      break;
    case "bar":
      valueText = bar;
      break;
    case "bar-percent":
    default:
      valueText = `${bar} ${percentText}`;
      break;
  }

  const fullText = `${widget.label} ${valueText}`;
  const colorTarget = config.colors.target;
  if (colorTarget === "widget" || colorTarget === "value") {
    const color = usageColor(percent, isLimited ? true : window.limited, config, theme);
    return colorText(fullText, color, theme);
  }
  if (colorTarget === "bar") {
    return `${neutral(`${widget.label} `, theme)}${colorText(valueText, usageColor(percent, isLimited || window.limited, config, theme), theme)}`;
  }
  if (colorTarget === "percent") {
    const colored = `${colorText(bar, usageColor(percent, isLimited || window.limited, config, theme), theme)} ${colorText(percentText, usageColor(percent, isLimited || window.limited, config, theme), theme)}`;
    return `${neutral(`${widget.label} `, theme)}${colored}`;
  }
  return neutral(fullText, theme);
}

function formatResetWidget(
  window: WindowUsage,
  widget: ResetWidgetConfig,
  theme: Theme | undefined,
  nowMs: number,
): string | undefined {
  if (!widget.enabled || widget.mode === "hidden") return undefined;
  const seconds = window.resetInSeconds;
  const value = seconds === null ? "--" : formatResetValue(seconds, widget.mode, nowMs);
  return neutral(`${widget.label} ${value}`, theme);
}

function formatResetValue(seconds: number, mode: ResetMode, nowMs: number): string {
  switch (mode) {
    case "countdown":
      return formatCountdown(seconds);
    case "clock":
      return formatClock(seconds, nowMs);
    case "both":
      return `${formatCountdown(seconds)} - ${formatClock(seconds, nowMs)}`;
    case "hidden":
      return "--";
  }
}

function formatCountdown(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${secs}s`;
}

function formatClock(seconds: number, nowMs: number): string {
  const resetAt = new Date(nowMs + Math.max(0, seconds) * 1000);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(resetAt);
}

function renderBar(percent: number, bar: BarConfig): string {
  const width = clamp(Math.round(bar.width), 1, 40);
  const style =
    bar.style === "custom"
      ? {
          filled: firstGlyph(bar.custom.filled) ?? "▰",
          empty: firstGlyph(bar.custom.empty) ?? "▱",
          partials: bar.custom.partials.map((entry) => firstGlyph(entry)).filter((entry): entry is string => entry !== undefined),
        }
      : BAR_STYLES[bar.style] ?? BAR_STYLES.blocks;

  const filledCells = (clamp(percent, 0, 100) / 100) * width;
  if (bar.partials && style.partials.length > 0) {
    const full = Math.min(width, Math.floor(filledCells));
    const fraction = filledCells - full;
    if (full < width && fraction > Number.EPSILON) {
      const partialIndex = clamp(Math.ceil(fraction * (style.partials.length + 1)) - 1, 0, style.partials.length - 1);
      const partial = style.partials[partialIndex] ?? style.partials[style.partials.length - 1] ?? "";
      return style.filled.repeat(full) + partial + style.empty.repeat(Math.max(0, width - full - 1));
    }
    return style.filled.repeat(full) + style.empty.repeat(width - full);
  }

  const filled = clamp(Math.round(filledCells), 0, width);
  return style.filled.repeat(filled) + style.empty.repeat(width - filled);
}

function usageColor(
  percent: number,
  isLimited: boolean,
  config: UsageConfig,
  theme: Theme | undefined,
): ColorToken | undefined {
  if (!theme || config.colors.scheme === "none" || config.colors.target === "none") return undefined;
  if (isLimited) return "error";
  switch (config.colors.scheme) {
    case "traffic":
      if (percent >= 50) return "success";
      if (percent >= 20) return "warning";
      return "error";
    case "green":
      return percent >= 50 ? "success" : percent >= 20 ? "warning" : "error";
    case "cyan":
      return percent >= 50 ? "accent" : "muted";
    case "mono":
      return percent >= 50 ? "text" : "muted";
    default:
      return undefined;
  }
}

function colorText(text: string, color: ColorToken | undefined, theme: Theme | undefined): string {
  if (!theme || !color) return text;
  return theme.fg(color, text);
}

function neutral(text: string, theme: Theme | undefined): string {
  return theme ? theme.fg("dim", text) : text;
}

function singleLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/gu, " ").trim();
}

// ---------------------------------------------------------------------------
// Visibility and endpoint selection
// ---------------------------------------------------------------------------

function decideVisibility(config: UsageConfig, model: { provider?: string; id?: string } | undefined): boolean {
  if (config.display.showAlways) return true;
  if (!model) return false;
  const candidates = [model.id, model.provider && model.id ? `${model.provider}/${model.id}` : model.provider].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return config.models.some((pattern) => {
    const regex = globToRegExp(pattern);
    return candidates.some((candidate) => regex.test(candidate));
  });
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, "u");
}

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

export default function modelProxyUsage(pi: ExtensionAPI): void {
  const cache = new Map<string, UsageSnapshot>();
  const inFlight = new Map<string, Promise<FetchResult>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let timerDelay: number | undefined;
  let latestCtx: StatusContext | undefined;
  let applyId = 0;

  pi.on("session_start", async (_event, ctx) => {
    await apply(ctx as StatusContext);
  });

  pi.on("model_select", async (_event, ctx) => {
    await apply(ctx as StatusContext);
  });

  pi.on("turn_end", async (_event, ctx) => {
    await apply(ctx as StatusContext);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    stopTimer();
    applyId += 1;
    latestCtx = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  if (typeof (pi as { registerCommand?: unknown }).registerCommand === "function") {
    pi.registerCommand("model-usage", {
      description: "Show or refresh model-proxy subscription usage",
      handler: async (args, ctx) => {
        const command = args.trim().toLowerCase();
        const statusCtx = ctx as StatusContext;
        if (command === "refresh") {
          await apply(statusCtx, { force: true });
          const model = ctx.model;
          const snapshot = model ? cache.get(modelKey(model)) : undefined;
          ctx.ui.notify(snapshot ? formatUsageStatusLine(snapshot, loadConfig(ctx.cwd).config, statusCtx.ui.theme) ?? "Usage unavailable" : "Usage refresh failed", "info");
          return;
        }
        await apply(statusCtx);
        const model = ctx.model;
        const snapshot = model ? cache.get(modelKey(model)) : undefined;
        ctx.ui.notify(snapshot ? formatUsageStatusLine(snapshot, loadConfig(ctx.cwd).config, statusCtx.ui.theme) ?? "Usage unavailable" : "Usage unavailable", "info");
      },
    });
  }

  async function apply(ctx: StatusContext, options: { force?: boolean } = {}): Promise<void> {
    const id = ++applyId;
    latestCtx = ctx;
    const { config } = loadConfig(ctx.cwd ?? process.cwd());
    const model = ctx.model;

    if (!config.enabled || !decideVisibility(config, model) || !model) {
      stopTimer();
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }

    const key = modelKey(model);
    const cached = cache.get(key);
    if (cached) {
      publish(ctx, cached, config);
    }

    const fresh = cached && Date.now() - cached.fetchedAt < config.refreshIntervalMs;
    if (!options.force && fresh) {
      ensureTimer(ctx, config.refreshIntervalMs);
      return;
    }

    const url = buildUsageUrl(config, model);
    const apiKey = await resolveApiKey(config, model, ctx.modelRegistry);
    if (!url || !apiKey) {
      stopTimer();
      ctx.ui.setStatus(STATUS_KEY, neutral("Usage credentials unavailable", ctx.ui.theme));
      return;
    }

    let pending = inFlight.get(key);
    if (!pending || options.force) {
      pending = fetchUsageSnapshot({
        url,
        apiKey,
        timeoutMs: config.timeoutMs,
        signal: ctx.signal,
      });
      inFlight.set(key, pending);
      void pending.finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
    }

    const result = await pending;
    if (id !== applyId) return;

    if (result.ok) {
      cache.set(key, result.snapshot);
      publish(ctx, result.snapshot, config);
      ensureTimer(ctx, config.refreshIntervalMs);
      return;
    }

    if (result.kind === "aborted") return;

    if (result.kind === "auth") {
      stopTimer();
      ctx.ui.setStatus(STATUS_KEY, neutral("Usage auth failed", ctx.ui.theme));
      return;
    }

    if (cached) {
      const text = formatUsageStatusLine(cached, config, ctx.ui.theme);
      ctx.ui.setStatus(
        STATUS_KEY,
        text ? `${text}${neutral(" (refresh failed)", ctx.ui.theme)}` : neutral("Usage refresh failed", ctx.ui.theme),
      );
      ensureTimer(ctx, config.refreshIntervalMs);
      return;
    }

    ctx.ui.setStatus(STATUS_KEY, neutral("Usage refresh failed", ctx.ui.theme));
    ensureTimer(ctx, config.refreshIntervalMs);
  }

  function publish(ctx: StatusContext, snapshot: UsageSnapshot, config: UsageConfig): void {
    const text = formatUsageStatusLine(snapshot, config, ctx.ui.theme);
    ctx.ui.setStatus(STATUS_KEY, text);
  }

  function ensureTimer(ctx: StatusContext, delayMs: number): void {
    if (timer !== undefined && timerDelay === delayMs) return;
    stopTimer();
    timer = setInterval(() => {
      if (latestCtx) void apply(latestCtx);
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    timerDelay = delayMs;
  }

  function stopTimer(): void {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
    timerDelay = undefined;
  }
}

function modelKey(model: { provider?: string; id?: string }): string {
  return `${model.provider ?? ""}\u0000${model.id ?? ""}`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function firstDefined(project: Record<string, unknown>, global: Record<string, unknown>, path: string[]): unknown {
  const projectValue = valueAtPath(project, path);
  if (projectValue !== undefined) return projectValue;
  return valueAtPath(global, path);
}

function valueAtPath(record: Record<string, unknown>, path: string[]): unknown {
  let current: unknown = record;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  const trimmed = stringValue(value);
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim())
    : [];
}

function isBarStyle(value: string | undefined): value is BarStyleName {
  return (
    value === "blocks" ||
    value === "thin" ||
    value === "ascii" ||
    value === "dots" ||
    value === "squares" ||
    value === "braille" ||
    value === "custom"
  );
}

function isWidgetMode(value: string | undefined): value is WidgetMode {
  return value === "percent" || value === "bar" || value === "bar-percent" || value === "hidden";
}

function isResetMode(value: string | undefined): value is ResetMode {
  return value === "countdown" || value === "clock" || value === "both" || value === "hidden";
}

function isColorScheme(value: string | undefined): value is ColorConfig["scheme"] {
  return value === "none" || value === "traffic" || value === "cyan" || value === "green" || value === "mono";
}

function isColorTarget(value: string | undefined): value is ColorConfig["target"] {
  return value === "value" || value === "widget" || value === "bar" || value === "percent" || value === "none";
}

function firstGlyph(value: string): string | undefined {
  return Array.from(value)[0];
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export const __testing = {
  buildUsageUrl,
  parseUnifiedUsageResponse,
  formatUsageStatusLine,
  decideVisibility,
  normalizeConfig,
  fetchUsageSnapshot,
  DEFAULT_CONFIG,
};
