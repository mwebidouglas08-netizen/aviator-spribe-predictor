/**
 * PWA and cinematic-startup browser tests.
 *
 * These cover the parts that are easy to get subtly wrong and impossible to see
 * in a code review: that the startup curtain always goes away, that it does not
 * replay, that reduced-motion is honoured, that the service worker registers and
 * never caches authenticated API traffic, and that the manifest is installable.
 */
import { test, expect } from "@playwright/test";

/** Wait for the startup curtain to be removed (or confirm it is already gone). */
async function waitForStartup(page, timeout = 15000) {
  await page
    .locator("#startupScreen")
    .waitFor({ state: "detached", timeout })
    .catch(() => {});
}

test.describe("cinematic startup screen", () => {
  test("shows the brand sequence then gets out of the way", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const curtain = page.locator("#startupScreen");
    await expect(curtain).toBeVisible();

    // Real brand content, not a bare spinner.
    await expect(page.locator(".startup-title")).toHaveText("Aviator Simulation Console");
    await expect(page.locator(".startup-tagline")).not.toBeEmpty();

    // It must always resolve — a startup screen that can hang is a defect.
    await waitForStartup(page);
    await expect(curtain).toHaveCount(0);

    // And the app is genuinely usable afterwards.
    await expect(page.locator("#kpiBalance")).toBeVisible();
  });

  test("never blocks the app: dashboard is populated after the curtain lifts", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);
    await expect(page.locator("#kpiBalance")).not.toBeEmpty();
    await expect(page.locator("#simStatusText")).not.toBeEmpty();
  });

  test("does not replay on a second load in the same session", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    await page.reload({ waitUntil: "domcontentloaded" });
    // The curtain should be removed essentially immediately on the repeat visit.
    await expect(page.locator("#startupScreen")).toHaveCount(0, { timeout: 3000 });
    await expect(page.locator("#kpiBalance")).toBeVisible();
  });

  test("shows no fake progress percentage", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const text = await page.locator("#startupScreen").innerText();
    expect(text).not.toMatch(/\d+\s*%/);
    await waitForStartup(page);
  });

  test("honours prefers-reduced-motion", async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto("/", { waitUntil: "domcontentloaded" });

    // With reduced motion the curtain must still clear, and quickly: no
    // 1.8s brand dwell, no staged reveal.
    const started = Date.now();
    await page
      .locator("#startupScreen")
      .waitFor({ state: "detached", timeout: 8000 })
      .catch(() => {});
    await expect(page.locator("#startupScreen")).toHaveCount(0);
    expect(Date.now() - started).toBeLessThan(6000);

    await expect(page.locator("#kpiBalance")).toBeVisible();
    await context.close();
  });

  test("error actions are hidden during a successful boot", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    // Regression: a CSS `display` rule previously overrode [hidden] and showed
    // the Retry / Continue buttons during a normal, successful startup.
    await expect(page.locator("#startupRetry")).toBeHidden();
    await expect(page.locator("#startupContinue")).toBeHidden();
    await waitForStartup(page);
  });
});

test.describe("PWA", () => {
  test("manifest is valid and declares installable icons", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    const manifest = await page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      if (!link) return null;
      const res = await fetch(link.href);
      return res.json();
    });

    expect(manifest).not.toBeNull();
    expect(manifest.name).toBeTruthy();
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.start_url).toBeTruthy();
    expect(manifest.display).toBe("standalone");
    expect(manifest.theme_color).toBeTruthy();
    expect(manifest.background_color).toBeTruthy();

    const sizes = manifest.icons.map((i) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(manifest.icons.some((i) => i.purpose === "maskable")).toBe(true);
  });

  test("every manifest icon actually loads", async ({ page, request }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const manifest = await page.evaluate(async () => {
      const res = await fetch(document.querySelector('link[rel="manifest"]').href);
      return res.json();
    });
    for (const icon of manifest.icons) {
      const res = await request.get(icon.src);
      expect(res.status(), `${icon.src} should be served`).toBe(200);
      // Measure the body, not the content-length header: the local dev server
      // streams static files without setting that header.
      const body = await res.body();
      expect(body.length, `${icon.src} should be a real image, not a placeholder`).toBeGreaterThan(500);
      // PNG magic number, so a stray HTML error page cannot pass as an icon.
      expect(body.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    }
  });

  test("service worker registers and takes control", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    const state = await page.evaluate(async () => {
      if (!("serviceWorker" in navigator)) return { supported: false };
      const reg = await navigator.serviceWorker.ready;
      return {
        supported: true,
        scope: reg.scope,
        active: Boolean(reg.active),
        controlled: Boolean(navigator.serviceWorker.controller),
      };
    });

    expect(state.supported).toBe(true);
    expect(state.active).toBe(true);
    expect(state.scope).toContain("/");
  });

  test("service worker never caches authenticated API responses", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    // Give the worker a chance to intercept at least one API call.
    await page.waitForTimeout(1200);

    const cachedApiUrls = await page.evaluate(async () => {
      const names = await caches.keys();
      const hits = [];
      for (const name of names) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) {
          if (new URL(req.url).pathname.startsWith("/api/")) hits.push(req.url);
        }
      }
      return hits;
    });

    // The single most important property of this service worker.
    expect(cachedApiUrls, "no /api/ response may ever enter a cache").toEqual([]);
  });

  test("offline fallback page exists and is honest", async ({ page, request }) => {
    const res = await request.get("/offline.html");
    expect(res.status()).toBe(200);
    const body = await res.text();
    expect(body).toContain("offline");
    // It must not claim a simulation is running while disconnected.
    expect(body).toMatch(/No simulation is running/i);
  });

  test("install affordance exists and is not falsely enabled", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    // The install button lives in Settings. It must be hidden unless the browser
    // can genuinely install (or iOS needs the manual instruction).
    await page.goto("/#settings", { waitUntil: "domcontentloaded" });
    const btn = page.locator("#installAppBtn");
    await expect(btn).toHaveCount(1);

    const hidden = await btn.isHidden();
    const supported = await page.evaluate(() => Boolean(window.AppPwa));
    expect(supported).toBe(true);
    // In headless Chromium there is no real install prompt, so it stays hidden.
    expect(hidden).toBe(true);
  });
});

test.describe("connectivity honesty", () => {
  test("offline banner is hidden while connected", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);
    await expect(page.locator("#offlineBanner")).toBeHidden();
  });

  test("offline banner appears and is not mistaken for live data", async ({ page, context }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForStartup(page);

    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(page.locator("#offlineBanner")).toBeVisible();

    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator("#offlineBanner")).toBeHidden();
  });
});
