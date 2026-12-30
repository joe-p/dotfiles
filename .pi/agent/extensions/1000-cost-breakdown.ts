/**
 * Cost Breakdown Status Extension
 *
 * Shows the parent session's own cost plus the total cost including all
 * subagents recorded via `pi.appendUsage({ kind: "subagent", ... })`.
 *
 * Pi's built-in footer cost already includes appended usage entries, so the
 * footer's `$total` is the full total; this status line adds the split between
 * the session itself and its subagents.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

interface CostTotals {
  own: number;
  subagents: number;
  total: number;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function usageCost(raw: unknown): number {
  if (!raw || typeof raw !== "object") return 0;
  const usage = raw as Record<string, unknown>;
  const rawCost = usage.cost;
  if (!rawCost || typeof rawCost !== "object") return 0;
  const cost = rawCost as Record<string, unknown>;
  const total = finiteNumber(cost.total);
  if (total > 0) return total;
  return (
    finiteNumber(cost.input) +
    finiteNumber(cost.output) +
    finiteNumber(cost.cacheRead) +
    finiteNumber(cost.cacheWrite)
  );
}

function isSubagentUsage(entry: Record<string, unknown>): boolean {
  const kind = entry.kind;
  return (
    typeof kind === "string" && kind.toLowerCase().includes("subagent")
  );
}

function computeCostTotals(ctx: ExtensionContext): CostTotals {
  let own = 0;
  let subagents = 0;

  for (const raw of ctx.sessionManager.getEntries() as unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;

    if (entry.type === "usage" && entry.usage) {
      const cost = usageCost(entry.usage);
      if (isSubagentUsage(entry)) subagents += cost;
      else own += cost;
      continue;
    }

    if (entry.type === "message") {
      const message = entry.message;
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      if (record.role === "assistant" && record.usage) {
        own += usageCost(record.usage);
      } else if (record.role === "toolResult" && record.usage) {
        own += usageCost(record.usage);
      }
      continue;
    }

    if (
      (entry.type === "compaction" || entry.type === "branch_summary") &&
      entry.usage
    ) {
      own += usageCost(entry.usage);
    }
  }

  return { own, subagents, total: own + subagents };
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

export default function (pi: ExtensionAPI) {
  let latestCtx: ExtensionContext | undefined;
  let unsubscribeCostChanged: (() => void) | undefined;

  const refresh = (ctx: ExtensionContext | undefined): void => {
    if (!ctx) return;
    try {
      const { own, subagents, total } = computeCostTotals(ctx);
      if (!(total > 0)) {
        ctx.ui.setStatus("cost", undefined);
        return;
      }
      const theme = ctx.ui.theme;
      let text: string;
      if (subagents > 0) {
        text =
          `${theme.fg("dim", "cost")} ${theme.fg("text", formatUsd(own))}` +
          ` ${theme.fg("dim", "+")} ${theme.fg("muted", `${formatUsd(subagents)} sub`)}` +
          ` ${theme.fg("dim", "=")} ${theme.fg("text", formatUsd(total))}`;
      } else {
        text = `${theme.fg("dim", "cost")} ${theme.fg("text", formatUsd(total))}`;
      }
      ctx.ui.setStatus("cost", text);
    } catch {
      // Never let status rendering break the session.
    }
  };

  const track = (ctx: ExtensionContext): void => {
    latestCtx = ctx;
    refresh(ctx);
  };

  pi.on("session_start", (_event, ctx) => track(ctx));
  pi.on("message_end", (_event, ctx) => track(ctx));
  pi.on("turn_end", (_event, ctx) => track(ctx));
  pi.on("tool_result", (_event, ctx) => track(ctx));
  pi.on("tool_execution_end", (_event, ctx) => track(ctx));

  unsubscribeCostChanged = pi.events.on("cost:changed", () => {
    refresh(latestCtx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    ctx.ui.setStatus("cost", undefined);
    latestCtx = undefined;
    unsubscribeCostChanged?.();
    unsubscribeCostChanged = undefined;
  });
}
