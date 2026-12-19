/**
 * Subagent Cost Status Extension
 *
 * Keeps Pi's built-in footer (which shows parent-session cost) and adds a
 * separate footer status line with subagent-inclusive totals:
 *
 *   subagents $0.0123 · total $0.0573
 *
 * The numbers come from pi-subagents' public in-process RPC `cost` method,
 * which mirrors `/subagent-cost` (parent + child usage). A leading `≥` marks
 * totals that are a lower bound because some async child metadata is missing.
 */

import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "subagent-cost";

const RPC_VERSION = 1;
const RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
const RPC_READY_EVENT = "subagents:rpc:v1:ready";
const RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";
const RPC_TIMEOUT_MS = 5000;
const REFRESH_DELAY_MS = 200;

const SUBAGENT_LIFECYCLE_EVENT = "task:subagent:lifecycle";
const SUBAGENT_FOREGROUND_COMPLETE_EVENT = "subagent:foreground-complete";
const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

interface SubagentCostReport {
  childTotal: Usage;
  total: Usage;
  unresolvedAsyncChildren: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function readUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  return {
    input: nonNegativeNumber(value.input),
    output: nonNegativeNumber(value.output),
    cacheRead: nonNegativeNumber(value.cacheRead),
    cacheWrite: nonNegativeNumber(value.cacheWrite),
    cost: nonNegativeNumber(value.cost),
    turns: nonNegativeNumber(value.turns),
  };
}

function hasUsage(usage: Usage): boolean {
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.cost > 0 ||
    usage.turns > 0
  );
}

function parseReport(value: unknown): SubagentCostReport | undefined {
  if (!isRecord(value)) return undefined;
  const childTotal = readUsage(value.childTotal);
  const total = readUsage(value.total);
  if (!childTotal || !total) return undefined;
  return {
    childTotal,
    total,
    unresolvedAsyncChildren: Math.max(
      0,
      Math.floor(nonNegativeNumber(value.unresolvedAsyncChildren)),
    ),
  };
}

function formatCost(cost: number): string {
  return `$${cost.toFixed(4)}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnrefable = timer as ReturnType<typeof setTimeout> & {
    unref?: () => void;
  };
  maybeUnrefable.unref?.();
}

export default function (pi: ExtensionAPI) {
  let currentCtx: ExtensionContext | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let pendingRefresh = false;

  function sessionIdOf(ctx: ExtensionContext): string | undefined {
    try {
      return ctx.sessionManager.getSessionId();
    } catch {
      return undefined;
    }
  }

  function requestCostReport(): Promise<SubagentCostReport | undefined> {
    return new Promise((resolve) => {
      const requestId = randomUUID();
      let settled = false;
      let unsubscribe = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (report?: SubagentCostReport) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        unsubscribe();
        resolve(report);
      };

      unsubscribe = pi.events.on(`${RPC_REPLY_PREFIX}${requestId}`, (raw) => {
        if (!isRecord(raw) || raw.requestId !== requestId) return;
        if (raw.success !== true) {
          finish(undefined);
          return;
        }
        finish(parseReport(raw.data));
      });

      timer = setTimeout(() => finish(undefined), RPC_TIMEOUT_MS);
      unrefTimer(timer);

      pi.events.emit(RPC_REQUEST_EVENT, {
        version: RPC_VERSION,
        requestId,
        method: "cost",
        params: {},
      });
    });
  }

  function renderReport(ctx: ExtensionContext, report: SubagentCostReport) {
    if (ctx !== currentCtx) return;

    const unresolved = report.unresolvedAsyncChildren > 0;
    if (!hasUsage(report.childTotal) && !unresolved) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }

    const theme = ctx.ui.theme;
    const prefix = unresolved ? "≥" : "";
    const text = [
      theme.fg("dim", "subagents "),
      theme.fg("text", `${prefix}${formatCost(report.childTotal.cost)}`),
      theme.fg("dim", " · total "),
      theme.fg("text", `${prefix}${formatCost(report.total.cost)}`),
    ].join("");

    ctx.ui.setStatus(STATUS_KEY, text);
  }

  function requestRefreshNow() {
    if (inFlight) {
      pendingRefresh = true;
      return;
    }

    const ctx = currentCtx;
    if (!ctx || !ctx.hasUI) return;

    const sessionId = sessionIdOf(ctx);
    inFlight = true;

    void (async () => {
      try {
        const report = await requestCostReport();
        if (report && ctx === currentCtx && sessionId === sessionIdOf(ctx)) {
          renderReport(ctx, report);
        }
      } finally {
        inFlight = false;
        if (pendingRefresh) {
          pendingRefresh = false;
          scheduleRefresh();
        }
      }
    })();
  }

  function scheduleRefresh(delay = REFRESH_DELAY_MS) {
    if (!currentCtx?.hasUI) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      requestRefreshNow();
    }, delay);
    unrefTimer(debounceTimer);
  }

  function reset() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    pendingRefresh = false;
  }

  pi.on("session_start", (_event, ctx) => {
    reset();
    currentCtx = ctx;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    scheduleRefresh();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx !== currentCtx) return;
    reset();
    try {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    } catch {
      // The context can be stale during shutdown; the footer is going away anyway.
    }
    currentCtx = undefined;
  });

  pi.on("agent_settled", () => scheduleRefresh());
  pi.on("turn_end", () => scheduleRefresh());
  pi.on("session_tree", () => scheduleRefresh());
  pi.on("session_compact", () => scheduleRefresh());

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") {
      scheduleRefresh();
    }
  });

  pi.on("tool_execution_end", (event) => {
    if (
      event.toolName === "subagent" ||
      event.toolName === "bg_wait" ||
      event.toolName.includes("subagent") ||
      event.toolName.endsWith("_wait")
    ) {
      scheduleRefresh();
    }
  });

  pi.events.on(RPC_READY_EVENT, () => scheduleRefresh());

  pi.events.on(SUBAGENT_LIFECYCLE_EVENT, (raw) => {
    if (isRecord(raw) && raw.status === "started") return;
    scheduleRefresh();
  });

  pi.events.on(SUBAGENT_FOREGROUND_COMPLETE_EVENT, () => scheduleRefresh());
  pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, () => scheduleRefresh());
}
