import { AUTH_SECURITY_CONSTANTS, isValidPin } from "@tesroid/shared";
import type { AppRoute, AppState, AppStore } from "../../state/index.js";
import { el, getDoc, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { showToast } from "../toast-view.js";
import { rememberedLoginButton } from "./remembered-login-button.js";

export class PinAndStatusViews {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private pinBuffer = "";
  private menuOpen = false;
  private localError: string | null = null;
  private lastRoute: AppRoute | null = null;

  // Spec: docs/specs/01-auth-security.md#2.2
  constructor(store: AppStore) {
    this.store = store;
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  mount(container: HTMLElement): void {
    this.container = container;
    this.render(this.store.getState());
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.container = null;
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    if (
      state.route === "STREAMING" ||
      state.route === "SETUP" ||
      state.route === "LEGACY_MIGRATION" ||
      state.route === "RESTARTING"
    ) {
      if (this.lastRoute !== state.route) {
        this.pinBuffer = "";
        this.menuOpen = false;
        this.localError = null;
      }
      this.lastRoute = state.route;
      this.container.replaceChildren();
      this.container.className = "";
      return;
    }

    if (this.lastRoute !== state.route && state.route === "PIN") {
      this.pinBuffer = "";
      this.localError = null;
    }
    this.lastRoute = state.route;

    const doc = getDoc(this.container);
    this.container.className =
      state.route === "PIN" ? "screen-shell screen-shell--pin" : "screen-shell";

    switch (state.route) {
      case "CONNECTING":
        this.container.replaceChildren(
          el(
            doc,
            "section",
            { className: "screen-card status-card", attrs: { "data-testid": "route-connecting" } },
            [
              el(doc, "div", { className: "spinner" }),
              el(doc, "h2", { text: "接続中..." }),
              el(doc, "p", { text: "Tesroid サーバーへ接続しています。" }),
            ],
          ),
        );
        return;

      case "CONNECTION_ERROR":
        this.container.replaceChildren(
          el(
            doc,
            "section",
            {
              className: "screen-card status-card",
              attrs: { "data-testid": "route-connection-error" },
            },
            [
              svgSpan(doc, ICONS.alertLarge),
              el(doc, "h2", { text: "接続エラー" }),
              el(doc, "p", {
                text: "サーバーに接続できません（ロックアウト停止中または起動中の可能性があります）。",
              }),
              ...(state.errorBanner !== null
                ? [el(doc, "div", { className: "error-banner", text: state.errorBanner })]
                : []),
              el(doc, "div", { className: "row-actions" }, [
                touchButton(
                  doc,
                  "再試行",
                  () => {
                    void this.store.bootstrap();
                  },
                  { className: "btn btn--primary", attrs: { "data-action": "retry-bootstrap" } },
                ),
              ]),
            ],
          ),
        );
        return;

      case "LOCKED":
        this.container.replaceChildren(
          el(
            doc,
            "section",
            { className: "screen-card lockout-card", attrs: { "data-testid": "route-locked" } },
            [
              svgSpan(doc, ICONS.alertLarge),
              el(doc, "h2", { className: "lockout-title", text: "セキュリティロックアウト" }),
              el(doc, "p", {
                text: "PIN 認証の連続失敗回数が上限（10 回）に達したため、ブルートフォース攻撃保護のためサーバーが停止しました。",
              }),
              el(doc, "div", { className: "lockout-steps" }, [
                el(doc, "div", {
                  className: "lockout-steps__heading",
                  text: "解除手順（管理者向け）",
                }),
                el(doc, "ol", {}, [
                  el(doc, "li", {}, [
                    "サーバー永続ボリューム内の ",
                    el(doc, "code", { text: "lockout.json" }),
                    " を削除してください。",
                  ]),
                  el(doc, "li", {}, [
                    el(doc, "code", { text: "docker compose restart" }),
                    " 等でコンテナを再起動してください。",
                  ]),
                ]),
              ]),
              ...(state.errorBanner !== null
                ? [el(doc, "div", { className: "error-banner", text: state.errorBanner })]
                : []),
            ],
          ),
        );
        return;

      case "SUPERSEDED_4000":
        this.container.replaceChildren(
          el(
            doc,
            "section",
            {
              className: "screen-card status-card",
              attrs: { "data-testid": "route-superseded-4000" },
            },
            [
              svgSpan(doc, ICONS.monitor),
              el(doc, "h2", { text: "接続が引き継がれました" }),
              el(doc, "p", {
                text: "新しい接続（別タブまたは再接続）に引き継がれました。自動再接続は停止しています。",
              }),
              el(doc, "div", { className: "row-actions" }, [
                touchButton(
                  doc,
                  "再接続する",
                  () => {
                    this.store.reconnectFromSuperseded();
                  },
                  {
                    className: "btn btn--primary",
                    attrs: { "data-action": "reconnect-superseded" },
                  },
                ),
                touchButton(
                  doc,
                  "PIN 画面へ戻る",
                  () => {
                    this.store.returnToPin();
                  },
                  { className: "btn btn--secondary", attrs: { "data-action": "return-to-pin" } },
                ),
              ]),
            ],
          ),
        );
        return;

      case "CONFLICT_4009":
        this.container.replaceChildren(
          el(
            doc,
            "section",
            {
              className: "screen-card status-card",
              attrs: { "data-testid": "route-conflict-4009" },
            },
            [
              svgSpan(doc, ICONS.alertLarge),
              el(doc, "h2", { text: "セッション競合エラー" }),
              el(doc, "p", {
                text:
                  state.lastCloseReason ??
                  "他の端末または新しいプライマリセッションが接続されたため、この接続は終了しました。",
              }),
              el(doc, "div", { className: "row-actions" }, [
                touchButton(
                  doc,
                  "PIN 画面へ戻る",
                  () => {
                    this.store.returnToPin();
                  },
                  { className: "btn btn--primary", attrs: { "data-action": "return-to-pin" } },
                ),
              ]),
            ],
          ),
        );
        return;

      case "PIN":
        this.renderPinScreen(doc, state);
        return;
    }
  }

  private renderPinScreen(doc: Document, state: AppState): void {
    const shell = el(doc, "section", {
      className: "pin-screen",
      attrs: { "data-testid": "route-pin" },
    });

    // ヘッダー（ブランド表示・右上メニュー）
    const menuBtn = el(
      doc,
      "button",
      {
        className: this.menuOpen ? "pin-menu-btn is-open" : "pin-menu-btn",
        attrs: {
          type: "button",
          "aria-label": "メニュー",
          "data-action": "toggle-pin-menu",
        },
      },
      [svgSpan(doc, ICONS.settings)],
    );
    menuBtn.addEventListener("click", () => {
      this.menuOpen = !this.menuOpen;
      this.render(this.store.getState());
    });

    const header = el(doc, "header", { className: "pin-header" }, [
      el(doc, "div", { className: "pin-brand" }, [
        el(doc, "span", { className: "pin-brand-dot" }),
        el(doc, "span", { className: "pin-brand-title", text: "TESROID" }),
        el(doc, "span", { className: "pin-brand-sub", text: "v2 Browser" }),
      ]),
      menuBtn,
    ]);

    if (this.menuOpen) {
      const backdrop = el(doc, "div", { className: "pin-menu-backdrop" });
      backdrop.addEventListener("click", () => {
        this.menuOpen = false;
        this.render(this.store.getState());
      });
      shell.appendChild(backdrop);

      const pinReady = isValidPin(this.pinBuffer);
      const popover = el(
        doc,
        "div",
        { className: "pin-menu-popover", attrs: { "data-testid": "pin-menu-popover" } },
        [
          this.buildMenuItem(
            doc,
            "pin-menu-item pin-menu-item--rear",
            ICONS.monitor,
            "後席モニター（待ち受け）で接続",
            "前席の接続開始と同時に自動で視聴開始",
            "connect-rear-standby",
            () => {
              this.menuOpen = false;
              this.submitPin("SECONDARY");
            },
          ),
          // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-08) — 規定桁数未満の入口は視覚的に無効化しトーストで理由を表示する。
          this.buildMenuItem(
            doc,
            pinReady
              ? "pin-menu-item pin-menu-item--settings"
              : "pin-menu-item pin-menu-item--settings btn--disabled-look",
            ICONS.settings,
            "設定・管理コンソール",
            "PIN 入力後に設定・ログ画面を開く",
            "open-settings-from-pin",
            () => {
              if (!isValidPin(this.pinBuffer)) {
                showToast(doc, "設定コンソールは PIN を 4 桁以上入力してから開けます", "info");
                return;
              }
              this.menuOpen = false;
              this.store.openSettingsWithAuthCheck(this.pinBuffer);
            },
          ),
          this.buildMenuItem(
            doc,
            "pin-menu-item pin-menu-item--guide",
            ICONS.help,
            "使い方・オンボーディングガイド",
            "初期設定や基本操作・HUD の見方を確認",
            "open-guide-from-pin",
            () => {
              this.menuOpen = false;
              this.store.openModal({ kind: "onboarding_guide" });
            },
          ),
        ],
      );
      header.appendChild(popover);
    }

    shell.appendChild(header);

    // PIN 表示・残回数・エラー領域
    const isWarning =
      state.remainingPinAttempts < AUTH_SECURITY_CONSTANTS.warningRemainingThreshold;
    const statusArea = el(doc, "div", { className: "pin-status-area" }, [
      el(doc, "div", {
        className: this.pinBuffer.length > 0 ? "pin-display" : "pin-display pin-display--empty",
        text: this.pinBuffer.length > 0 ? "●".repeat(this.pinBuffer.length) : "PINを入力",
        attrs: { "data-testid": "pin-display" },
      }),
      el(doc, "div", { className: "pin-attempts-row" }, [
        el(doc, "span", { text: "残り試行可能回数:" }),
        el(doc, "span", {
          className: isWarning ? "attempts-badge attempts-badge--warn" : "attempts-badge",
          text: `${state.remainingPinAttempts} / ${AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures}`,
          attrs: { "data-testid": "pin-attempts" },
        }),
      ]),
    ]);

    const err = this.localError ?? state.errorBanner;
    if (err !== null) {
      statusArea.appendChild(
        el(doc, "div", {
          className: "error-banner",
          text: err,
          attrs: { "data-testid": "pin-error" },
        }),
      );
    }
    shell.appendChild(statusArea);

    // 3x4 タッチテンキー
    const keypad = el(doc, "div", {
      className: "keypad-grid",
      attrs: { "data-testid": "pin-keypad" },
    });
    const keys: readonly {
      readonly value: string;
      readonly label: string;
      readonly cls: string;
    }[] = [
      { value: "1", label: "1", cls: "keypad-btn" },
      { value: "2", label: "2", cls: "keypad-btn" },
      { value: "3", label: "3", cls: "keypad-btn" },
      { value: "4", label: "4", cls: "keypad-btn" },
      { value: "5", label: "5", cls: "keypad-btn" },
      { value: "6", label: "6", cls: "keypad-btn" },
      { value: "7", label: "7", cls: "keypad-btn" },
      { value: "8", label: "8", cls: "keypad-btn" },
      { value: "9", label: "9", cls: "keypad-btn" },
      { value: "クリア", label: "C", cls: "keypad-btn keypad-btn--clear" },
      { value: "0", label: "0", cls: "keypad-btn" },
      { value: "⌫", label: "⌫", cls: "keypad-btn keypad-btn--backspace" },
    ];
    for (const item of keys) {
      keypad.appendChild(
        touchButton(
          doc,
          item.label,
          () => {
            this.handleKeypadPress(item.value);
          },
          { className: item.cls, attrs: { "data-pin-key": item.value } },
        ),
      );
    }
    shell.appendChild(keypad);

    // 接続開始ボタン
    const hasActiveSession = state.systemStatus?.hasActiveSession === true;
    const actions = el(doc, "div", {
      className: hasActiveSession ? "pin-submit-area pin-submit-area--dual" : "pin-submit-area",
    });
    if (hasActiveSession) {
      actions.appendChild(
        touchButton(
          doc,
          "メインとして接続",
          () => {
            this.submitPin("PRIMARY");
          },
          { className: "pin-submit-btn", attrs: { "data-action": "login-primary" } },
        ),
      );
      actions.appendChild(
        touchButton(
          doc,
          "セカンドディスプレイとして接続",
          () => {
            this.submitPin("SECONDARY");
          },
          { className: "pin-submit-secondary", attrs: { "data-action": "login-secondary" } },
        ),
      );
    } else {
      actions.appendChild(
        touchButton(
          doc,
          "ストリーミング接続開始 ➔",
          () => {
            this.submitPin("PRIMARY");
          },
          { className: "pin-submit-btn", attrs: { "data-action": "login-primary" } },
        ),
      );
    }
    const remembered = rememberedLoginButton(doc, this.store);
    if (remembered !== null) actions.appendChild(remembered);
    shell.appendChild(actions);

    this.container?.replaceChildren(shell);
  }

  private buildMenuItem(
    doc: Document,
    className: string,
    iconSvg: string,
    title: string,
    subtitle: string,
    action: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = el(
      doc,
      "button",
      {
        className,
        attrs: { type: "button", "data-action": action },
      },
      [
        svgSpan(doc, iconSvg, "pin-menu-item__icon"),
        el(doc, "span", { className: "pin-menu-item__body" }, [
          el(doc, "span", { className: "pin-menu-item__title", text: title }),
          el(doc, "span", { className: "pin-menu-item__sub", text: subtitle }),
        ]),
      ],
    );
    btn.addEventListener("click", onClick);
    return btn;
  }

  private handleKeypadPress(key: string): void {
    this.localError = null;
    if (key === "クリア") {
      this.pinBuffer = "";
    } else if (key === "⌫") {
      this.pinBuffer = this.pinBuffer.slice(0, -1);
    } else if (this.pinBuffer.length < 8) {
      this.pinBuffer += key;
    }
    this.render(this.store.getState());
  }

  private submitPin(mode: "PRIMARY" | "SECONDARY"): void {
    if (!isValidPin(this.pinBuffer)) {
      this.localError = "PIN は 4〜8 桁の半角数字で入力してください";
      this.render(this.store.getState());
      return;
    }
    this.localError = null;
    const pin = this.pinBuffer;
    if (mode === "PRIMARY") {
      void this.store.loginPrimaryPin(pin);
    } else {
      void this.store.loginSecondaryPin(pin);
    }
  }
}
