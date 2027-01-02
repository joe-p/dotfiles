/**
 * Usage Breakdown Footer Extension
 *
 * Shows the parent session's own cost and token usage plus the totals
 * including all subagents recorded via
 * `pi.appendUsage({ kind: "subagent", ... })`.
 *
 * Pi's built-in footer already includes appended usage entries, so its totals
 * are the full totals; the footer's usage and breakdown lines add the split
 * between the session itself and its subagents. Token stats use Pi's footer
 * format: `↑input ↓output RcacheRead WcacheWrite CHcacheHit%`, prefixed by the
 * current context usage (`percent%/contextWindow`).
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  clearFooterLine,
  setFooterLine,
} from "./lib/footer-state";

interface UsageTotals {
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface BreakdownTotals {
  own: UsageTotals;
  subagents: UsageTotals;
  subagentCount: number;
  total: UsageTotals;
  latestOwnCacheHitRate: number | undefined;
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

function createUsageTotals(): UsageTotals {
  return { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addUsage(target: UsageTotals, raw: unknown): void {
  target.cost += usageCost(raw);
  if (!raw || typeof raw !== "object") return;
  const usage = raw as Record<string, unknown>;
  target.input += finiteNumber(usage.input);
  target.output += finiteNumber(usage.output);
  target.cacheRead += finiteNumber(usage.cacheRead);
  target.cacheWrite += finiteNumber(usage.cacheWrite);
}

function isSubagentUsage(entry: Record<string, unknown>): boolean {
  const kind = entry.kind;
  return (
    typeof kind === "string" && kind.toLowerCase().includes("subagent")
  );
}

function computeTotals(ctx: ExtensionContext): BreakdownTotals {
  const own = createUsageTotals();
  const subagents = createUsageTotals();
  const subagentNotes = new Set<string>();
  let fallbackSubagentCount = 0;
  let latestOwnCacheHitRate: number | undefined;

  for (const raw of ctx.sessionManager.getEntries() as unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;

    if (entry.type === "usage" && entry.usage) {
      if (isSubagentUsage(entry)) {
        addUsage(subagents, entry.usage);
        const note = typeof entry.note === "string" ? entry.note.trim() : "";
        if (note) {
          subagentNotes.add(note);
        } else {
          fallbackSubagentCount += 1;
        }
      } else {
        addUsage(own, entry.usage);
      }
      continue;
    }

    if (entry.type === "message") {
      const message = entry.message;
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      if (record.role === "assistant" && record.usage) {
        addUsage(own, record.usage);
        const usage = record.usage as Record<string, unknown>;
        const promptTokens =
          finiteNumber(usage.input) +
          finiteNumber(usage.cacheRead) +
          finiteNumber(usage.cacheWrite);
        latestOwnCacheHitRate =
          promptTokens > 0
            ? (finiteNumber(usage.cacheRead) / promptTokens) * 100
            : undefined;
      } else if (record.role === "toolResult" && record.usage) {
        addUsage(own, record.usage);
      }
      continue;
    }

    if (
      (entry.type === "compaction" || entry.type === "branch_summary") &&
      entry.usage
    ) {
      addUsage(own, entry.usage);
    }
  }

  return {
    own,
    subagents,
    subagentCount: subagentNotes.size + fallbackSubagentCount,
    total: {
      cost: own.cost + subagents.cost,
      input: own.input + subagents.input,
      output: own.output + subagents.output,
      cacheRead: own.cacheRead + subagents.cacheRead,
      cacheWrite: own.cacheWrite + subagents.cacheWrite,
    },
    latestOwnCacheHitRate,
  };
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function formatTokens(count: number): string {
  if (count < 1000) return `${Math.round(count)}`;
  if (count < 1e4) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1e6) return `${Math.round(count / 1000)}k`;
  if (count < 1e7) return `${(count / 1e6).toFixed(1)}M`;
  return `${Math.round(count / 1e6)}M`;
}

function formatTokenStats(
  usage: UsageTotals,
  cacheHitRate?: number,
): string {
  const parts: string[] = [];
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (
    (usage.cacheRead > 0 || usage.cacheWrite > 0) &&
    cacheHitRate !== undefined
  ) {
    parts.push(`CH${cacheHitRate.toFixed(1)}%`);
  }
  return parts.join(" ");
}

function totalTokens(usage: UsageTotals): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function formatContextUsage(ctx: ExtensionContext): string | undefined {
  const usage = ctx.getContextUsage();
  if (!usage || !(usage.contextWindow > 0)) return undefined;
  const percent = usage.percent;
  const percentText = percent === null ? "?" : `${percent.toFixed(1)}%`;
  const theme = ctx.ui.theme;
  const percentStyled =
    percent !== null && percent > 90
      ? theme.fg("error", percentText)
      : percent !== null && percent > 70
        ? theme.fg("warning", percentText)
        : theme.fg("text", percentText);
  const windowText = theme.fg(
    "dim",
    `/${formatTokens(usage.contextWindow)}`,
  );
  return `${percentStyled}${windowText}`;
}

export default function (pi: ExtensionAPI) {
  let latestCtx: ExtensionContext | undefined;
  let unsubscribeCostChanged: (() => void) | undefined;

  const refresh = (ctx: ExtensionContext | undefined): void => {
    if (!ctx) return;
    try {
      const {
        own,
        subagents,
        subagentCount,
        total,
        latestOwnCacheHitRate,
      } = computeTotals(ctx);
      const theme = ctx.ui.theme;
      const subagentLabel =
        subagentCount > 0
          ? ` ${theme.fg("dim", "(")}${theme.bold(
              `${subagentCount} subagent${subagentCount === 1 ? "" : "s"}`,
            )}${theme.fg("dim", ")")}`
          : "";

      let usageText: string | undefined;
      if (totalTokens(total) > 0) {
        const totalText = formatTokenStats(total, latestOwnCacheHitRate);
        const contextText = formatContextUsage(ctx);
        const contextPrefix = contextText
          ? `${contextText} ${theme.fg("dim", "|")} `
          : "";
        const ownText = formatTokenStats(own);
        if (totalTokens(subagents) > 0 && ownText) {
          usageText =
            `${contextPrefix}` +
            `${theme.fg("text", totalText)}` +
            ` ${theme.fg("dim", "=")} ${theme.fg("muted", ownText)}` +
            ` ${theme.fg("dim", "+")} ${theme.fg("muted", formatTokenStats(subagents))}` +
            subagentLabel;
        } else {
          usageText = `${contextPrefix}${theme.fg("text", totalText)}`;
        }
      }
      setFooterLine("usage", 30, usageText);

      let costText: string | undefined;
      if (total.cost > 0) {
        if (subagents.cost > 0) {
          costText =
            `${theme.fg("dim", "cost")} ${theme.fg("text", formatUsd(total.cost))}` +
            ` ${theme.fg("dim", "=")} ${theme.fg("muted", formatUsd(own.cost))}` +
            ` ${theme.fg("dim", "+")} ${theme.fg("muted", formatUsd(subagents.cost))}` +
            subagentLabel;
        } else {
          costText = `${theme.fg("dim", "cost")} ${theme.fg("text", formatUsd(total.cost))}`;
        }
      }
      setFooterLine("breakdown", 40, costText);

      // Clear the old status keys in case this extension was hot-reloaded.
      ctx.ui.setStatus("cost", undefined);
      ctx.ui.setStatus("1-tokens", undefined);
      ctx.ui.setStatus("tokens", undefined);
    } catch {
      // Never let footer rendering break the session.
    }
  };

  const track = (ctx: ExtensionContext): void => {
    latestCtx = ctx;
    refresh(ctx);
  };

  pi.on("session_start", (_event, ctx) => track(ctx));
  pi.on("message_end", (_event, ctx) => track(ctx));
  pi.on("turn_end", (_event, ctx) => track(ctx));
  pi.on("session_compact", (_event, ctx) => track(ctx));
  pi.on("tool_result", (_event, ctx) => track(ctx));
  pi.on("tool_execution_end", (_event, ctx) => track(ctx));

  unsubscribeCostChanged = pi.events.on("cost:changed", () => {
    refresh(latestCtx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    ctx.ui.setStatus("cost", undefined);
    ctx.ui.setStatus("1-tokens", undefined);
    ctx.ui.setStatus("tokens", undefined);
    clearFooterLine("usage");
    clearFooterLine("breakdown");
    latestCtx = undefined;
    unsubscribeCostChanged?.();
    unsubscribeCostChanged = undefined;
  });
}
