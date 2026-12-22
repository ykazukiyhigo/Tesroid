import { describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("仕様 12 AC-21 経路の表示", () => {
  it("TURN / P2P を HUD の信号表示に出し、WebSocket 経路（null）では何も出さない", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    const badge = () => h.hudRoot.querySelector('[data-testid="hud-route-badge"]');

    await settle();
    expect(badge()?.className).toContain("is-hidden");
    expect(badge()?.textContent ?? "").toBe("");

    h.store.dispatch({ type: "SET_TRANSPORT_ROUTE", route: "TURN" });
    await settle();
    expect(badge()?.textContent).toBe("TURN");
    expect(badge()?.className).not.toContain("is-hidden");

    h.store.dispatch({ type: "SET_TRANSPORT_ROUTE", route: "P2P" });
    await settle();
    expect(badge()?.textContent).toBe("P2P");

    h.store.dispatch({ type: "SET_TRANSPORT_ROUTE", route: null });
    await settle();
    expect(badge()?.className).toContain("is-hidden");

    h.dispose();
  });
});
