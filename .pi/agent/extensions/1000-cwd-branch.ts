/**
 * CWD / Git Branch Widget Extension
 *
 * Shows the current working directory and git branch in a widget below the
 * editor.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { setFooterInfoLeft } from "./lib/footer-state";

async function resolveBranch(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  try {
    const branch = await pi.exec("git", ["branch", "--show-current"], {
      cwd: ctx.cwd,
      timeout: 5000,
    });
    if (branch.code === 0) {
      const name = branch.stdout.trim();
      if (name) return name;
    }

    const head = await pi.exec("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ctx.cwd,
      timeout: 5000,
    });
    if (head.code === 0) {
      const short = head.stdout.trim();
      if (short) return short;
    }
  } catch {
    // Not a git repository or git is unavailable.
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  let latestCtx: ExtensionContext | undefined;
  let requestId = 0;

  const render = (ctx: ExtensionContext, branch: string | undefined): void => {
    const theme = ctx.ui.theme;
    const parts = [theme.fg("dim", ctx.cwd)];
    if (branch) parts.push(theme.fg("muted", branch));
    const text = parts.join(theme.fg("dim", " | "));
    setFooterInfoLeft(text);
  };

  const refresh = async (
    ctx: ExtensionContext,
    options: { immediate?: boolean } = {},
  ): Promise<void> => {
    latestCtx = ctx;
    const currentRequest = ++requestId;
    if (options.immediate) render(ctx, undefined);
    const branch = await resolveBranch(pi, ctx);
    if (currentRequest !== requestId || latestCtx !== ctx) return;
    render(ctx, branch);
  };

  pi.on("session_start", (_event, ctx) => {
    void refresh(ctx, { immediate: true });
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (event.toolName === "bash") {
      await refresh(ctx);
    }
  });

  pi.on("session_shutdown", (_event, _ctx) => {
    requestId++;
    latestCtx = undefined;
    setFooterInfoLeft(undefined);
  });
}
