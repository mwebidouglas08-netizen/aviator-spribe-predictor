/*
 * Cinematic startup sequence.
 *
 * Constraints that shaped this:
 *
 *  - It must never block authentication restoration. The boot sequence runs
 *    concurrently with auth; this module only reports status and dismisses
 *    itself when told, or when its own safety timeout expires.
 *  - It must never get stuck. There is an absolute deadline (MAX_MS) after which
 *    the curtain lifts regardless of what the app is doing. A startup screen
 *    that can hang is worse than no startup screen.
 *  - It must not fake progress. There is no percentage. Each stage reflects a
 *    real initialization step, and the indicator is honestly indeterminate
 *    until those steps report in.
 *  - It must appear once per session, not on every navigation.
 *  - It must respect reduced-motion.
 *  - It must surface a real recovery message if initialization fails, rather
 *    than spinning forever.
 */
(() => {
  const SEEN_KEY = "aviator-startup-shown";
  const MIN_MS = 1850;   // long enough for the sequence to read as intentional
  const MAX_MS = 9000;   // hard ceiling: never block the app longer than this

  const prefersReducedMotion = () =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  const el = (id) => document.getElementById(id);

  let startedAt = 0;
  let dismissed = false;
  let deadlineTimer = null;
  let minTimer = null;

  function setStage(note) {
    const noteEl = el("startupNote");
    if (noteEl && note) noteEl.textContent = note;
  }

  function markStep(step) {
    // Steps render as a subtle checklist: each one reflects a real init phase.
    const node = document.querySelector(`[data-startup-step="${step}"]`);
    if (!node) return;
    node.classList.add("is-done");
  }

  function dismiss(reason) {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(deadlineTimer);
    clearTimeout(minTimer);

    const curtain = el("startupScreen");
    if (!curtain) return;

    const elapsed = Date.now() - startedAt;
    const wait = Math.max(0, MIN_MS - elapsed);

    const finish = () => {
      curtain.classList.add("is-leaving");
      document.body.classList.remove("startup-active");
      // Remove from the tab order / accessibility tree only after the fade.
      const cleanup = () => {
        curtain.hidden = true;
        curtain.remove();
        document.dispatchEvent(new CustomEvent("aviator:startup-complete", { detail: { reason } }));
      };
      if (prefersReducedMotion()) cleanup();
      else setTimeout(cleanup, 620);
    };

    if (prefersReducedMotion()) { finish(); return; }
    setTimeout(finish, wait);
  }

  /** Show a genuine failure message with a way out. */
  function fail(message, options = {}) {
    clearTimeout(deadlineTimer);
    const curtain = el("startupScreen");
    if (!curtain) return;

    const noteEl = el("startupNote");
    if (noteEl) {
      noteEl.textContent = message;
      noteEl.classList.add("is-error");
    }
    const spinner = el("startupIndicator");
    if (spinner) spinner.hidden = true;

    const actions = el("startupActions");
    if (actions) {
      actions.hidden = false;
      const retry = el("startupRetry");
      if (retry) {
        retry.hidden = false;
        retry.onclick = () => location.reload();
      }
      const cont = el("startupContinue");
      if (cont) {
        cont.hidden = options.allowContinue === false;
        cont.onclick = () => dismiss("user-continue-after-error");
      }
    }
  }

  function begin() {
    startedAt = Date.now();

    // Appears once per tab session. A reload or a deep link in the same session
    // skips straight to the app.
    let alreadyShown = false;
    try { alreadyShown = sessionStorage.getItem(SEEN_KEY) === "1"; } catch { /* storage blocked */ }
    try { sessionStorage.setItem(SEEN_KEY, "1"); } catch { /* storage blocked */ }

    const curtain = el("startupScreen");
    if (curtain && alreadyShown && !prefersReducedMotion()) {
      // Fast path: no animation on subsequent loads in this session.
      curtain.remove();
      document.body.classList.remove("startup-active");
      document.dispatchEvent(new CustomEvent("aviator:startup-complete", { detail: { reason: "repeat" } }));
      return;
    }

    document.body.classList.add("startup-active");

    if (prefersReducedMotion() && curtain) {
      // Keep the brand moment legible but skip all motion: show, mark steps,
      // then lift quickly.
      curtain.classList.add("reduced-motion");
    }

    setStage("Initializing console…");

    // The hard ceiling. If nothing else dismisses the curtain, this does.
    // The app behind it is fully interactive by then; the curtain is cosmetic.
    deadlineTimer = setTimeout(() => {
      dismiss("deadline");
    }, MAX_MS);
  }

  /** Called by the app as each real initialization phase completes. */
  function progress(step, note) {
    markStep(step);
    if (note) setStage(note);
  }

  window.AppStartup = {
    begin,
    progress,
    dismiss,
    fail,
    isReducedMotion: prefersReducedMotion,
  };
})();
