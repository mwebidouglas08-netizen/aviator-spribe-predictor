/*
 * PWA: registration, install prompt and update handling.
 *
 * Design rules
 *  - The app must work identically if every feature here fails. Registration is
 *    best-effort and wrapped, because a browser without service-worker support
 *    (or a private window, or an insecure origin) must still run the console.
 *  - Installation is never nagged. A dismissal is remembered, and the prompt is
 *    only offered again after a deliberate period or an explicit menu action.
 *  - iOS has no `beforeinstallprompt`. Rather than silently doing nothing, we
 *    show the real manual instruction ("Share -> Add to Home Screen").
 *  - We never claim "installed" unless the display mode actually says so.
 */
(() => {
  const DISMISS_KEY = "aviator-pwa-install-dismissed";
  const DISMISS_DAYS = 14;

  const pwa = {
    deferredPrompt: null,
    installed: false,
    registration: null,
    waitingWorker: null,
  };

  function isStandalone() {
    return (
      window.matchMedia?.("(display-mode: standalone)").matches ||
      window.matchMedia?.("(display-mode: fullscreen)").matches ||
      window.navigator.standalone === true
    );
  }

  function isIos() {
    const ua = navigator.userAgent || "";
    // iPadOS 13+ reports as Mac, so check touch points as well.
    return /iPad|iPhone|iPod/.test(ua) || (ua.includes("Mac") && navigator.maxTouchPoints > 1);
  }

  function dismissedRecently() {
    const raw = localStorage.getItem(DISMISS_KEY);
    if (!raw) return false;
    const at = Number(raw);
    if (!Number.isFinite(at)) return false;
    return Date.now() - at < DISMISS_DAYS * 864e5;
  }

  function markDismissed() {
    try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* storage may be blocked */ }
  }

  // --- Service worker ------------------------------------------------------

  async function register() {
    if (!("serviceWorker" in navigator)) return null;
    try {
      const reg = await navigator.serviceWorker.register("/service-worker.js", { scope: "/" });
      pwa.registration = reg;

      // An update is waiting: surface it instead of swapping assets mid-session.
      if (reg.waiting) {
        pwa.waitingWorker = reg.waiting;
        notifyUpdate();
      }
      reg.addEventListener("updatefound", () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener("statechange", () => {
          if (installing.state === "installed" && navigator.serviceWorker.controller) {
            pwa.waitingWorker = installing;
            notifyUpdate();
          }
        });
      });

      // When a *replacement* worker takes control, the page's assets are stale
      // in memory and a reload is genuinely needed. On the very first
      // registration there was no previous controller, and clients.claim()
      // fires controllerchange anyway — offering "reload to finish" then is
      // noise, because the page already loaded the current assets.
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController || reloading) return;
        reloading = true;
        showUpdateBar("Update applied. Reload to finish.", "Reload", () => location.reload());
      });

      return reg;
    } catch (error) {
      // A failed registration must never break the app.
      console.warn("[pwa] service worker registration failed:", error?.message);
      return null;
    }
  }

  function notifyUpdate() {
    showUpdateBar("A new version is available.", "Update", () => {
      pwa.waitingWorker?.postMessage({ type: "SKIP_WAITING" });
    });
  }

  // --- Install prompt ------------------------------------------------------

  function whenInstallable(cb) {
    // Replays the last known prompt state if beforeinstallprompt already fired.
    if (pwa.deferredPrompt) return cb(pwa.deferredPrompt);
    window.addEventListener(
      "beforeinstallprompt",
      (event) => {
        event.preventDefault(); // keep the browser's mini-infobar out of the way
        pwa.deferredPrompt = event;
        cb(event);
      },
      { once: true }
    );
  }

  async function promptInstall() {
    const evt = pwa.deferredPrompt;
    if (!evt) {
      if (isIos() && !isStandalone()) {
        toast("Tap Share, then “Add to Home Screen” to install on iOS.", "info");
        return "ios-instructions";
      }
      toast("Your browser can't install this app. Use the browser menu → Install.", "info");
      return "unsupported";
    }
    evt.prompt();
    const { outcome } = await evt.userChoice;
    pwa.deferredPrompt = null;
    if (outcome === "accepted") {
      markInstalled();
      return "accepted";
    }
    markDismissed();
    hideInstallButton();
    return "dismissed";
  }

  // --- UI wiring -----------------------------------------------------------

  function installButton() {
    return document.getElementById("installAppBtn");
  }

  function hideInstallButton() {
    const btn = installButton();
    if (btn) btn.hidden = true;
  }

  function markInstalled() {
    pwa.installed = true;
    hideInstallButton();
    const status = document.getElementById("pwaInstallStatus");
    if (status) status.textContent = "Installed — running as an app.";
  }

  function refreshInstallUi() {
    const btn = installButton();
    if (!btn) return;
    if (isStandalone()) { markInstalled(); return; }
    if (dismissedRecently()) { btn.hidden = true; return; }

    if (pwa.deferredPrompt) {
      btn.hidden = false;
      btn.textContent = "Install app";
      return;
    }
    // iOS never fires beforeinstallprompt; show the manual path instead of
    // pretending the button would do something.
    if (isIos()) {
      btn.hidden = false;
      btn.textContent = "How to install";
      return;
    }
    btn.hidden = true;
  }

  function toast(message, type) {
    // Reuse the app's toast container when present so styling stays consistent.
    const wrap = document.getElementById("toastContainer");
    if (!wrap) return;
    const el = document.createElement("div");
    el.className = `toast toast-${type || "info"}`;
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => { el.classList.add("hide"); setTimeout(() => el.remove(), 250); }, 4200);
  }

  function showUpdateBar(message, actionLabel, onAction) {
    let bar = document.getElementById("pwaUpdateBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "pwaUpdateBar";
      bar.className = "pwa-update-bar";
      bar.setAttribute("role", "status");
      const text = document.createElement("span");
      text.id = "pwaUpdateText";
      const action = document.createElement("button");
      action.type = "button";
      action.className = "btn btn-sm btn-primary";
      action.id = "pwaUpdateAction";
      const close = document.createElement("button");
      close.type = "button";
      close.className = "pwa-update-dismiss";
      close.setAttribute("aria-label", "Dismiss update notice");
      close.textContent = "×";
      close.addEventListener("click", () => bar.remove());
      bar.append(text, action, close);
      document.body.appendChild(bar);
    }
    bar.querySelector("#pwaUpdateText").textContent = message;
    const action = bar.querySelector("#pwaUpdateAction");
    action.textContent = actionLabel;
    action.onclick = onAction;
  }

  function wireInstallButton() {
    const btn = installButton();
    if (!btn) return;
    btn.addEventListener("click", () => { void promptInstall(); });
    whenInstallable(() => refreshInstallUi());
    refreshInstallUi();
    window.matchMedia?.("(display-mode: standalone)").addEventListener?.("change", refreshInstallUi);
    window.addEventListener("appinstalled", markInstalled);
  }

  // --- Connectivity --------------------------------------------------------

  function wireConnectivity() {
    const banner = () => document.getElementById("offlineBanner");

    function render() {
      const off = navigator.onLine === false;
      const el = banner();
      if (el) el.hidden = !off;
      document.body.classList.toggle("is-offline", off);
    }

    window.addEventListener("online", () => {
      render();
      // Re-verify against the backend rather than trusting the browser flag.
      window.dispatchEvent(new CustomEvent("aviator:connectivity-restored"));
    });
    window.addEventListener("offline", render);
    render();
  }

  function init() {
    wireInstallButton();
    wireConnectivity();
    // Register after load so it never competes with first paint.
    if (document.readyState === "complete") void register();
    else window.addEventListener("load", () => void register(), { once: true });
  }

  window.AppPwa = {
    init,
    promptInstall,
    refreshInstallUi,
    isStandalone,
    isIos,
    isInstalled: () => pwa.installed || isStandalone(),
    getRegistration: () => pwa.registration,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
