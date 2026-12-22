import { addFavorite, DEFAULT_STREAM_SETTINGS, type FavoriteItem } from "@tesroid/shared";
import {
  type AppState,
  type AppStore,
  formatHudModeLabel,
  type HudDrawerState,
  hudModeBadgeModifier,
  isPrimaryAuthorityRole,
} from "../../state/index.js";
import { el, getDoc } from "../dom.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";
import { buildHudBarInner } from "./hud-bar-layout.js";
import { buildFavoritesDrawer } from "./hud-favorites-drawer.js";
import { buildKeyboardDrawer } from "./hud-keyboard-drawer.js";
import type { TelemetryClusterHandle } from "./hud-telemetry-cluster.js";
import { buildYouTubeSearchDrawer } from "./hud-youtube-form.js";

export class HudBarView {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private barSlotEl: HTMLElement | null = null;
  private drawerSlotEl: HTMLElement | null = null;
  private telemetryCluster: TelemetryClusterHandle | null = null;
  private lastBarKey: string | null = null;
  private lastTelemetryKey: string | null = null;
  private lastDrawerKey: string | null = null;
  private lastDrawer: HudDrawerState = "none";
  private keyboardDraft = "";
  private keyboardRevision = 0;
  private youtubeQueryDraft = "";
  private favoriteError: string | null = null;
  private readonly kernel: HudBarKernel;

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  constructor(store: AppStore) {
    this.store = store;
    this.kernel = {
      store,
      keyboardDraft: () => this.keyboardDraft,
      setKeyboardDraft: (value) => {
        this.keyboardDraft = value;
      },
      youtubeQueryDraft: () => this.youtubeQueryDraft,
      setYoutubeQueryDraft: (value) => {
        this.youtubeQueryDraft = value;
      },
      favoriteError: () => this.favoriteError,
      rerender: () => {
        this.keyboardRevision += 1;
        this.render(this.store.getState());
      },
      addCurrentPage: (state, favorites) => this.handleAddCurrentPage(state, favorites),
    };
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  mount(container: HTMLElement): void {
    this.container = container;
    this.resetDomRefs();
    this.render(this.store.getState());
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.resetDomRefs();
    this.container = null;
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    if (state.route !== "STREAMING") {
      this.lastDrawer = "none";
      this.favoriteError = null;
      if (this.barSlotEl !== null || this.drawerSlotEl !== null) {
        this.container.replaceChildren();
        this.resetDomRefs();
      }
      this.container.className = "hud-bar is-hidden";
      return;
    }

    const doc = getDoc(this.container);
    if (state.hud.drawer !== "favorites") {
      this.favoriteError = null;
    }

    const nextContainerClass = state.hud.dimmed ? "hud-bar hud-bar--dimmed" : "hud-bar";
    if (this.container.className !== nextContainerClass) {
      this.container.className = nextContainerClass;
    }

    if (this.barSlotEl === null || this.drawerSlotEl === null) {
      this.barSlotEl = el(doc, "div", { className: "hud-bar-slot" });
      this.drawerSlotEl = el(doc, "div", { className: "hud-drawer-slot" });
      this.container.replaceChildren(this.barSlotEl, this.drawerSlotEl);
    }

    const isStandby = state.role === "SECONDARY_STANDBY";
    const isPrimary = isPrimaryAuthorityRole(state.role);
    const settings = state.settings;
    const targetFps = settings?.stream.fps ?? DEFAULT_STREAM_SETTINGS.fps;
    const currentBitrate = settings?.stream.videoBitrate ?? DEFAULT_STREAM_SETTINGS.videoBitrate;
    const targetBufferMs =
      settings?.stream.targetBufferMs ?? DEFAULT_STREAM_SETTINGS.targetBufferMs;

    // 構造要素のみ変化時に再構築し、1 秒周期のテレメトリ更新で入力欄のフォーカスを失わせない。
    const barKey = [
      isStandby ? "1" : "0",
      isPrimary ? "1" : "0",
      settings === null ? "0" : "1",
      String(targetFps),
      String(currentBitrate),
      state.hud.drawer,
      state.hud.isYouTubePage ? "1" : "0",
    ].join("|");

    if (barKey !== this.lastBarKey) {
      const built = buildHudBarInner(
        doc,
        this.store,
        state,
        isStandby,
        isPrimary,
        targetFps,
        currentBitrate,
      );
      this.telemetryCluster = built.telemetryCluster;
      this.barSlotEl.replaceChildren(built.element);
      this.lastBarKey = barKey;
      this.lastTelemetryKey = null;
    }

    // テレメトリクラスタのみを差分パッチ更新し、DOM・SVG・リスナの毎秒再構築を防ぐ。
    const rttRounded = state.hud.rttMs === null ? "null" : String(Math.round(state.hud.rttMs));
    const fpsRounded = String(Math.round(state.hud.renderedFps));
    const modeLabel = formatHudModeLabel(state.hud);
    const modeMod = hudModeBadgeModifier(state.hud);
    const telemetryKey = [
      state.wsStatus,
      state.hud.signalLevel,
      rttRounded,
      modeLabel,
      modeMod,
      isPrimary ? "1" : "0",
      state.hud.isStaticScreen ? "1" : "0",
      fpsRounded,
      String(targetFps),
      String(targetBufferMs),
      state.transportRoute ?? "-",
    ].join("|");

    if (this.telemetryCluster !== null && telemetryKey !== this.lastTelemetryKey) {
      this.telemetryCluster.update(state, isPrimary, targetFps);
      this.lastTelemetryKey = telemetryKey;
    }

    // ドロワーは開閉・お気に入り変更・送信リセット時のみ再構築し、車載 OSK の点滅を防ぐ。
    const drawerKey = this.computeDrawerKey(state, isStandby);
    const kbJustOpened = state.hud.drawer === "keyboard" && this.lastDrawer !== "keyboard";
    const ytJustOpened =
      state.hud.drawer === "youtube_search" && this.lastDrawer !== "youtube_search";
    this.lastDrawer = state.hud.drawer;

    if (drawerKey !== this.lastDrawerKey) {
      const prevKbInput = this.drawerSlotEl.querySelector('[data-testid="virtual-keyboard-input"]');
      const hadKbFocus = prevKbInput !== null && doc.activeElement === prevKbInput;
      const prevYtInput = this.drawerSlotEl.querySelector('[data-testid="hud-youtube-input"]');
      const hadYtFocus = prevYtInput !== null && doc.activeElement === prevYtInput;

      if (state.hud.drawer === "keyboard") {
        const nextDrawer = buildKeyboardDrawer(this.kernel, doc, isStandby);
        this.drawerSlotEl.replaceChildren(nextDrawer);
        if (kbJustOpened || hadKbFocus) {
          const kbInput = nextDrawer.querySelector(
            '[data-testid="virtual-keyboard-input"]',
          ) as HTMLInputElement | null;
          kbInput?.focus();
        }
      } else if (state.hud.drawer === "youtube_search") {
        const nextDrawer = buildYouTubeSearchDrawer(this.kernel, doc, isStandby);
        this.drawerSlotEl.replaceChildren(nextDrawer);
        if (ytJustOpened || hadYtFocus) {
          const ytInput = nextDrawer.querySelector(
            '[data-testid="hud-youtube-input"]',
          ) as HTMLInputElement | null;
          ytInput?.focus();
        }
      } else if (state.hud.drawer === "favorites") {
        this.drawerSlotEl.replaceChildren(buildFavoritesDrawer(this.kernel, doc, state));
      } else {
        this.drawerSlotEl.replaceChildren();
      }
      this.lastDrawerKey = drawerKey;
    }
  }

  private resetDomRefs(): void {
    this.barSlotEl = null;
    this.drawerSlotEl = null;
    this.telemetryCluster = null;
    this.lastBarKey = null;
    this.lastTelemetryKey = null;
    this.lastDrawerKey = null;
  }

  private computeDrawerKey(state: AppState, isStandby: boolean): string {
    if (state.hud.drawer === "none") {
      return "none";
    }
    if (state.hud.drawer === "keyboard") {
      return `keyboard|${isStandby ? "1" : "0"}|${this.keyboardRevision}`;
    }
    if (state.hud.drawer === "youtube_search") {
      return `youtube_search|${isStandby ? "1" : "0"}`;
    }
    const favs = state.settings?.favorites ?? [];
    const favSig = favs.map((f) => `${f.id}:${f.title}:${f.url}:${f.isHome ? 1 : 0}`).join(",");
    return `favorites|${isStandby ? "1" : "0"}|${state.settings === null ? "0" : "1"}|${this.favoriteError ?? ""}|${favSig}`;
  }

  private async handleAddCurrentPage(
    _state: AppState,
    favorites: readonly FavoriteItem[],
  ): Promise<void> {
    const latest = this.store.getState();
    const url = latest.hud.currentUrl ?? "";
    const title = latest.hud.currentTitle?.trim() || url;
    const id = `fav-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const allowFileUrl = latest.systemStatus?.allowFileUrl === true;
    const result = addFavorite(favorites, { id, title, url }, { allowFileUrl });
    if (!result.ok) {
      this.favoriteError = result.message;
      this.toast(result.message, "error");
      this.render(this.store.getState());
      return;
    }
    this.favoriteError = null;
    const saved = await this.store.saveSettings({ favorites: result.value });
    if (!saved) {
      this.favoriteError = this.store.getState().errorBanner ?? "保存に失敗しました";
      this.toast(this.favoriteError, "error");
      this.render(this.store.getState());
      return;
    }
    this.toast("お気に入りに追加しました", "success");
  }

  private toast(message: string, kind: Parameters<typeof showToast>[2]): void {
    if (this.container === null) {
      return;
    }
    showToast(getDoc(this.container), message, kind);
  }
}
