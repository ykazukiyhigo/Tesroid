import type { AppState, SignalQualityLevel } from "../../state/index.js";
import { el } from "../dom.js";

function signalBarsActiveCount(level: SignalQualityLevel): number {
  switch (level) {
    case "good":
      return 4;
    case "degraded":
      return 2;
    case "stall":
    case "reconnecting":
      return 1;
    case "disconnected":
      return 0;
  }
}

function formatSignalText(state: AppState): string {
  if (state.wsStatus === "DISCONNECTED" || state.wsStatus === "TERMINAL_CLOSED") {
    return "切断";
  }
  if (state.wsStatus === "CONNECTING" || state.hud.rttMs === null) {
    return "接続中";
  }
  return `${Math.round(state.hud.rttMs)}ms`;
}

export interface SignalBadgeHandle {
  readonly element: HTMLElement;
  update(state: AppState, targetFps: number): void;
}

export function createSignalBadge(
  doc: Document,
  state: AppState,
  targetFps: number,
): SignalBadgeHandle {
  const barEls: HTMLElement[] = [];
  const bars = el(doc, "span", { className: "signal-bars" });
  for (let i = 1; i <= 4; i += 1) {
    const bar = el(doc, "span", { className: `signal-bar signal-bar--${i}` });
    barEls.push(bar);
    bars.appendChild(bar);
  }

  const dotEl = el(doc, "span", { className: "status-dot" });
  const rttTextEl = el(doc, "span", {
    className: "hud-rtt-text",
    attrs: { "data-testid": "hud-rtt-text" },
  });
  const fpsBadgeEl = el(doc, "span", {
    className: "hud-fps-badge",
    attrs: { "data-testid": "hud-fps-badge" },
  });
  const routeEl = el(doc, "span", {
    className: "hud-route-badge is-hidden",
    attrs: { "data-testid": "hud-route-badge" },
  });

  const root = el(
    doc,
    "span",
    {
      className: "hud-badge hud-rtt-badge",
      attrs: { "data-testid": "hud-rtt-badge" },
    },
    [el(doc, "span", { className: "hud-rtt-row" }, [bars, dotEl, rttTextEl, routeEl]), fpsBadgeEl],
  );

  const update = (nextState: AppState, nextTargetFps: number): void => {
    const level = nextState.hud.signalLevel;
    const activeBars = signalBarsActiveCount(level);
    const nextRootClass = `hud-badge hud-rtt-badge signal--${level}`;
    if (root.className !== nextRootClass) {
      root.className = nextRootClass;
    }
    if (root.getAttribute("data-signal") !== level) {
      root.setAttribute("data-signal", level);
    }

    for (let i = 0; i < barEls.length; i += 1) {
      const bar = barEls[i];
      if (bar === undefined) {
        continue;
      }
      const nextBarClass =
        i + 1 <= activeBars
          ? `signal-bar signal-bar--${i + 1} is-active`
          : `signal-bar signal-bar--${i + 1}`;
      if (bar.className !== nextBarClass) {
        bar.className = nextBarClass;
      }
    }

    const nextDotClass = level === "good" ? "status-dot pulse" : "status-dot";
    if (dotEl.className !== nextDotClass) {
      dotEl.className = nextDotClass;
    }

    const nextRttText = formatSignalText(nextState);
    if (rttTextEl.textContent !== nextRttText) {
      rttTextEl.textContent = nextRttText;
    }

    const fpsText = nextState.hud.isStaticScreen
      ? "静止中"
      : `${Math.round(nextState.hud.renderedFps)} FPS`;
    const fpsHealthy = nextState.hud.renderedFps >= nextTargetFps * 0.8;
    const nextFpsClass = nextState.hud.isStaticScreen
      ? "hud-fps-badge"
      : fpsHealthy
        ? "hud-fps-badge fps--ok"
        : "hud-fps-badge fps--warn";
    if (fpsBadgeEl.className !== nextFpsClass) {
      fpsBadgeEl.className = nextFpsClass;
    }
    if (fpsBadgeEl.textContent !== fpsText) {
      fpsBadgeEl.textContent = fpsText;
    }

    const route = nextState.transportRoute;
    const nextRouteClass =
      route === null
        ? "hud-route-badge is-hidden"
        : `hud-route-badge route--${route.toLowerCase()}`;
    if (routeEl.className !== nextRouteClass) {
      routeEl.className = nextRouteClass;
    }
    const nextRouteText = route ?? "";
    if (routeEl.textContent !== nextRouteText) {
      routeEl.textContent = nextRouteText;
    }
  };

  update(state, targetFps);
  return { element: root, update };
}

export function buildSignalBadge(doc: Document, state: AppState, targetFps: number): HTMLElement {
  return createSignalBadge(doc, state, targetFps).element;
}
