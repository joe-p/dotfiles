/**
 * Custom Footer Extension
 *
 * Replaces Pi's built-in footer with a multi-line footer assembled from shared
 * footer state populated by the cwd/branch, TPS, usage breakdown, and
 * model-proxy usage extensions.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  renderFooterLines,
  setFooterRenderRequest,
} from "./lib/footer-state";

const LEGACY_WIDGET_KEYS = [
  "info-line",
  "cwd-branch",
  "tps",
  "usage",
  "breakdown",
  "model-proxy-usage",
];

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    for (const key of LEGACY_WIDGET_KEYS) {
      ctx.ui.setWidget(key, undefined);
    }
    ctx.ui.setFooter((tui) => {
      setFooterRenderRequest(() => tui.requestRender());
      return {
        render(width: number): string[] {
          return renderFooterLines(width);
        },
        invalidate(): void {},
      };
    });
  });

  pi.on("session_shutdown", (_event, ctx) => {
    setFooterRenderRequest(undefined);
    ctx.ui.setFooter(undefined);
  });
}
