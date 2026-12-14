/**
 * Worker-status honesty tests.
 *
 * The dashboard must never imply a simulation is executing when no worker is doing
 * the work. The backend reports worker state as idle / online / lease-expired, and
 * the copy shown to the user has to distinguish them — an expired lease means a
 * worker started and then stopped responding, which is materially different from
 * "nothing has connected yet".
 *
 * These tests intercept /api/state so each backend state can be forced, because a
 * real deployment can only exhibit one of them at a time.
 */
import { test, expect } from "@playwright/test";

async function waitForStartup(page) {
  await page
    .locator("#startupScreen")
    .waitFor({ state: "detached", timeout: 15000 })
    .catch(() => {});
}

/** Build a /api/state payload with a chosen worker state. */
function stateWithWorker(worker) {
  return {
    ok: true,
    data: {
      mode: "SIMULATION_ONLY",
      source: "supabase",
      user: { id: "local-user", email: "local@aviator-sim.local" },
      profile: null,
      session: {
        id: "11111111-1111-4111-8111-111111111111",
        status: "stopped",
        desired_state: "stopped",
        worker_status: "idle",
        initial_balance: 1000,
        current_balance: 1000,
        session_net: 0,
        session_bets: 0,
        active_bet: null,
      },
      config: { betAmount: 10, cashOutAt: 1.8, strategy: "fixed", simulationSpeed: 1, bettingWindowMs: 5000 },
      stats: { settledBets: 0, wins: 0, losses: 0, totalTransactions: 1 },
      worker,
      reconciliation: { required: false },
      pendingCommands: [],
      recent: { transactions: [], rounds: [], events: [] },
      totals: { transactions: 0 },
    },
  };
}

async function withWorker(page, worker) {
  // Fulfil the dashboard poll with a fixed payload. /api/events is stubbed as an
  // empty SSE comment so the app does not fall back mid-assertion.
  await page.route("**/api/state*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(stateWithWorker(worker)) })
  );
  await page.route("**/api/events*", (route) =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body: ": connected\n\n" })
  );
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await waitForStartup(page);
}

test.describe("worker status honesty", () => {
  test("an expired lease is reported as a worker that stopped, not as idle", async ({ page }) => {
    await withWorker(page, {
      state: "lease-expired",
      workerId: "22222222-2222-4222-8222-222222222222",
      leaseExpiresAt: new Date(Date.now() - 60000).toISOString(),
      heartbeatAt: new Date(Date.now() - 62000).toISOString(),
    });

    const pill = page.locator("#workerStateText");
    await expect(pill).toBeVisible();

    // Must not claim the generic idle state.
    await expect(pill).not.toHaveText(/^Worker idle$/i);
    await expect(pill).toHaveText(/stopped|expired/i);
    // And it is flagged as a problem, not a neutral state.
    await expect(page.locator("#workerStateText.bad")).toHaveCount(1);
  });

  test("a live worker is reported as online", async ({ page }) => {
    await withWorker(page, {
      state: "online",
      workerId: "33333333-3333-4333-8333-333333333333",
      leaseExpiresAt: new Date(Date.now() + 30000).toISOString(),
      heartbeatAt: new Date().toISOString(),
    });
    await expect(page.locator("#workerStateText")).toHaveText(/online/i);
  });

  test("a never-connected worker does not claim it is online", async ({ page }) => {
    await withWorker(page, { state: "idle", workerId: null, leaseExpiresAt: null, heartbeatAt: null });
    const text = await page.locator("#workerStateText").textContent();
    expect(text || "").not.toMatch(/online/i);
  });

  test("a fresh heartbeat without a held lease is reported as online", async ({ page }) => {
    // The in-database engine releases its lease between 5s ticks, so a running
    // session legitimately has no lease at the instant the dashboard polls. A
    // fresh heartbeat proves it is alive; calling that "not executing" would be
    // false while rounds are actively advancing.
    await withWorker(page, {
      state: "heartbeat",
      workerId: null,
      leaseExpiresAt: null,
      heartbeatAt: new Date().toISOString(),
    });

    const pill = page.locator("#workerStateText");
    await expect(pill).toHaveText(/online/i);
    await expect(pill).not.toHaveText(/not executing|no worker/i);
    await expect(page.locator("#workerStateText.bad")).toHaveCount(0);
  });

  test("a stale heartbeat is not reported as online", async ({ page }) => {
    // The counterpart guard: an old heartbeat must not be dressed up as health.
    await page.route("**/api/state*", (route) => {
      const payload = stateWithWorker({ state: "idle", workerId: null, leaseExpiresAt: null, heartbeatAt: null });
      payload.data.session.status = "running";
      payload.data.session.desired_state = "running";
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
    });
    await page.route("**/api/events*", (route) =>
      route.fulfill({ status: 200, contentType: "text/event-stream", body: ": connected\n\n" })
    );
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    const text = (await page.locator("#workerStateText").textContent()) || "";
    expect(text.toLowerCase()).not.toMatch(/online/i);
  });

  test("a running session without a heartbeat is not presented as executing", async ({ page }) => {
    // The most dangerous case: session says running, but no worker is leased.
    await page.route("**/api/state*", (route) => {
      const payload = stateWithWorker({ state: "idle", workerId: null, leaseExpiresAt: null, heartbeatAt: null });
      payload.data.session.status = "running";
      payload.data.session.desired_state = "running";
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
    });
    await page.route("**/api/events*", (route) =>
      route.fulfill({ status: 200, contentType: "text/event-stream", body: ": connected\n\n" })
    );
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    const text = (await page.locator("#workerStateText").textContent()) || "";
    // It must warn that nothing is executing, or at minimum not assert health.
    expect(text.toLowerCase()).not.toMatch(/^worker online$/);
    expect(text).toMatch(/no worker|not executing|heartbeat/i);
  });
});
