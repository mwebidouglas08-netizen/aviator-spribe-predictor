import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";

/**
 * Responsive regression suite.
 *
 * Every assertion here is a layout invariant, not a pixel snapshot, so the
 * tests stay meaningful across font/metric changes:
 *   - no page-level horizontal scrolling
 *   - exactly one routed view is rendered
 *   - no element escapes the viewport (except inside an intended scroller)
 *   - the drawer is a real, accessible, dismissible dialog on small screens
 *   - charts re-measure when the container changes
 */

const VIEWPORTS = [
  { w: 320, h: 640 },
  { w: 360, h: 800 },
  { w: 390, h: 844 },
  { w: 430, h: 932 },
  { w: 768, h: 1024 },
  { w: 1024, h: 768 },
  { w: 1366, h: 768 },
  { w: 1440, h: 900 },
  { w: 1920, h: 1080 }
];

const VIEWS = [
  "overview",
  "simulation",
  "risk",
  "transactions",
  "analytics",
  "claimlab",
  "settings"
];

const SHOT_DIR = "test-results/responsive-screenshots";

/** Runs inside the page: structural layout audit. */
function audit() {
  const de = document.documentElement;
  const vw = de.clientWidth;
  const scrollers = new Set(document.querySelectorAll(".table-wrap"));

  const insideScroller = (el) => {
    let p = el.parentElement;
    while (p) {
      if (scrollers.has(p)) return true;
      const cs = getComputedStyle(p);
      if (cs.overflowX === "hidden" || cs.overflowX === "clip" || cs.overflow === "hidden") return true;
      if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && p.scrollWidth > p.clientWidth) return true;
      p = p.parentElement;
    }
    return false;
  };

  const offenders = [];
  for (const el of document.querySelectorAll("body *")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.right > vw + 1 || r.left < -1) {
      if (insideScroller(el)) continue;
      offenders.push({
        sel: `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${(el.className || "").toString().split(/\s+/).slice(0, 2).join(".")}`,
        left: Math.round(r.left),
        right: Math.round(r.right)
      });
    }
  }

  const visibleViews = [...document.querySelectorAll(".view")]
    .filter((v) => v.getBoundingClientRect().height > 0).length;

  // Tables that scroll must be contained inside the viewport.
  const tableLeaks = [...document.querySelectorAll(".table-wrap")]
    .filter((el) => el.getBoundingClientRect().right > vw + 1).length;

  // Primary controls must be comfortably tappable.
  const smallTargets = [...document.querySelectorAll(".btn, .nav-item")]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (r.height < 32 || r.width < 32);
    })
    .map((el) => `${el.id || el.className}:${Math.round(el.getBoundingClientRect().height)}`);

  return {
    vw,
    scrollWidth: de.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    offenders: offenders.slice(0, 6),
    offenderCount: offenders.length,
    activeViews: document.querySelectorAll(".view.active").length,
    visibleViews,
    tableLeaks,
    smallTargets
  };
}

test.describe("responsive layout", () => {
  test.beforeAll(async () => {
    await mkdir(SHOT_DIR, { recursive: true });
  });

  for (const vp of VIEWPORTS) {
    test(`no overflow or clipping at ${vp.w}x${vp.h} across all views`, async ({ page }) => {
      await page.setViewportSize({ width: vp.w, height: vp.h });

      for (const view of VIEWS) {
        await page.goto(`/#${view}`);
        await page.waitForTimeout(250);

        const res = await page.evaluate(audit);

        expect(res.scrollWidth, `${vp.w}x${vp.h} ${view}: page scrollWidth ${res.scrollWidth} > ${res.vw}`)
          .toBeLessThanOrEqual(res.vw + 1);
        expect(res.offenderCount, `${vp.w}x${vp.h} ${view}: ${JSON.stringify(res.offenders)}`)
          .toBe(0);
        expect(res.activeViews, `${vp.w}x${vp.h} ${view}: only one view may be active`).toBe(1);
        expect(res.visibleViews, `${vp.w}x${vp.h} ${view}: only one view may be rendered`).toBe(1);
        expect(res.tableLeaks, `${vp.w}x${vp.h} ${view}: table scroller leaked past the viewport`).toBe(0);
        expect(res.smallTargets, `${vp.w}x${vp.h} ${view}: undersized controls`).toEqual([]);

        await page.screenshot({
          path: `${SHOT_DIR}/${vp.w}x${vp.h}-${view}.png`,
          fullPage: true
        });
      }
    });
  }

  test("KPI cards reflow 6 -> 3 -> 2 -> 1 as width drops", async ({ page }) => {
    const expected = [
      { w: 1920, cols: 6 },
      { w: 1440, cols: 3 },
      { w: 1024, cols: 3 },
      { w: 768, cols: 3 },
      { w: 430, cols: 2 },
      { w: 360, cols: 1 },
      { w: 320, cols: 1 }
    ];
    for (const { w, cols } of expected) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.goto("/#overview");
      await page.waitForTimeout(200);
      const actual = await page.evaluate(() => {
        const grid = getComputedStyle(document.querySelector(".kpi-grid"));
        return grid.gridTemplateColumns.split(" ").filter(Boolean).length;
      });
      expect(actual, `KPI columns at ${w}px`).toBe(cols);
    }
  });

  test("KPI values never overflow their cards, even with long balances", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/#overview");
    await page.evaluate(() => {
      document.getElementById("kpiBalance").textContent = "$1,234,567,890.12";
      document.getElementById("kpiBalanceMeta").textContent = "Initial $9,999,999,999.99";
      document.getElementById("kpiSettledMeta").textContent = "99999 wins / 99999 losses";
    });
    const ok = await page.evaluate(() => {
      const card = document.querySelector(".kpi-card").getBoundingClientRect();
      return [...document.querySelectorAll(".kpi-card *")].every((el) => {
        const r = el.getBoundingClientRect();
        return r.right <= card.right + 1 && r.left >= card.left - 1;
      });
    });
    expect(ok).toBe(true);
  });

  test("transactions table scrolls inside itself and keeps data reachable", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#transactions");
    await page.waitForTimeout(400);

    const info = await page.evaluate(() => {
      const wrap = document.querySelector("#view-transactions .table-wrap");
      return {
        overflows: wrap.scrollWidth > wrap.clientWidth,
        headerCount: document.querySelectorAll("#view-transactions thead th").length,
        hint: (() => {
          const h = wrap.nextElementSibling;
          return h && h.classList.contains("table-hint") ? !h.hidden : false;
        })(),
        pageScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
      };
    });
    expect(info.headerCount).toBe(8);
    expect(info.pageScroll).toBe(true);
    if (info.overflows) expect(info.hint, "scroll hint shown when the table overflows").toBe(true);

    // The far-right column must be reachable via the contained scroller.
    await page.evaluate(() => {
      const wrap = document.querySelector("#view-transactions .table-wrap");
      wrap.scrollLeft = wrap.scrollWidth;
    });
    const reached = await page.evaluate(() => document.querySelector("#view-transactions .table-wrap").scrollLeft > 0);
    expect(reached || !info.overflows).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  });

  test("charts fill and re-measure with their container", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#analytics");
    await page.waitForTimeout(400);

    const wide = await page.evaluate(() => {
      const s = document.getElementById("analyticsBalanceChart");
      return { w: s.getBoundingClientRect().width, box: s.getAttribute("viewBox") };
    });
    expect(wide.w).toBeGreaterThan(400);
    // viewBox tracks the measured pixel size, so nothing is ever stretched.
    const vbW = Number(wide.box.split(" ")[2]);
    expect(Math.abs(vbW - wide.w)).toBeLessThan(3);

    await page.setViewportSize({ width: 480, height: 900 });
    await page.waitForTimeout(500);
    const narrow = await page.evaluate(() => {
      const s = document.getElementById("analyticsBalanceChart");
      return { w: s.getBoundingClientRect().width, box: s.getAttribute("viewBox") };
    });
    expect(narrow.w).toBeLessThan(wide.w);
    expect(Math.abs(Number(narrow.box.split(" ")[2]) - narrow.w)).toBeLessThan(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  });

  test("charts re-measure after switching views", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/#overview");
    await page.waitForTimeout(300);
    await page.locator('.nav-item[data-view="analytics"]').click();
    await page.waitForTimeout(400);
    const size = await page.evaluate(() => {
      const s = document.getElementById("analyticsBalanceChart");
      const r = s.getBoundingClientRect();
      return { w: Math.round(r.width), vb: Number(s.getAttribute("viewBox").split(" ")[2]) };
    });
    expect(size.w).toBeGreaterThan(200);
    expect(Math.abs(size.vb - size.w)).toBeLessThan(3);
  });

  test("desktop keeps a persistent sidebar and hides the menu button", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#overview");
    const state = await page.evaluate(() => {
      const sb = document.getElementById("sidebar");
      const toggle = document.getElementById("mobileNavToggle");
      return {
        sidebarVisible: getComputedStyle(sb).visibility,
        transform: getComputedStyle(sb).transform,
        toggleDisplay: getComputedStyle(toggle).display
      };
    });
    expect(state.sidebarVisible).toBe("visible");
    expect(["none", "matrix(1, 0, 0, 1, 0, 0)"]).toContain(state.transform);
    expect(state.toggleDisplay).toBe("none");
  });
});

test.describe("mobile navigation drawer", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("opens with a backdrop, traps focus, and locks body scroll", async ({ page }) => {
    await page.goto("/#overview");
    const toggle = page.locator("#mobileNavToggle");

    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toHaveAttribute("aria-controls", "sidebar");

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#navBackdrop")).toBeVisible();
    // Wait for the slide-in transition to settle before measuring geometry.
    await expect(page.locator("#sidebar")).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");

    const opened = await page.evaluate(() => {
      const sb = document.getElementById("sidebar");
      const r = sb.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        fitsHeight: r.height <= window.innerHeight + 1,
        bodyOverflow: getComputedStyle(document.body).overflow,
        focusInside: sb.contains(document.activeElement)
      };
    });
    expect(opened.left).toBe(0);
    expect(opened.fitsHeight).toBe(true);
    expect(opened.bodyOverflow).toBe("hidden");
    expect(opened.focusInside).toBe(true);

    // Focus must stay inside the drawer while it is modal.
    for (let i = 0; i < 12; i++) await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.getElementById("sidebar").contains(document.activeElement))).toBe(true);

    await page.screenshot({ path: `${SHOT_DIR}/drawer-open-390x844.png` });
  });

  test("closes on Escape, backdrop click, and nav selection", async ({ page }) => {
    await page.goto("/#overview");
    const toggle = page.locator("#mobileNavToggle");

    await toggle.click();
    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#navBackdrop")).toBeHidden();
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe("hidden");

    await toggle.click();
    await page.locator("#navBackdrop").click({ position: { x: 380, y: 400 } });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await toggle.click();
    await page.locator('.nav-item[data-view="analytics"]').click();
    await expect(page.locator("#pageTitle")).toHaveText("Analytics");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#view-analytics")).toBeVisible();
    await expect(page.locator("#view-overview")).toBeHidden();
  });

  test("navigation switches views and marks the active item", async ({ page }) => {
    await page.goto("/#overview");
    const toggle = page.locator("#mobileNavToggle");
    for (const [view, title] of [
      ["simulation", "Live Simulation"],
      ["risk", "Risk & Strategy"],
      ["transactions", "Transactions"],
      ["analytics", "Analytics"],
      ["claimlab", "Claim Watcher Lab"],
      ["settings", "Settings & Health"]
    ]) {
      await toggle.click();
      await page.locator(`.nav-item[data-view="${view}"]`).click();
      await expect(page.locator("#pageTitle")).toHaveText(title);
      await expect(page.locator(`#view-${view}`)).toBeVisible();
      await expect(page.locator(".view.active")).toHaveCount(1);
      await expect(page.locator(`.nav-item[data-view="${view}"]`)).toHaveAttribute("aria-current", "page");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    }
  });

  test("resizing to desktop clears the drawer and scroll lock", async ({ page }) => {
    await page.goto("/#overview");
    await page.locator("#mobileNavToggle").click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => document.getElementById("sidebar").classList.contains("open"))).toBe(false);
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe("hidden");
  });
});

test.describe("component behaviour", () => {
  test("forms stay usable and buttons wrap on a small phone", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/#risk");
    const info = await page.evaluate(() => {
      const fields = [...document.querySelectorAll("#settingsForm input, #settingsForm select")];
      return {
        count: fields.length,
        fullWidth: fields.every((f) => f.getBoundingClientRect().width >= f.parentElement.getBoundingClientRect().width - 2),
        saveVisible: !!document.querySelector('#settingsForm button[type="submit"]').offsetParent
      };
    });
    expect(info.count).toBe(10);
    expect(info.fullWidth).toBe(true);
    expect(info.saveVisible).toBe(true);
  });

  test("claim watcher lab keeps its local-only safety boundary", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#claimlab");
    const scope = await page.evaluate(() => ({
      externalLinks: document.querySelectorAll('#view-claimlab a[href^="http"]').length,
      iframes: document.querySelectorAll("#view-claimlab iframe").length,
      hasTestArea: !!document.getElementById("claimTestArea")
    }));
    expect(scope.externalLinks).toBe(0);
    expect(scope.iframes).toBe(0);
    expect(scope.hasTestArea).toBe(true);
  });

  test("toasts stay within the viewport on mobile", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/#overview");
    await page.evaluate(() => {
      const wrap = document.getElementById("toastContainer");
      for (let i = 0; i < 3; i++) {
        const el = document.createElement("div");
        el.className = "toast toast-error";
        el.textContent = "A very long error message that would normally push the toast container past the edge of a small screen.";
        wrap.appendChild(el);
      }
    });
    const ok = await page.evaluate(() =>
      [...document.querySelectorAll(".toast")].every((t) => {
        const r = t.getBoundingClientRect();
        return r.left >= -1 && r.right <= document.documentElement.clientWidth + 1;
      })
    );
    expect(ok).toBe(true);
  });

  test("deep links survive a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/#transactions");
    await page.reload();
    await expect(page.locator("#pageTitle")).toHaveText("Transactions");
    await expect(page.locator("#view-transactions")).toBeVisible();
    await expect(page.locator(".view.active")).toHaveCount(1);
  });
});
