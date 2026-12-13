import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
test.beforeEach(async ({ page }) => {
  await page.goto("/#claimlab");

  await page.locator("#claimWatcherEnabled").check();

  await expect(
    page.locator("#claimWatcherStatus")
  ).toHaveText("ON");
});

test("automatically detects and clicks a claim button", async ({ page }) => {
  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await expect(page.locator("#claimDetected"))
    .toHaveText("1");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");

  await expect(page.locator("#claimEventLog"))
    .toContainText("Simulator acknowledged");
});

test("automatically detects and clicks a continue button", async ({ page }) => {
  await page.locator("#addContinueButton").click();

  await expect(page.locator(".simulated-continue"))
    .toHaveText("Continued ✓");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");
});

test("processes multiple buttons without duplicate clicks", async ({ page }) => {
  await page.locator("#claimCooldown").fill("400");

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await page.locator("#addContinueButton").click();

  await expect(page.locator(".simulated-continue"))
    .toHaveText("Continued ✓", { timeout: 5000 });

  await expect(page.locator("#claimDetected"))
    .toHaveText("2");

  await expect(page.locator("#claimClicked"))
    .toHaveText("2");
});

test("does not click the same element twice", async ({ page }) => {
  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await page.evaluate(() => {
    const button = document.querySelector(".simulated-claim");
    button.after(document.createElement("span"));
  });

  await page.waitForTimeout(700);

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");
});

test("does not automatically click when watcher is disabled", async ({ page }) => {
  await page.locator("#claimWatcherEnabled").uncheck();

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claim simulated reward");

  await expect(page.locator("#claimClicked"))
    .toHaveText("0");
});

test("handles a removed pending button safely", async ({ page }) => {
  await page.locator("#claimCooldown").fill("1000");

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await page.locator("#addContinueButton").click();

  await page.locator(".simulated-continue")
    .evaluate(element => element.remove());

  await page.waitForTimeout(1200);

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");
});

test("reports no uncaught browser errors", async ({ page }) => {
  const errors = [];

  page.on("pageerror", error => {
    errors.push(error.message);
  });

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  expect(errors).toEqual([]);
});

test("detects a button that becomes enabled after insertion", async ({ page }) => {
  await page.evaluate(() => {
    const button = document.createElement("button");

    button.className =
      "btn claim-btn ng-star-inserted simulated-claim";

    button.disabled = true;
    button.textContent = "Waiting for enable";

    button.addEventListener("click", () => {
      button.textContent = "Enabled and clicked ✓";
    });

    document.querySelector("#claimTestArea").append(button);
  });

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Waiting for enable");

  await page.locator(".simulated-claim")
    .evaluate(button => {
      button.disabled = false;
    });

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Enabled and clicked ✓");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");
});

test("recovers queued buttons after watcher is disabled and re-enabled", async ({ page }) => {
  await page.locator("#claimCooldown").fill("1000");

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await page.locator("#addContinueButton").click();

  await page.locator("#claimWatcherEnabled").uncheck();

  await page.locator("#claimWatcherEnabled").check();

  await expect(page.locator(".simulated-continue"))
    .toHaveText("Continued ✓", { timeout: 5000 });

  await expect(page.locator("#claimClicked"))
    .toHaveText("2");
});

test("handles repeated watcher enable and disable operations", async ({ page }) => {
  for (let i = 0; i < 3; i++) {
    await page.locator("#claimWatcherEnabled").uncheck();

    await expect(page.locator("#claimWatcherStatus"))
      .toHaveText("OFF");

    await page.locator("#claimWatcherEnabled").check();

    await expect(page.locator("#claimWatcherStatus"))
      .toHaveText("ON");
  }

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");
});

test("respects cooldown between consecutive automatic clicks", async ({ page }) => {
  await page.locator("#claimCooldown").fill("600");

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  const firstClickTime = Date.now();

  await page.locator("#addContinueButton").click();

  await expect(page.locator(".simulated-continue"))
    .toHaveText("Continued ✓", { timeout: 5000 });

  const secondClickTime = Date.now();

  expect(secondClickTime - firstClickTime)
    .toBeGreaterThanOrEqual(500);

  await expect(page.locator("#claimClicked"))
    .toHaveText("2");
});

test("does not process disabled buttons", async ({ page }) => {
  await page.evaluate(() => {
    const button = document.createElement("button");

    button.className =
      "btn claim-btn ng-star-inserted simulated-claim";

    button.disabled = true;
    button.textContent = "Disabled claim";

    document.querySelector("#claimTestArea").append(button);
  });

  await page.waitForTimeout(700);

  await expect(page.locator("#claimClicked"))
    .toHaveText("0");

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Disabled claim");
});
test("processes 100 simulated buttons without losing events", async ({ page }) => {
  // Timing budget, not a weaker assertion.
  //
  // The watcher enforces a 400ms minimum cooldown between clicks (a deliberate
  // safety floor in the product). 100 buttons therefore cannot settle in less
  // than 40s, which left this test within ~20s of its old 60s ceiling and made
  // it the first casualty on slower CI runners. Every assertion below is
  // unchanged; only the wall-clock allowance is realistic for 100 clicks.
  test.setTimeout(150000);

  await page.locator("#claimCooldown").fill("400");

  await page.evaluate(() => {
    const root = document.querySelector("#claimTestArea");

    const fragment = document.createDocumentFragment();

    for (let i = 0; i < 100; i++) {
      const button = document.createElement("button");

      button.className =
        "btn claim-btn ng-star-inserted simulated-claim";

      button.type = "button";
      button.dataset.claimKind = "claim";
      button.textContent = `Stress claim ${i + 1}`;

      button.addEventListener("click", () => {
        button.textContent = `Claimed ${i + 1} ✓`;
      });

      fragment.append(button);
    }

    root.append(fragment);
  });

  await expect(page.locator("#claimDetected"))
    .toHaveText("100", { timeout: 10000 });

  await expect(page.locator("#claimClicked"))
    .toHaveText("100", { timeout: 120000 });

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");

  await expect(
    page.locator(".simulated-claim")
  ).toHaveCount(100);

  await expect(
    page.locator(".simulated-claim").filter({
      hasText: /^Claimed \d+ ✓$/
    })
  ).toHaveCount(100);
});


test("handles 1000 unrelated DOM mutations without false detections", async ({ page }) => {
  const errors = [];

  page.on("pageerror", error => {
    errors.push(error.message);
  });

  await page.evaluate(() => {
    const root = document.querySelector("#claimTestArea");
    const fragment = document.createDocumentFragment();

    for (let i = 0; i < 1000; i++) {
      const element = document.createElement("span");

      element.textContent = `Mutation ${i + 1}`;

      fragment.append(element);
    }

    root.append(fragment);
  });

  await page.waitForTimeout(1000);

  await expect(page.locator("#claimDetected"))
    .toHaveText("0");

  await expect(page.locator("#claimClicked"))
    .toHaveText("0");

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");

  expect(errors).toEqual([]);
});


test("handles rapid creation and removal of 25 buttons", async ({ page }) => {
  await page.evaluate(() => {
    const root = document.querySelector("#claimTestArea");
    const fragment = document.createDocumentFragment();

    for (let i = 0; i < 25; i++) {
      const button = document.createElement("button");

      button.className =
        "btn claim-btn ng-star-inserted simulated-claim";

      button.textContent = `Temporary button ${i + 1}`;

      fragment.append(button);
    }

    root.append(fragment);

    root.querySelectorAll(".simulated-claim").forEach(button => {
      button.remove();
    });
  });

  await expect(page.locator("#claimDetected"))
    .toHaveText("25");

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0", { timeout: 10000 });

  await expect(page.locator("#claimClicked"))
    .toHaveText("0");
});


test("maintains correct counters after repeated DOM updates", async ({ page }) => {
  await page.locator("#claimCooldown").fill("400");

  for (let i = 0; i < 10; i++) {
    await page.locator("#addClaimButton").click();

    await expect(page.locator(".simulated-claim"))
      .toHaveText("Claimed ✓");

    await page.locator("#clearClaimLab").click();
  }

  await expect(page.locator("#claimClicked"))
    .toHaveText("10");

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");
});
test("releases temporary DOM elements after repeated create and clear cycles", async ({ page }) => {
  // 30 create/claim/clear cycles, each gated by the watcher's 400ms cooldown:
  // the loop has a ~12s floor locally and ran 18s here, so the old 60s ceiling
  // left too little headroom on slower runners. Assertions are unchanged.
  test.setTimeout(120000);

  for (let i = 0; i < 30; i++) {
    await page.locator("#addClaimButton").click();

    await expect(page.locator(".simulated-claim"))
      .toHaveText("Claimed ✓");

    await page.locator("#clearClaimLab").click();

    await expect(page.locator(".simulated-claim"))
      .toHaveCount(0);
  }

  await expect(page.locator("#claimClicked"))
    .toHaveText("30");

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");

  await expect(page.locator("#claimTestArea .claim-empty"))
    .toHaveCount(1);
});


test("does not process buttons while observer is disconnected", async ({ page }) => {
  await page.locator("#claimWatcherEnabled").uncheck();

  await page.evaluate(() => {
    const root = document.querySelector("#claimTestArea");

    const button = document.createElement("button");

    button.className =
      "btn claim-btn ng-star-inserted simulated-claim";

    button.textContent = "Created while watcher is off";

    root.append(button);
  });

  await page.waitForTimeout(700);

  await expect(page.locator("#claimDetected"))
    .toHaveText("0");

  await expect(page.locator("#claimClicked"))
    .toHaveText("0");

  await page.locator("#claimWatcherEnabled").check();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Created while watcher is off");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");
});


test("cancels pending processing when watcher is stopped", async ({ page }) => {
  await page.locator("#claimCooldown").fill("1000");

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await page.locator("#addContinueButton").click();

  await expect(page.locator("#claimWaiting"))
    .toHaveText("1");

  await page.locator("#claimWatcherEnabled").uncheck();

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");

  await page.waitForTimeout(1200);

  await expect(page.locator(".simulated-continue"))
    .toHaveText("Continue simulation");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");

  await page.locator("#claimWatcherEnabled").check();

  await expect(page.locator(".simulated-continue"))
    .toHaveText("Continued ✓", { timeout: 5000 });

  await expect(page.locator("#claimClicked"))
    .toHaveText("2");
});


test("does not create duplicate processing after repeated lifecycle changes", async ({ page }) => {
  for (let i = 0; i < 20; i++) {
    await page.locator("#claimWatcherEnabled").uncheck();

    await page.locator("#claimWatcherEnabled").check();
  }

  await page.locator("#addClaimButton").click();

  await expect(page.locator(".simulated-claim"))
    .toHaveText("Claimed ✓");

  await expect(page.locator("#claimDetected"))
    .toHaveText("1");

  await expect(page.locator("#claimClicked"))
    .toHaveText("1");

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");
});
test("measures JavaScript heap usage after repeated DOM operations", async ({ page }) => {
  test.setTimeout(60000);

  // Connect to Chromium DevTools Protocol.
  const client = await page.context().newCDPSession(page);

  // Collect garbage before measuring the baseline.
  await client.send("HeapProfiler.collectGarbage");

  const baseline = await client.send("Runtime.getHeapUsage");

  const initialHeap = baseline.usedSize;

  // Perform repeated DOM creation and removal.
  await page.evaluate(async () => {
    const root = document.querySelector("#claimTestArea");

    for (let batch = 0; batch < 25; batch++) {
      const fragment = document.createDocumentFragment();

      for (let i = 0; i < 500; i++) {
        const element = document.createElement("span");

        element.textContent = `Memory test ${batch}-${i}`;

        fragment.append(element);
      }

      root.append(fragment);

      // Allow MutationObserver callbacks to execute.
      await new Promise(resolve => setTimeout(resolve, 0));

      root.replaceChildren();

      // Allow removal mutations to be processed.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });

  // Collect garbage after the workload.
  await client.send("HeapProfiler.collectGarbage");

  const finalMeasurement = await client.send("Runtime.getHeapUsage");

  const finalHeap = finalMeasurement.usedSize;

  const heapDifference = finalHeap - initialHeap;

  const heapDifferenceMB = heapDifference / (1024 * 1024);

  console.log("MEMORY PROFILING RESULTS");
  console.log(`Initial heap: ${(initialHeap / 1048576).toFixed(2)} MB`);
  console.log(`Final heap: ${(finalHeap / 1048576).toFixed(2)} MB`);
  console.log(`Heap difference: ${heapDifferenceMB.toFixed(2)} MB`);

  // Allow some variation from browser and application overhead.
  expect(heapDifferenceMB).toBeLessThan(8);

  await expect(page.locator("#claimWaiting"))
    .toHaveText("0");

  await expect(page.locator("#claimClicked"))
    .toHaveText("0");

  await client.detach();
});
test("checks DOM node and event listener retention after repeated cleanup", async ({ page }) => {
  test.setTimeout(60000);

  await page.goto("/#claimlab");

  const client = await page.context().newCDPSession(page);

  // Ensure the local test area starts empty.
  await page.evaluate(() => {
    document.querySelector("#claimTestArea").replaceChildren();
  });

  // Force garbage collection before measuring.
  await client.send("HeapProfiler.collectGarbage");

  const baseline = await client.send("Memory.getDOMCounters");

  console.log("BASELINE DOM COUNTERS");
  console.log(`Nodes: ${baseline.nodes}`);
  console.log(`Event listeners: ${baseline.jsEventListeners}`);

  // Perform repeated creation and removal.
  await page.evaluate(async () => {
    const root = document.querySelector("#claimTestArea");

    for (let batch = 0; batch < 30; batch++) {
      const fragment = document.createDocumentFragment();

      for (let i = 0; i < 100; i++) {
        const button = document.createElement("button");

        button.textContent = `DOM test ${batch}-${i}`;

        button.addEventListener("click", () => {
          button.dataset.clicked = "true";
        });

        fragment.append(button);
      }

      root.append(fragment);

      await new Promise(resolve => setTimeout(resolve, 0));

      root.replaceChildren();

      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });

  // Allow pending browser work to finish.
  await page.waitForTimeout(100);

  // Force garbage collection again.
  await client.send("HeapProfiler.collectGarbage");

  const finalCounters = await client.send("Memory.getDOMCounters");

  console.log("FINAL DOM COUNTERS");
  console.log(`Nodes: ${finalCounters.nodes}`);
  console.log(`Event listeners: ${finalCounters.jsEventListeners}`);

  const nodeDifference = finalCounters.nodes - baseline.nodes;

  const listenerDifference =
    finalCounters.jsEventListeners - baseline.jsEventListeners;

  console.log(`DOM node difference: ${nodeDifference}`);
  console.log(`Event listener difference: ${listenerDifference}`);

  // Allow a small amount of normal browser variation.
  expect(nodeDifference).toBeLessThan(30);
  expect(listenerDifference).toBeLessThan(20);

  await client.detach();
});
test("captures heap snapshots before and after repeated DOM cleanup", async ({ page }, testInfo) => {
  test.setTimeout(120000);

  await page.goto("/#claimlab");

  const client = await page.context().newCDPSession(page);

  async function captureHeapSnapshot() {
    const chunks = [];

    const onChunk = ({ chunk }) => {
      chunks.push(chunk);
    };

    client.on("HeapProfiler.addHeapSnapshotChunk", onChunk);

    try {
      await client.send("HeapProfiler.takeHeapSnapshot", {
        reportProgress: false
      });
    } finally {
      client.off("HeapProfiler.addHeapSnapshotChunk", onChunk);
    }

    return chunks.join("");
  }

  // Establish a clean baseline.
  await page.evaluate(() => {
    document.querySelector("#claimTestArea").replaceChildren();
  });

  await client.send("HeapProfiler.collectGarbage");

  const beforeSnapshot = await captureHeapSnapshot();

  // Repeat DOM creation, event registration and cleanup.
  await page.evaluate(async () => {
    const root = document.querySelector("#claimTestArea");

    for (let batch = 0; batch < 30; batch++) {
      const fragment = document.createDocumentFragment();

      for (let i = 0; i < 100; i++) {
        const button = document.createElement("button");

        button.textContent = `Snapshot test ${batch}-${i}`;

        button.addEventListener("click", () => {
          button.dataset.clicked = "true";
        });

        fragment.append(button);
      }

      root.append(fragment);

      await new Promise(resolve => setTimeout(resolve, 0));

      root.replaceChildren();

      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });

  await page.waitForTimeout(100);

  // Collect unreachable objects before the second snapshot.
  await client.send("HeapProfiler.collectGarbage");

  const afterSnapshot = await captureHeapSnapshot();

  // Save snapshots for inspection in Chrome DevTools.
  const outputDirectory = testInfo.outputPath("heap-snapshots");

  await mkdir(outputDirectory, { recursive: true });

  const beforePath = `${outputDirectory}/before.heapsnapshot`;
  const afterPath = `${outputDirectory}/after.heapsnapshot`;

  await writeFile(beforePath, beforeSnapshot);
  await writeFile(afterPath, afterSnapshot);

  console.log("HEAP SNAPSHOT RESULTS");
  console.log(`Before snapshot: ${(beforeSnapshot.length / 1048576).toFixed(2)} MB`);
  console.log(`After snapshot: ${(afterSnapshot.length / 1048576).toFixed(2)} MB`);

  console.log(`Before snapshot saved: ${beforePath}`);
  console.log(`After snapshot saved: ${afterPath}`);

  expect(beforeSnapshot.length).toBeGreaterThan(0);
  expect(afterSnapshot.length).toBeGreaterThan(0);

  await client.detach();
});