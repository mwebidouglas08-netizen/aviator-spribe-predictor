/* Aviator Simulation Console - frontend */
(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root=document) => Array.from(root.querySelectorAll(sel));
  const state = {
    snapshot: null,
    sessionId: null,
    txOffset: 0,
    txLimit: 20,
    txFilters: { q: "", type: "", outcome: "" },
    eventsSource: null,
    pollTimer: null,
    lastHistorySig: null,
    roundHistory: [],
    chartPoints: [],
  };

  function money(v) { const n = Number(v ?? 0); return n.toLocaleString("en-US", { style:"currency", currency:"USD" }); }
  function pct(v) { return `${Number(v||0).toFixed(0)}%`; }
  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function fmtTime(iso) { if (!iso) return "-"; const d = new Date(iso); return Number.isNaN(d.getTime()) ? "-" : d.toLocaleTimeString(); }
  function fmtDateTime(iso) { if (!iso) return "-"; const d = new Date(iso); return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString(); }

  function toast(message, type="info") {
    const wrap = $("toastContainer");
    const el = document.createElement("div");
    el.className = `toast toast-${type}`;
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => { el.classList.add("hide"); setTimeout(() => el.remove(), 250); }, 3200);
  }

  // Every request carries the verified Supabase access token. The backend
  // re-verifies it; the token is never trusted on its own.
  function authHeaders() {
    return (window.AppAuth && window.AppAuth.authHeaders) ? window.AppAuth.authHeaders() : {};
  }

  async function api(path, opts={}) {
    const res = await fetch(path, {
      method: opts.method || "GET",
      headers: {
        "content-type": "application/json",
        ...authHeaders(),
        ...(opts.headers||{}),
        ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin",
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error(data?.error || `Request failed (${res.status})`);
      err.status = res.status; err.data = data;
      if (res.status === 401) {
        err.message = "Your session has expired. Please sign in again.";
        if (window.AppShell && window.AppShell.onUnauthorized) window.AppShell.onUnauthorized();
      }
      throw err;
    }
    return data;
  }

  function newIdempotencyKey() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return `idem-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  const VIEW_TITLES = {overview:"Overview", simulation:"Live Simulation", risk:"Risk & Strategy", transactions:"Transactions", analytics:"Analytics", claimlab:"Claim Watcher Lab", settings:"Settings & Health"};

  function setView(name) {
    if (!VIEW_TITLES[name]) name = "overview";
    $$(".nav-item").forEach(btn => {
      const on = btn.dataset.view === name;
      btn.classList.toggle("active", on);
      if (on) btn.setAttribute("aria-current", "page"); else btn.removeAttribute("aria-current");
    });
    // Exactly one view visible: remove from every section, then add to the target.
    $$(".view").forEach(v => v.classList.toggle("active", v.id === `view-${name}`));
    $("pageTitle").textContent = VIEW_TITLES[name];
    if (window.location.hash !== `#${name}`) {
      try { history.replaceState(null, "", `#${name}`); } catch { window.location.hash = name; }
    }
    closeDrawer({ restoreFocus: false });
    window.scrollTo({ top: 0, behavior: "auto" });
    if (name === "transactions") loadTransactions();
    if (name === "settings") loadHealth();
    // Charts are sized from their container; re-measure once the view is laid out.
    requestAnimationFrame(() => {
      if (state.snapshot) renderCharts(state.snapshot);
      markScrollable();
    });
  }

  const mobileQuery = () => window.matchMedia("(max-width: 900px)").matches;
  const isDrawerOpen = () => $("sidebar").classList.contains("open");

  function openDrawer() {
    const sb = $("sidebar"), toggle = $("mobileNavToggle"), backdrop = $("navBackdrop");
    sb.classList.add("open");
    toggle.setAttribute("aria-expanded", "true");
    toggle.setAttribute("aria-label", "Close navigation");
    if (backdrop) { backdrop.hidden = false; requestAnimationFrame(() => backdrop.classList.add("visible")); }
    document.body.classList.add("nav-open");
    const current = sb.querySelector(".nav-item.active") || sb.querySelector(".nav-item");
    if (current) current.focus({ preventScroll: true });
  }

  function closeDrawer({ restoreFocus = true } = {}) {
    const sb = $("sidebar"), toggle = $("mobileNavToggle"), backdrop = $("navBackdrop");
    document.body.classList.remove("nav-open");
    if (!sb.classList.contains("open")) return;
    sb.classList.remove("open");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "Open navigation");
    if (backdrop) {
      backdrop.classList.remove("visible");
      setTimeout(() => { if (!isDrawerOpen()) backdrop.hidden = true; }, 200);
    }
    if (restoreFocus && mobileQuery()) toggle.focus({ preventScroll: true });
  }

  function bindNav() {
    $$(".nav-item").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.view)));
    $$("[data-goto]").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.goto)));
    const toggle = $("mobileNavToggle"), backdrop = $("navBackdrop"), sidebar = $("sidebar");
    toggle.addEventListener("click", () => { if (isDrawerOpen()) closeDrawer(); else openDrawer(); });
    if (backdrop) backdrop.addEventListener("click", () => closeDrawer());
    // Outside interaction closes the drawer.
    document.addEventListener("click", (e) => {
      if (!mobileQuery() || !isDrawerOpen()) return;
      if (!sidebar.contains(e.target) && !toggle.contains(e.target)) closeDrawer({ restoreFocus: false });
    });
    // Escape closes; Tab is trapped inside the open drawer.
    document.addEventListener("keydown", (e) => {
      if (!isDrawerOpen()) return;
      if (e.key === "Escape") { e.preventDefault(); closeDrawer(); return; }
      if (e.key !== "Tab") return;
      const focusable = $$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', sidebar)
        .filter(el => !el.disabled && el.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    // Growing past the breakpoint must never leave a stale drawer or scroll lock.
    window.addEventListener("resize", () => { if (!mobileQuery()) closeDrawer({ restoreFocus: false }); });
  }

  // The backend distinguishes more states than the original three-colour pill
  // could express. In particular:
  //   needs_reconciliation  the session is blocked pending a manual decision
  //   worker_offline        the desired state is running but no lease holder exists
  // Rendering either of those as a plain "RUNNING" would be a lie.
  const STATUS_META = {
    idle:       { label: "IDLE",        tone: "" },
    pending:    { label: "STARTING",    tone: "warn" },
    starting:   { label: "STARTING",    tone: "warn" },
    running:    { label: "RUNNING",     tone: "on" },
    paused:     { label: "PAUSED",      tone: "warn" },
    stopping:   { label: "STOPPING",    tone: "warn" },
    stopped:    { label: "STOPPED",     tone: "" },
    halted:     { label: "HALTED",      tone: "bad" },
    completed:  { label: "COMPLETED",   tone: "" },
    failed:     { label: "FAILED",      tone: "bad" },
    error:      { label: "ERROR",       tone: "bad" },
    needs_reconciliation: { label: "NEEDS RECONCILIATION", tone: "bad" },
  };

  function setStatusPill(status) {
    const dot = $("simStatusDot");
    const text = $("simStatusText");
    if (!dot || !text) return;
    const key = String(status || "stopped").toLowerCase();
    const meta = STATUS_META[key] || { label: key.toUpperCase(), tone: "" };
    text.textContent = meta.label;
    dot.className = "pill-dot " + meta.tone;
    text.title = key === "needs_reconciliation"
      ? "An interrupted round needs a manual reconciliation decision."
      : "";
  }

  /**
   * Report whether the worker is actually executing.
   *
   * A session can be "running" in the database while no worker process holds its
   * lease, in which case nothing is happening. This surfaces that distinction
   * instead of letting the dashboard imply activity that isn't occurring.
   */
  function renderWorkerState(snap) {
    const el = $("workerStateText");
    if (!el) return;
    const worker = snap.worker || {};
    const pending = snap.pendingCommand || null;
    const status = String(snap.session?.status || "stopped").toLowerCase();

    let label;
    let tone = "";
    if (pending) {
      label = `Command queued (${String(pending.type || "").toLowerCase()}) — awaiting worker`;
      tone = "warn";
    } else if (worker.state === "online" || worker.state === "healthy") {
      label = "Worker online";
      tone = "on";
    } else if (worker.state === "heartbeat") {
      // A driver heartbeated recently but holds no lease right now. That is the
      // normal steady state for the in-database engine, which releases its lease
      // between ticks, so this is genuinely online - not "no worker".
      label = "Worker online (heartbeat)";
      tone = "on";
    } else if (status === "running") {
      label = "Running, but no worker heartbeat — sim is not executing";
      tone = "bad";
    } else if (worker.state === "offline" || worker.state === "stale") {
      label = "Worker offline — controls will queue until it returns";
      tone = "bad";
    } else if (worker.state === "lease-expired") {
      // The backend reports this when a lease existed but its TTL passed without a
      // renewal, i.e. the worker died or was stopped. That is not "idle": idle means
      // nothing was ever asked of a worker. Saying "Worker idle" here would hide a
      // worker that stopped mid-session.
      label = "Worker stopped responding — last lease expired";
      tone = "bad";
    } else if (worker.heartbeatAt && !worker.workerId) {
      // A heartbeat with no current lease: it has run before but is not claiming work.
      label = "Worker idle (no active lease)";
    } else {
      label = "No worker has connected yet";
      tone = "warn";
    }
    el.textContent = label;
    el.className = "worker-state " + tone;
  }

  function renderSnapshot(snap) {
    state.snapshot = snap;
    const s = snap.session || {};
    const stats = snap.stats || {};
    const round = snap.round || {};
    const risk = snap.risk || {};
    const config = snap.config || {};
    const bal = Number(s.currentBalance ?? snap.balance ?? 0);
    const init = Number(s.initialBalance ?? snap.initialBalance ?? 0);
    const net = Number(s.sessionNet ?? stats.netProfit ?? 0);
    const status = (s.status || "stopped").toLowerCase();
    setStatusPill(status);
    renderWorkerState(snap);

    $("kpiBalance").textContent = money(bal);
    $("kpiBalanceMeta").textContent = `Initial ${money(init)}`;
    $("kpiNet").textContent = money(net);
    $("kpiNet").className = "kpi-value " + (net >= 0 ? "positive" : "negative");
    $("kpiNetMeta").textContent = stats.settledBets ? `Settled ${stats.settledBets} bets` : "No settled bets";
    $("kpiSettled").textContent = String(stats.settledBets ?? 0);
    $("kpiSettledMeta").textContent = `${stats.wins ?? 0} wins / ${stats.losses ?? 0} losses`;
    $("kpiWinRate").textContent = pct(stats.winRate ?? 0);
    $("kpiWinRateMeta").textContent = `Target ${Number(config.cashOutAt ?? 1.8).toFixed(2)}x`;
    $("kpiStrategy").textContent = config.strategy === "conservative" ? "Conservative" : "Fixed";
    $("kpiStrategyMeta").textContent = `Stake ${money(config.betAmount ?? 0)}`;
    $("kpiRisk").textContent = s.haltedReason ? "Halted" : "Active";
    $("kpiRisk").className = "kpi-value kpi-value-sm " + (s.haltedReason ? "negative" : "positive");
    $("kpiRiskMeta").textContent = s.haltedReason ? "Review limits" : "Limits enforced";

    const mult = Number(round.multiplier ?? 1).toFixed(2) + "x";
    $("overviewMultiplier").textContent = mult;
    $("overviewRoundInfo").textContent = round.roundId ? `Round ${round.roundId} · ${round.phase}` : "Waiting for simulation";
    $("overviewRoundId").textContent = round.roundId ?? "-";
    $("overviewPhase").textContent = round.phase ?? "IDLE";
    $("overviewRoundBadge").textContent = round.phase ?? "IDLE";
    $("overviewActiveBet").textContent = (snap.activeBet && snap.activeBet.status === "open") ? `${money(snap.activeBet.amount)} @ ${Number(snap.activeBet.cashOutAt).toFixed(2)}x` : "None";
    $("overviewSessionStatus").textContent = (s.status || "stopped");

    $("liveMultiplier").textContent = mult;
    $("liveRoundLabel").textContent = round.roundId ? `Round ${round.roundId} · ${round.phase}` : "Round - · Waiting";
    $("livePhaseBadge").textContent = round.phase ?? "IDLE";
    $("liveStatusLine").textContent = snap.lastEvent || "Ready.";
    $("monPhase").textContent = round.phase ?? "IDLE";
    $("monRound").textContent = round.roundId ?? "-";
    $("monBets").textContent = String(s.sessionBets ?? 0);
    $("monLosses").textContent = String(s.consecutiveLosses ?? 0);
    $("monNet").textContent = money(net);
    $("monNet").className = net >= 0 ? "positive" : "negative";
    $("monHalt").textContent = s.haltedReason || "None";

    renderActiveBet(snap);
    renderRisk(snap);
    renderHistory(snap);
    renderCharts(snap);
    renderAnalyticsSummary(snap);
    renderEvents(snap);
    updateControls(snap);
    pushRoundHistory(round);
    renderRoundHistory();
    renderLiveCurve(round);
  }

  function updateControls(snap) {
    const running = !!snap.botEnabled;
    const status = snap.session?.status || "stopped";
    $("startBtn").disabled = running;
    $("overviewStartBtn").disabled = running;
    $("stopBtn").disabled = !running && status !== "running";
    $("overviewStopBtn").disabled = !running && status !== "running";
    $("pauseBtn").disabled = !running && status !== "running";
  }

  function renderActiveBet(snap) {
    const bet = snap.activeBet;
    const open = bet && bet.status === "open";
    $("activeBetEmpty").style.display = open ? "none" : "block";
    $("activeBetDetails").style.display = open ? "grid" : "none";
    if (!open) return;
    const current = Number(snap.round?.multiplier ?? bet.currentMultiplier ?? 1);
    $("betRound").textContent = String(bet.roundNumber ?? "-");
    $("betStake").textContent = money(bet.amount);
    $("betTarget").textContent = `${Number(bet.cashOutAt).toFixed(2)}x`;
    $("betCurrent").textContent = `${current.toFixed(2)}x`;
    $("betPayout").textContent = money(Number(bet.amount) * Number(bet.cashOutAt));
  }

  function renderRisk(snap) {
    const s = snap.session || {};
    const c = snap.config || {};
    $("riskSessionStatus").textContent = s.status || "stopped";
    $("riskHaltReason").textContent = s.haltedReason || "None";
    $("riskBets").textContent = `${s.sessionBets ?? 0} / ${c.maxBetsPerSession ?? "-"}`;
    $("riskConsec").textContent = `${s.consecutiveLosses ?? 0} / ${c.maxConsecutiveLosses ?? "-"}`;
    $("riskNet").textContent = money(s.sessionNet ?? 0);
    $("riskLossLimit").textContent = money(c.maxSessionLoss ?? 0);
    $("riskProfitLimit").textContent = money(c.maxSessionProfit ?? 0);
    $("riskReserve").textContent = money(c.minBalanceReserve ?? 0);
    const halted = Boolean(s.haltedReason);
    $("riskBadge").textContent = halted ? "HALTED" : "ACTIVE";
    $("riskBadge").className = "panel-badge " + (halted ? "bad" : "");
    const unresolved = s.activeBet && s.activeBet.status === "needs_reconciliation";
    $("reconcileBox").style.display = unresolved ? "block" : "none";

    const form = $("settingsForm");
    if (form && !form.matches(":focus-within")) {
      for (const [k,v] of Object.entries(c)) {
        if (form.elements[k] && form.elements[k].value !== String(v)) form.elements[k].value = String(v);
      }
    }
  }

  function renderHistory(snap) {
    const items = (snap.history || []).slice(0, 8);
    if (!items.length) { $("overviewActivity").innerHTML = '<div class="empty-state small">No activity yet.</div>'; return; }
    $("overviewActivity").innerHTML = items.map(item => `
      <div class="activity-item">
        <span class="activity-dot ${esc(item.type || "info")}"></span>
        <div class="activity-body">
          <div class="activity-msg">${esc(item.message || "")}</div>
          <div class="activity-time">${esc(fmtTime(item.timestamp))}</div>
        </div>
      </div>`).join("");
  }

  // Reveal the scroll hint only when a table genuinely overflows its container.
  function markScrollable() {
    $$(".table-wrap").forEach(wrap => {
      const overflows = wrap.scrollWidth > wrap.clientWidth + 1;
      wrap.classList.toggle("is-scrollable", overflows);
      const hint = wrap.nextElementSibling;
      if (hint && hint.classList.contains("table-hint")) hint.hidden = !overflows;
    });
  }

  function renderEvents(snap) {
    const items = (snap.events || []).slice(0, 20);
    if (!items.length) { $("eventsTableBody").innerHTML = '<tr><td colspan="4" class="empty-cell">No events yet.</td></tr>'; return; }
    $("eventsTableBody").innerHTML = items.map(e => `<tr>
      <td>${esc(fmtDateTime(e.created_at || e.timestamp))}</td>
      <td><span class="level-pill level-${esc(e.level||'info')}">${esc(e.level||'info')}</span></td>
      <td>${esc(e.event_type || e.type || "-")}</td>
      <td class="msg-cell">${esc(e.message || "")}</td>
    </tr>`).join("");
    markScrollable();
  }

  function pushRoundHistory(round) {
    if (!round || !round.roundId || round.phase !== "ENDED") return;
    const last = state.roundHistory[0];
    if (last && last.roundId === round.roundId) return;
    // We don't know crashAt unless ended; but server only includes crashAt on ended round public snapshot.
    const crash = Number(round.crashAt ?? round.multiplier ?? 0);
    if (!Number.isFinite(crash) || crash <= 0) return;
    state.roundHistory.unshift({ roundId: round.roundId, crashAt: crash, at: Date.now() });
    state.roundHistory = state.roundHistory.slice(0, 20);
  }

  function renderRoundHistory() {
    const items = state.roundHistory;
    if (!items.length) { $("roundHistory").innerHTML = '<span class="muted small">No rounds yet.</span>'; return; }
    $("roundHistory").innerHTML = items.map(item => `<span class="round-chip ${item.crashAt >= 2 ? 'good' : item.crashAt < 1.5 ? 'bad' : ''}">${Number(item.crashAt).toFixed(2)}x</span>`).join("");
  }

  function renderLiveCurve(round) {
    const m = Number(round?.multiplier ?? 1);
    // simple curve points based on current multiplier
    const maxX = 600, maxY = 220, minY = 20;
    const progress = Math.min(1, Math.max(0, (m - 1) / 8));
    const x = progress * maxX;
    const y = maxY - (Math.log(Math.max(1, m)) / Math.log(10)) * 110;
    const yy = Math.min(maxY, Math.max(minY, y));
    const path = `M0 ${maxY} Q ${Math.max(20,x*0.5)} ${maxY} ${Math.max(1,x)} ${yy}`;
    const fill = `M0 ${maxY} Q ${Math.max(20,x*0.5)} ${maxY} ${Math.max(1,x)} ${yy} L ${Math.max(1,x)} ${maxY} Z`;
    $("liveCurve").setAttribute("d", path);
    $("liveCurveFill").setAttribute("d", fill);
  }

  function computeBalanceSeries(snap) {
    const txs = (snap.transactions || []).slice().reverse(); // chronological
    const points = [];
    let bal = Number(snap.session?.initialBalance ?? snap.initialBalance ?? 1000);
    points.push({ t: 0, balance: bal, label: "Start" });
    for (const tx of txs) {
      if (tx.balance_after != null) bal = Number(tx.balance_after);
      else if (tx.balanceAfter != null) bal = Number(tx.balanceAfter);
      points.push({ t: points.length, balance: bal, label: tx.transaction_type || tx.type || "" });
    }
    if (points.length === 1) points.push({ t: 1, balance: bal, label: "Now" });
    return points.slice(-60);
  }

  // Charts are drawn in *device* pixels: the viewBox matches the measured box,
  // so 1 SVG unit === 1 CSS px. That keeps labels readable on a 320px phone
  // and avoids the distortion a stretched 800-unit viewBox would cause.
  // Compact tick label (1.2k) so the Y gutter stays narrow on phones.
  // One unit for the whole axis (all "12.4k" or all plain) and precision that
  // follows the tick gap, so neighbouring labels can never read identically.
  function axisMoney(v, step, useK) {
    const n = Number(v) || 0;
    const gap = Math.abs(Number(step) || 0);
    if (useK) {
      const d = gap / 1000 >= 1 ? 0 : gap / 1000 >= 0.1 ? 1 : 2;
      return `${(n / 1000).toFixed(d)}k`;
    }
    const d = gap >= 10 ? 0 : gap >= 1 ? 1 : 2;
    return n.toFixed(d);
  }

  function chartBox(svg, fallbackH) {
    const box = svg.parentElement ? svg.parentElement.getBoundingClientRect() : {width: 0};
    const w = Math.max(280, Math.round(box.width || svg.clientWidth || 600));
    const h = Math.max(120, Math.round(svg.clientHeight || fallbackH));
    return { w, h };
  }

  function renderLineChart(svgId, points, valueKey="balance") {
    const svg = $(svgId);
    if (!svg) return;
    const { w, h } = chartBox(svg, 220);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    const pts = (points || []).filter(p => Number.isFinite(Number(p[valueKey])));
    if (pts.length < 2) {
      svg.innerHTML = `<text x="${w / 2}" y="${h / 2}" text-anchor="middle" fill="#6f7f92" font-size="12" font-family="inherit">Not enough history yet.</text>`;
      return;
    }
    const pad = { l: Math.min(64, Math.max(44, Math.round(w * 0.13))), r: 12, t: 16, b: 24 };
    const vals = pts.map(p => Number(p[valueKey]));
    const rawMin = Math.min(...vals), rawMax = Math.max(...vals);
    // A flat balance has zero range; pad it so the line sits mid-chart
    // instead of collapsing onto an edge.
    const pad0 = (rawMax - rawMin) < 0.01 ? Math.max(1, Math.abs(rawMax) * 0.02) : 0;
    const min = rawMin - pad0, max = rawMax + pad0;
    const span = Math.max(0.01, max - min);
    const x = (i) => pad.l + (i * (w - pad.l - pad.r) / Math.max(1, pts.length - 1));
    const y = (v) => pad.t + ((max - v) * (h - pad.t - pad.b) / span);
    const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(Number(p[valueKey])).toFixed(1)}`).join(" ");
    const area = `${line} L ${x(pts.length - 1).toFixed(1)} ${(h - pad.b).toFixed(1)} L ${x(0).toFixed(1)} ${(h - pad.b).toFixed(1)} Z`;
    // Four horizontal rules whose labels shrink to fit the gutter.
    const useK = Math.max(Math.abs(max), Math.abs(min)) >= 10000;
    const grid = [0, 1 / 3, 2 / 3, 1].map(t => {
      const gy = pad.t + (h - pad.t - pad.b) * t;
      const gv = max - span * t;
      const label = axisMoney(gv, span / 3, useK);
      return `<line x1="${pad.l}" y1="${gy.toFixed(1)}" x2="${w - pad.r}" y2="${gy.toFixed(1)}" stroke="#243041" stroke-width="1"/>
        <text x="${pad.l - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" fill="#7f8ea1" font-size="10" font-family="var(--mono)">${label}</text>`;
    }).join("");
    const last = pts[pts.length - 1];
    const cx = x(pts.length - 1).toFixed(1), cy = y(Number(last[valueKey])).toFixed(1);
    svg.innerHTML = `
      <defs><linearGradient id="balGrad-${svgId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#D4A853" stop-opacity="0.28"/><stop offset="100%" stop-color="#D4A853" stop-opacity="0"/></linearGradient></defs>
      ${grid}
      <path d="${area}" fill="url(#balGrad-${svgId})"></path>
      <path d="${line}" fill="none" stroke="#D4A853" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"></path>
      <circle cx="${cx}" cy="${cy}" r="3.5" fill="#D4A853"/>
    `;
  }

  function renderWinLossChart(snap) {
    const svg = $("analyticsWinLossChart");
    if (!svg) return;
    const wins = Number(snap.stats?.wins ?? 0);
    const losses = Number(snap.stats?.losses ?? 0);
    const { w, h } = chartBox(svg, 260);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    const settled = wins + losses;
    const pad = { l: 16, r: 16, t: 34, b: 40 };
    const baseY = h - pad.b;
    const plotH = Math.max(60, baseY - pad.t);
    const maxV = Math.max(1, wins, losses);
    const scale = (v) => (v / maxV) * plotH;
    // Bars are a fraction of the plot width so they never collide on narrow screens.
    const slot = (w - pad.l - pad.r) / 2;
    const bw = Math.max(38, Math.min(120, slot * 0.55));
    const cx = (i) => pad.l + slot * (i + 0.5);
    const h1 = scale(wins), h2 = scale(losses);
    const winRate = settled ? Math.round((wins / settled) * 100) : 0;
    svg.innerHTML = `
      <line x1="${pad.l}" y1="${baseY}" x2="${w - pad.r}" y2="${baseY}" stroke="#2A3441"/>
      <rect x="${(cx(0) - bw / 2).toFixed(1)}" y="${(baseY - h1).toFixed(1)}" width="${bw.toFixed(1)}" height="${h1.toFixed(1)}" rx="4" fill="#5FB38A" opacity="0.85"></rect>
      <rect x="${(cx(1) - bw / 2).toFixed(1)}" y="${(baseY - h2).toFixed(1)}" width="${bw.toFixed(1)}" height="${h2.toFixed(1)}" rx="4" fill="#D96C6C" opacity="0.85"></rect>
      <text x="${cx(0).toFixed(1)}" y="${Math.max(pad.t - 6, baseY - h1 - 9).toFixed(1)}" text-anchor="middle" fill="#E7EDF5" font-size="13" font-weight="600">${wins}</text>
      <text x="${cx(1).toFixed(1)}" y="${Math.max(pad.t - 6, baseY - h2 - 9).toFixed(1)}" text-anchor="middle" fill="#E7EDF5" font-size="13" font-weight="600">${losses}</text>
      <text x="${cx(0).toFixed(1)}" y="${h - 14}" text-anchor="middle" fill="#9AA8B7" font-size="11">Wins</text>
      <text x="${cx(1).toFixed(1)}" y="${h - 14}" text-anchor="middle" fill="#9AA8B7" font-size="11">Losses</text>
      <text x="${w / 2}" y="16" text-anchor="middle" fill="#7f8ea1" font-size="11">Settled bets: ${settled} · Win rate: ${winRate}%</text>
    `;
  }

  function renderCharts(snap) {
    const points = computeBalanceSeries(snap);
    renderLineChart("overviewBalanceChart", points, "balance");
    renderLineChart("analyticsBalanceChart", points, "balance");
    renderWinLossChart(snap);
  }

  function renderAnalyticsSummary(snap) {
    const st = snap.stats || {};
    const s = snap.session || {};
    $("anTotalTx").textContent = String(st.totalTransactions ?? 0);
    $("anSettled").textContent = String(st.settledBets ?? 0);
    $("anWins").textContent = String(st.wins ?? 0);
    $("anLosses").textContent = String(st.losses ?? 0);
    $("anWinRate").textContent = pct(st.winRate ?? 0);
    $("anNet").textContent = money(st.netProfit ?? 0);
    $("anNet").className = (st.netProfit ?? 0) >= 0 ? "positive" : "negative";
    const avg = st.settledBets ? (Number(st.netProfit||0) / st.settledBets) : 0;
    $("anAvg").textContent = money(avg);
    $("anAvg").className = avg >= 0 ? "positive" : "negative";
    $("anBalance").textContent = money(s.currentBalance ?? snap.balance ?? 0);
  }

  async function loadState() {
    const sessionId = state.sessionId ? `&sessionId=${encodeURIComponent(state.sessionId)}` : "";
    const res = await api(`/api/state?txLimit=60${sessionId}`);
    const payload = res && res.data ? res.data : res;
    const snap = window.SupabaseState
      ? window.SupabaseState.toSnapshot(payload, state.snapshot)
      : payload;
    if (snap && snap.session && snap.session.id) state.sessionId = snap.session.id;
    renderSnapshot(snap);
    return snap;
  }

  async function loadTransactions() {
    const params = new URLSearchParams();
    params.set("transactions", String(state.txLimit));
    if (state.sessionId) params.set("sessionId", state.sessionId);
    const res = await api(`/api/history?${params.toString()}`);
    const history = res && res.data ? res.data : res;
    let items = history.transactions || [];
    // Filtering happens client-side over the authenticated, already-scoped page.
    if (state.txFilters.type) items = items.filter(t => t.transaction_type === state.txFilters.type);
    if (state.txFilters.outcome) items = items.filter(t => (t.outcome || "") === state.txFilters.outcome);
    if (state.txFilters.q) {
      const q = state.txFilters.q.toLowerCase();
      items = items.filter(t => String(t.transaction_type || "").toLowerCase().includes(q)
        || String(t.outcome || "").toLowerCase().includes(q));
    }
    const data = { items, total: history.transactionTotal ?? items.length };
    $("txTableBody").innerHTML = items.length ? items.map(tx => {
      const amount = tx.amount ?? tx.credit ?? null;
      const net = tx.net;
      const outcome = tx.outcome || (tx.transaction_type === "BET_SETTLED" ? (Number(net) > 0 ? "WIN":"LOSS") : "-");
      return `<tr>
        <td>${esc(fmtDateTime(tx.created_at || tx.timestamp))}</td>
        <td>${esc(tx.transaction_type || tx.type || "-")}</td>
        <td>${esc(tx.round_number ?? tx.roundId ?? "-")}</td>
        <td>${amount == null ? "-" : esc(money(amount))}</td>
        <td>${tx.multiplier ? esc(Number(tx.multiplier).toFixed(2) + "x") : "-"}</td>
        <td class="${Number(net) > 0 ? "positive" : Number(net) < 0 ? "negative" : ""}">${net == null ? "-" : esc(money(net))}</td>
        <td>${(tx.balance_after ?? tx.balanceAfter) == null ? "-" : esc(money(tx.balance_after ?? tx.balanceAfter))}</td>
        <td>${esc(outcome)}</td>
      </tr>`;
    }).join("") : '<tr><td colspan="8" class="empty-cell">No matching transactions.</td></tr>';
    const total = Number(data.total ?? items.length);
    $("txCount").textContent = `${total} record${total === 1 ? "" : "s"}`;
    const page = Math.floor(state.txOffset / state.txLimit) + 1;
    const pages = Math.max(1, Math.ceil(total / state.txLimit));
    $("txPageInfo").textContent = `Page ${page} of ${pages}`;
    $("txPrevBtn").disabled = state.txOffset <= 0;
    $("txNextBtn").disabled = state.txOffset + state.txLimit >= total;
    markScrollable();
  }

  async function loadHealth() {
    try {
      const h = await api("/api/health");
      $("healthApi").textContent = h.ok ? "Healthy" : "Degraded";
      $("healthApi").className = h.ok ? "positive" : "negative";
      $("healthStore").textContent = `${h.checks?.store?.type || "-"} (${h.checks?.store?.ok ? "ok":"error"})`;
      $("healthSession").textContent = h.checks?.session?.id ? `${h.checks.session.status} (${h.checks.session.id.slice(0,8)})` : "No session";
      $("healthSimulator").textContent = h.checks?.simulator?.running ? `Running (round ${h.checks.simulator.round ?? "-"})` : "Stopped";
      $("healthUpdated").textContent = fmtDateTime(h.timestamp);
    } catch (e) {
      $("healthApi").textContent = "Unavailable";
      $("healthApi").className = "negative";
    }
  }

  function bindActions() {
    /**
     * Send a simulation command, then re-read authoritative state.
     *
     * The click does NOT put the UI into a "running" state. The server replies
     * 202 Accepted; the worker applies the change asynchronously. We refresh
     * from the database so the dashboard never claims a state that has not
     * actually happened. `pollCommand` then watches the command to completion.
     */
    async function sendCommand(action, body = {}, successMessage) {
      const verb = action.charAt(0).toUpperCase() + action.slice(1);
      try {
        const res = await api(`/api/simulation/${action}`, {
          method: "POST",
          body,
          idempotencyKey: newIdempotencyKey(),
        });
        const payload = res && res.data !== undefined ? res.data : res;
        toast(`${verb} command queued. Applying…`);
        await loadState();
        if (payload?.command?.id) pollCommand(payload.command.id, successMessage);
      } catch (e) {
        toast(e.message, "error");
      }
    }

    /**
     * Poll a single command until the worker reaches a terminal state.
     * Gives up after ~30s so a missing worker degrades to a readable message
     * instead of an infinite spinner.
     */
    function pollCommand(commandId, successMessage) {
      let attempts = 0;
      const tick = async () => {
        attempts += 1;
        try {
          const res = await api(`/api/command-status?commandId=${encodeURIComponent(commandId)}`);
          const payload = res && res.data ? res.data : res;
          const cmd = payload?.commands?.[0];
          if (!cmd) return;
          if (cmd.status === "completed") {
            toast(successMessage || `${cmd.type} applied.`);
            await loadState();
            return;
          }
          if (cmd.status === "failed") {
            toast(cmd.error || `${cmd.type} failed.`, "error");
            await loadState();
            return;
          }
          if (cmd.status === "cancelled") {
            toast(`${cmd.type} was cancelled.`, "error");
            await loadState();
            return;
          }
          if (attempts >= 20) {
            toast(`${cmd.type} is still queued — the worker has not claimed it yet.`, "error");
            await loadState();
            return;
          }
          await loadState();
          setTimeout(tick, 1500);
        } catch {
          if (attempts < 20) setTimeout(tick, 2000);
        }
      };
      setTimeout(tick, 900);
    }

    $("startBtn").addEventListener("click", () => sendCommand("start", {}, "Simulation started."));
    $("overviewStartBtn").addEventListener("click", () => $("startBtn").click());
    $("stopBtn").addEventListener("click", () => sendCommand("stop", {}, "Simulation stopped."));
    $("overviewStopBtn").addEventListener("click", () => $("stopBtn").click());
    $("pauseBtn").addEventListener("click", () => sendCommand("pause", {}, "Simulation paused."));
    $("resetBtn").addEventListener("click", () => {
      if (!confirm("Reset the paper session? History is preserved; a fresh simulated balance is seeded.")) return;
      sendCommand("reset", {}, "Session reset.");
    });
    $("settingsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const raw = Object.fromEntries(fd.entries());
      // Numeric fields must be numbers before they reach zod on the server.
      const config = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k === "strategy") { config[k] = v; continue; }
        const n = Number(v);
        if (Number.isFinite(n) && v !== "") config[k] = n;
      }
      try {
        const res = await api("/api/config", {
          method: "POST",
          body: { sessionId: state.sessionId, config },
          idempotencyKey: newIdempotencyKey(),
        });
        const payload = res && res.data !== undefined ? res.data : res;
        toast("Configuration queued. Applying…");
        await loadState();
        if (payload?.command?.id) pollCommand(payload.command.id, "Configuration saved.");
      } catch (err) {
        toast(err.message, "error");
      }
    });
    $("reconcileBtn").addEventListener("click", () => {
      if (!confirm("Void the unresolved bet and return its stake? This records an adjustment and never invents a round outcome.")) return;
      sendCommand("reconcile", {}, "Unresolved bet reconciled.");
    });
    $("txApplyBtn").addEventListener("click", async () => {
      state.txFilters.q = $("txSearch").value.trim();
      state.txFilters.type = $("txTypeFilter").value;
      state.txFilters.outcome = $("txOutcomeFilter").value;
      state.txOffset = 0;
      try { await loadTransactions(); } catch(e){ toast(e.message,"error"); }
    });
    $("txPrevBtn").addEventListener("click", async () => { state.txOffset = Math.max(0, state.txOffset - state.txLimit); await loadTransactions().catch(e=>toast(e.message,"error")); });
    $("txNextBtn").addEventListener("click", async () => { state.txOffset += state.txLimit; await loadTransactions().catch(e=>toast(e.message,"error")); });
    /**
     * Export the user's own data.
     *
     * This used to call /api/export, which exists in server.js but has no Vercel
     * function — so the button produced a 404 in production. It now composes the
     * download from the same authenticated endpoints the UI already reads, which
     * means it works identically in both runtimes and can only ever export the
     * caller's own rows.
     */
    $("exportJsonBtn").addEventListener("click", async () => {
      const btn = $("exportJsonBtn");
      const original = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Exporting…";
      try {
        const [stateRes, historyRes] = await Promise.all([
          api(`/api/state${state.sessionId ? `?sessionId=${encodeURIComponent(state.sessionId)}` : ""}`),
          api(`/api/history?transactions=200&rounds=200&events=200${state.sessionId ? `&sessionId=${encodeURIComponent(state.sessionId)}` : ""}`),
        ]);
        const payload = {
          exportedAt: new Date().toISOString(),
          source: "aviator-simulation-console",
          note: "Simulated credits only. No real-money data is included.",
          user: stateRes?.data?.user ?? null,
          session: stateRes?.data?.session ?? null,
          stats: stateRes?.data?.stats ?? null,
          config: stateRes?.data?.config ?? null,
          transactions: historyRes?.data?.transactions ?? [],
          rounds: historyRes?.data?.rounds ?? [],
          events: historyRes?.data?.events ?? [],
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], {type:"application/json"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `aviator-sim-export-${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toast("Export downloaded.", "info");
      } catch(e){
        toast(e.message || "Export failed.", "error");
      } finally {
        btn.disabled = false;
        btn.textContent = original;
      }
    });
    $("refreshHealthBtn").addEventListener("click", () => loadHealth().catch(e=>toast(e.message,"error")));
  }

  function startClock() {
    const tick = () => { $("clockPill").textContent = new Date().toLocaleTimeString(); };
    tick(); setInterval(tick, 1000);
  }

  function connectEvents() {
    if (state.eventsSource) { try { state.eventsSource.close(); } catch {} }
    state.eventsSource = null;
    // Stop any polling fallback that was previously started. Without this, a
    // session that first fell back to polling and later regained SSE would keep
    // both the stream and the 2s poll running, doubling every refresh.
    stopPolling();
    if (!("EventSource" in window)) { startPolling(); return; }
    const es = new EventSource("/api/events");
    state.eventsSource = es;
    es.onmessage = (ev) => {
      try { const snap = JSON.parse(ev.data); renderSnapshot(snap); } catch {}
    };
    es.onerror = () => {
      // fallback to polling silently
      try { es.close(); } catch {}
      state.eventsSource = null;
      startPolling();
    };
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(() => { loadState().catch(()=>{}); }, 2000);
  }

  function stopPolling() {
    if (!state.pollTimer) return;
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  function bindChartResize() {
    let timer = null;
    window.addEventListener("resize", () => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (state.snapshot) renderCharts(state.snapshot); markScrollable(); }, 150);
    });
  }

  // --- Authentication gate (Supabase mode only) ---
  //
  // In local file mode Auth is not configured, so the gate never appears and the
  // dashboard behaves exactly as before. When Supabase IS configured, the
  // dashboard is not populated at all until a verified session exists: no
  // placeholder balances, no stale figures.
  const AuthGate = {
    mode: "signin",
    mounted: false,

    mount() {
      if (this.mounted) return;
      this.mounted = true;
      const tabs = [$("authTabSignIn"), $("authTabSignUp")];
      tabs.forEach((tab) => tab && tab.addEventListener("click", () => this.setMode(tab.dataset.mode)));
      $("authForm")?.addEventListener("submit", (e) => this.submit(e));
      $("authForgotBtn")?.addEventListener("click", () => this.forgot());
    },

    setMode(mode) {
      this.mode = mode;
      const isSignUp = mode === "signup";
      const tabs = [$("authTabSignIn"), $("authTabSignUp")];
      tabs.forEach((tab) => {
        const on = tab?.dataset.mode === mode;
        tab?.classList.toggle("active", on);
        tab?.setAttribute("aria-selected", String(on));
      });
      const userField = $("authUsernameField");
      if (userField) userField.hidden = !isSignUp;
      const pw = $("authPassword");
      if (pw) pw.setAttribute("autocomplete", isSignUp ? "new-password" : "current-password");
      const submit = $("authSubmitBtn");
      if (submit) submit.textContent = isSignUp ? "Create account" : "Sign in";
      this.message("error", "");
      this.message("info", "");
    },

    message(kind, text) {
      const el = kind === "error" ? $("authError") : $("authInfo");
      if (!el) return;
      if (!text) { el.hidden = true; el.textContent = ""; return; }
      el.textContent = text;
      el.hidden = false;
    },

    show(reason) {
      this.mount();
      const gate = $("authGate");
      const app = $("app");
      if (gate) gate.hidden = false;
      if (app) app.setAttribute("aria-hidden", "true");
      document.body.classList.add("auth-required");
      if (reason) this.message("info", reason);
    },

    hide() {
      const gate = $("authGate");
      const app = $("app");
      if (gate) gate.hidden = true;
      if (app) app.removeAttribute("aria-hidden");
      document.body.classList.remove("auth-required");
    },

    async submit(e) {
      e.preventDefault();
      const email = ($("authEmail")?.value || "").trim();
      const password = $("authPassword")?.value || "";
      const username = ($("authUsername")?.value || "").trim();
      if (!email || !password) return this.message("error", "Email and password are required.");
      if (password.length < 6) return this.message("error", "Password must be at least 6 characters.");

      const btn = $("authSubmitBtn");
      const label = btn?.textContent;
      if (btn) { btn.disabled = true; btn.textContent = "Please wait…"; }
      this.message("error", "");
      try {
        if (this.mode === "signup") {
          const result = await window.AppAuth.signUp(email, password, username || undefined);
          if (result.needsConfirmation) {
            this.message("info", "Check your email to confirm the account, then sign in.");
            this.setMode("signin");
            return;
          }
          await this.afterAuth();
        } else {
          await window.AppAuth.signIn(email, password);
          await this.afterAuth();
        }
      } catch (err) {
        this.message("error", err.message || "Authentication failed.");
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = label || "Sign in"; }
      }
    },

    async forgot() {
      const email = ($("authEmail")?.value || "").trim();
      if (!email) return this.message("error", "Enter your email address first.");
      try {
        await window.AppAuth.resetPassword(email);
        this.message("info", "Password reset link sent. Check your email.");
      } catch (err) {
        this.message("error", err.message || "Could not send the reset link.");
      }
    },

    async afterAuth() {
      this.hide();
      // Re-read everything from the database as the newly authenticated user.
      state.snapshot = null;
      state.sessionId = null;
      state.txOffset = 0;
      await loadState().catch((err) => toast(err.message || "Failed to load your data.", "error"));
      await loadHealth().catch(() => {});
      connectEvents();
    },
  };
  window.AppShell = {
    onUnauthorized: () => AuthGate.show("Your session expired. Please sign in again."),
  };

  async function boot() {
    if (window.AppStartup) window.AppStartup.begin();
    bindNav();
    bindActions();
    bindChartResize();
    const initial = (window.location.hash || "").replace("#", "");
    setView(VIEW_TITLES[initial] ? initial : "overview");
    window.addEventListener("hashchange", () => {
      const next = (window.location.hash || "").replace("#", "");
      if (VIEW_TITLES[next]) setView(next);
    });
    bindClaimLab();
    startClock();

    const startup = window.AppStartup;
    startup?.progress("config", "Configuration loaded.");

    // Authentication is decided by the server, not by hiding a button.
    // Each stage reports to the startup screen so its checklist reflects real
    // work rather than a timer.
    let auth;
    try {
      auth = window.AppAuth ? await window.AppAuth.init() : { authenticated: true, configured: false, ready: true };
    } catch (error) {
      // A failed auth bootstrap is a genuine initialization failure: say so
      // instead of spinning forever.
      startup?.fail("Could not verify your session. Check your connection and try again.");
      return;
    }

    if (auth.configured) {
      AuthGate.mount();
      if (!auth.authenticated) {
        startup?.progress("auth", "Sign-in required.");
        startup?.dismiss("signed-out");
        AuthGate.show();
        $("envAuthMode").textContent = "Supabase (signed out)";
        return;
      }
      startup?.progress("auth", "Session verified.");
      $("envAuthMode").textContent = "Supabase";
      $("envSupabase").textContent = "Yes";
      $("envPersistence").textContent = "Supabase Postgres (RLS)";
      window.AppAuth.onChange((next) => {
        if (!next.authenticated) {
          // Drop the live stream and any poller so a signed-out tab cannot keep
          // receiving or re-requesting the previous user's session state.
          if (state.eventsSource) { try { state.eventsSource.close(); } catch {} state.eventsSource = null; }
          stopPolling();
          state.snapshot = null;
          state.sessionId = null;
          AuthGate.show("Signed out.");
        }
      });
    } else {
      startup?.progress("auth", "Local mode.");
    }

    try {
      await loadState();
      startup?.progress("state", "State loaded.");
    } catch (error) {
      toast(error.message || "Failed to load state.", "error");
      // The dashboard is still usable (controls will report their own errors),
      // so don't trap the user behind the curtain — but do tell them why the
      // figures are missing.
      startup?.fail("Could not load your simulation state. The console is reachable but the data service is not.", { allowContinue: true });
    }

    await loadHealth().catch(() => {});
    startup?.dismiss("ready");

    // Connectivity recovery: re-read authoritative state when the network
    // returns, and never render cached figures as if they were live.
    window.addEventListener("aviator:connectivity-restored", () => {
      loadState().catch(() => {});
      loadHealth().catch(() => {});
    });

    connectEvents();
  }

  // --- Claim watcher lab (local only) ---
  function bindClaimLab() {
    const root = $("claimTestArea");
    const enabledInput = $("claimWatcherEnabled");
    if (!root || !enabledInput || !window.MutationObserver) return;
    const SELECTOR = "button.btn.claim-btn.ng-star-inserted, div.btn.btn-success.btn-continue";
    const processed = new WeakSet();
    const pending = [];
    let observer = null;
    let enabled = false;
    let lastClick = 0;
    let timer = null;
    let lifecycleId = 0;
    let detected = 0;
    let clicked = 0;
    let acknowledged = 0;

    const cooldown = () => Math.max(400, Math.min(1000, Number($("claimCooldown").value) || 600));
    function log(message) {
      const box = $("claimEventLog");
      const row = document.createElement("div");
      row.textContent = `${new Date().toLocaleTimeString()} - ${message}`;
      box.prepend(row);
      while (box.children.length > 15) box.lastElementChild.remove();
    }
    function update() {
      $("claimDetected").textContent = String(detected);
      $("claimClicked").textContent = String(clicked);
      $("claimWaiting").textContent = String(pending.length);
      $("claimWatcherStatus").textContent = enabled ? "ON" : "OFF";
      $("claimWatcherStatus").className = enabled ? "status-on" : "status-off";
    }
    function isDisabled(el) {
      return el.disabled === true || el.getAttribute("aria-disabled") === "true" || el.classList.contains("is-disabled");
    }
    function schedule() {
      if (!enabled || timer || pending.length === 0) return;
      const currentLifecycle = lifecycleId;
      const wait = Math.max(0, cooldown() - (Date.now() - lastClick));
      timer = setTimeout(() => {
        timer = null;
        if (!enabled || currentLifecycle !== lifecycleId) return;
        processNext();
      }, wait);
    }
    function processNext() {
      if (!enabled || pending.length === 0) { update(); return; }
      const el = pending.shift();
      if (!root.contains(el) || processed.has(el) || isDisabled(el)) { update(); schedule(); return; }
      processed.add(el);
      lastClick = Date.now();
      const onClick = () => { acknowledged++; log("Simulator acknowledged the button click."); update(); };
      el.addEventListener("click", onClick, { once: true });
      el.click();
      clicked++;
      log(`Automatic click dispatched: ${el.dataset.claimKind || "button"}.`);
      update();
      schedule();
    }
    function detect(el) {
      if (!el || processed.has(el) || pending.includes(el) || isDisabled(el)) return;
      detected++;
      pending.push(el);
      log(`Detected ${el.dataset.claimKind || "matching"} button.`);
      update();
      schedule();
    }
    function scan(node) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.matches && node.matches(SELECTOR)) detect(node);
      if (node.querySelectorAll) node.querySelectorAll(SELECTOR).forEach(detect);
    }
    function start() {
      if (observer) return;
      observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === "childList") mutation.addedNodes.forEach(scan);
          if (mutation.type === "attributes") {
            const target = mutation.target;
            if (target.matches?.(SELECTOR)) detect(target);
          }
        }
      });
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "aria-disabled", "class"] });
      root.querySelectorAll(SELECTOR).forEach(detect);
      log("Watcher enabled."); update();
    }
    function stop() {
      lifecycleId++;
      observer?.disconnect(); observer = null;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      pending.length = 0;
      log("Watcher disabled."); update();
    }
    enabledInput.addEventListener("change", (event) => {
      enabled = event.target.checked;
      if (enabled) start(); else stop();
      update();
    });
    function addButton(kind) {
      root.querySelector(".claim-empty")?.remove();
      const el = document.createElement(kind === "claim" ? "button" : "div");
      el.className = kind === "claim" ? "btn claim-btn ng-star-inserted simulated-claim" : "btn btn-success btn-continue simulated-continue";
      if (kind === "claim") el.type = "button"; else { el.setAttribute("role","button"); el.setAttribute("tabindex","0"); }
      el.dataset.claimKind = kind;
      el.textContent = kind === "claim" ? "Claim simulated reward" : "Continue simulation";
      el.addEventListener("click", () => {
        el.dataset.claimed = "true";
        el.setAttribute("aria-disabled", "true");
        el.textContent = kind === "claim" ? "Claimed ✓" : "Continued ✓";
        log(`${kind} action completed.`);
      }, { once: true });
      root.append(el);
      log(`Added simulated ${kind} button.`);
    }
    $("addClaimButton").addEventListener("click", () => addButton("claim"));
    $("addContinueButton").addEventListener("click", () => addButton("continue"));
    $("clearClaimLab").addEventListener("click", () => {
      root.replaceChildren();
      const empty = document.createElement("span");
      empty.className = "claim-empty";
      empty.textContent = "No test buttons yet. Add a claim or continue button above.";
      root.append(empty);
      pending.length = 0;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      update(); log("Test area cleared.");
    });
    $("claimCooldown").addEventListener("change", update);
    update();
  }

  // boot
  // This file is browser-only. Guard the boot so that importing it in a
  // non-browser runtime fails loudly with a clear message instead of a bare
  // "ReferenceError: document is not defined" at module-evaluation time.
  // (A Node builder once bundled this file as the deployed function entrypoint.)
  if (typeof document === "undefined") {
    throw new Error(
      "public/app.js is browser-only and must not be loaded as a server entrypoint. " +
      "Deploy api/**/*.js as the Vercel Functions and serve public/ as static output."
    );
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
