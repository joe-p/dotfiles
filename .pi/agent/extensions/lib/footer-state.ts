/**
 * Shared state for the custom footer.
 *
 * Data extensions update their own section; the footer extension renders all
 * active sections as lines in a single custom footer component.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const STATE_PROPERTY = "__piAgentCustomFooterState";

interface FooterLine {
  priority: number;
  text: string;
}

interface FooterState {
  infoLeft: string;
  infoRight: string;
  lines: Map<string, FooterLine>;
  requestRender?: () => void;
}

function getState(): FooterState {
  const holder = globalThis as unknown as {
    [STATE_PROPERTY]?: FooterState;
  };
  if (!holder[STATE_PROPERTY]) {
    holder[STATE_PROPERTY] = {
      infoLeft: "",
      infoRight: "",
      lines: new Map(),
    };
  }
  return holder[STATE_PROPERTY];
}

function notify(): void {
  getState().requestRender?.();
}

export function setFooterRenderRequest(
  requestRender: (() => void) | undefined,
): void {
  getState().requestRender = requestRender;
}

export function setFooterInfoLeft(text: string | undefined): void {
  getState().infoLeft = text ?? "";
  notify();
}

export function setFooterInfoRight(text: string | undefined): void {
  getState().infoRight = text ?? "";
  notify();
}

export function setFooterLine(
  key: string,
  priority: number,
  text: string | undefined,
): void {
  const state = getState();
  if (text === undefined) {
    state.lines.delete(key);
  } else {
    state.lines.set(key, { priority, text });
  }
  notify();
}

export function clearFooterLine(key: string): void {
  getState().lines.delete(key);
  notify();
}

function renderInfoLine(
  left: string,
  right: string,
  width: number,
): string | undefined {
  if (!left && !right) return undefined;
  if (!right) return truncateToWidth(left, width);
  if (!left) return truncateToWidth(right, width);

  const leftWidth = visibleWidth(left);
  const rightWidth = visibleWidth(right);
  if (leftWidth + 1 + rightWidth <= width) {
    return left + " ".repeat(width - leftWidth - rightWidth) + right;
  }

  const availableLeft = width - rightWidth - 1;
  if (availableLeft > 0) {
    const truncatedLeft = truncateToWidth(left, availableLeft, "...");
    const truncatedLeftWidth = visibleWidth(truncatedLeft);
    const gap = Math.max(1, width - truncatedLeftWidth - rightWidth);
    return truncatedLeft + " ".repeat(gap) + right;
  }

  return truncateToWidth(right, width);
}

export function renderFooterLines(width: number): string[] {
  const state = getState();
  const result: string[] = [];

  const infoLine = renderInfoLine(state.infoLeft, state.infoRight, width);
  if (infoLine !== undefined) result.push(infoLine);

  const entries = [...state.lines.entries()].sort(
    ([, a], [, b]) => a.priority - b.priority,
  );
  for (const [, entry] of entries) {
    if (entry.text) result.push(truncateToWidth(entry.text, width));
  }
  return result;
}
