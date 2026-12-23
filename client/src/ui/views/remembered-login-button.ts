import type { AppStore } from "../../state/index.js";
import { touchButton } from "../dom.js";

// Spec: docs/specs/12-webrtc-transport.md#2.10 — shown only when the signaling Worker served the page.
export function rememberedLoginButton(doc: Document, store: AppStore): HTMLButtonElement | null {
  if (!store.canLoginWithoutPin()) return null;
  return touchButton(
    doc,
    "PIN なしで接続",
    () => {
      store.loginRememberedDevice();
    },
    { className: "pin-submit-secondary", attrs: { "data-action": "login-remembered" } },
  );
}
