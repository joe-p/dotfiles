/**
 * Tokens Per Second (TPS) Widget Extension
 *
 * Shows `tps | model | effort` right-aligned on the custom footer's info line.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { setFooterInfoRight } from "./lib/footer-state";

export default function (pi: ExtensionAPI) {
  let lastTps = 0;
  let isActive = false;
  let startTime = 0;
  let charCount = 0;

  function render(ctx: ExtensionContext, tps: number) {
    const theme = ctx.ui.theme;
    const model = ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}`
      : "no-model";
    const lastSlash = model.lastIndexOf("/");
    const modelPrefix = lastSlash >= 0 ? model.slice(0, lastSlash + 1) : "";
    const modelLeaf = lastSlash >= 0 ? model.slice(lastSlash + 1) : model;
    const modelText =
      `${modelPrefix ? theme.fg("dim", modelPrefix) : ""}` +
      `${theme.fg("text", modelLeaf)}`;
    const effort = ctx.thinkingLevel ?? "off";
    const text =
      `${theme.fg("dim", `${tps} tok/s`)}` +
      ` ${theme.fg("dim", "|")} ${modelText}` +
      ` ${theme.fg("dim", "|")} ${theme.style(effort, { fg: "text", bold: true })}`;
    setFooterInfoRight(text);
    // Clear the old status keys in case this extension was hot-reloaded.
    ctx.ui.setStatus("0-tps", undefined);
    ctx.ui.setStatus("tps", undefined);
  }

  function updateStatus(ctx: ExtensionContext) {
    const elapsed = (Date.now() - startTime) / 1000;
    if (elapsed < 0.05) return;

    const tokens = isActive ? Math.floor(charCount / 4) : lastTps;
    const tps = isActive ? Math.round(tokens / elapsed) : lastTps;
    render(ctx, tps);
  }

  pi.on("session_start", (_event, ctx) => {
    render(ctx, lastTps);
  });

  pi.on("model_select", (_event, ctx) => {
    render(ctx, lastTps);
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    render(ctx, lastTps);
  });

  pi.on("message_start", async (event) => {
    if (event.message.role !== "assistant") return;
    isActive = true;
    startTime = Date.now();
    charCount = 0;
  });

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant" || !isActive) return;

    isActive = false;
    const msg = event.message;
    const elapsed = (Date.now() - startTime) / 1000;

    if (msg.usage && msg.usage.output > 0 && elapsed > 0) {
      lastTps = Math.round(msg.usage.output / elapsed);
      updateStatus(ctx);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    isActive = false;
    lastTps = 0;
    setFooterInfoRight(undefined);
    ctx.ui.setStatus("0-tps", undefined);
    ctx.ui.setStatus("tps", undefined);
  });
}
