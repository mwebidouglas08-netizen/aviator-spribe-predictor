/* Aviator Simulation Console - frontend */
(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root=document) => Array.from(root.querySelectorAll(sel));
  const state = {
    snapshot: null,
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

  async function api(path, opts={}) {
    const res = await fetch(path, {
      method: opts.method || "GET",
      headers: { "content-type": "application/json", ...(opts.headers||{}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin",
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error(data?.error || `Request failed (${res.status})`);
      err.status = res.status; err.data = data; throw err;
    }
    return data;
  }

  function setView(name) {
    $(".nav-item").forEach(btn => btn.classList.toggle("active", btn.dataset.view === name));
    $(".view").forEach(v => v.classList.add("active"));
    const titles = {overview:"Overview", simulation:"Live Simulation", risk:"Risk & Strategy", transactions:"Transactions", analytics:"Analytics", claimlab:"Claim Watcher Lab", settings:"Settings & Health"};
    $("pageTitle").textContent = titles[name] || name;
    if (window.innerWidth <= 980) $("sidebar").classList.remove("open");
    const target = document.getElementById(`view-${name}`);
    if (target) target.scrollIntoView({behavior:'smooth',block:'start'});
    if (name === "transactions") loadTransactions();
    if (name === "settings") loadHealth();
  }

  function bindNav() {
    $$(".nav-item").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.view)));
    $$("[data-goto]").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.goto)));
    $("mobileNavToggle").addEventListener("click", () => {
      const open = $("sidebar").classList.toggle("open");
      $("mobileNavToggle").setAttribute("aria-expanded", String(open));
    });
    document.addEventListener("click", (e) => {
      if (window.innerWidth > 980) return;
      const sb = $("sidebar"); const toggle = $("mobileNavToggle");
      if (sb.classList.contains("open") && !sb.contains(e.target) && !toggle.contains(e.target)) sb.classList.remove("open");
    });
  }

  function setStatusPill(status) {
    const dot = $("simStatusDot");
    const text = $("simStatusText");
    const s = String(status || "stopped").toUpperCase();
    text.textContent = s;
    dot.className = "pill-dot " + (s === "RUNNING" ? "on" : s === "PAUSED" ? "warn" : s === "HALTED" ? "bad" : s === "ERROR" ? "bad" : "");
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

  function renderEvents(snap) {
    const items = (snap.events || []).slice(0, 20);
    if (!items.length) { $("eventsTableBody").innerHTML = '<tr><td colspan="4" class="empty-cell">No events yet.</td></tr>'; return; }
    $("eventsTableBody").innerHTML = items.map(e => `<tr>
      <td>${esc(fmtDateTime(e.created_at || e.timestamp))}</td>
      <td><span class="level-pill level-${esc(e.level||'info')}">${esc(e.level||'info')}</span></td>
      <td>${esc(e.event_type || e.type || "-")}</td>
      <td class="msg-cell">${esc(e.message || "")}</td>
    </tr>`).join("");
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

  function renderLineChart(svgId, points, valueKey="balance") {
    const svg = $(svgId);
    if (!svg) return;
    const w = 800, h = 220, pad = {l:48,r:20,t:20,b:28};
    const vals = points.map(p => Number(p[valueKey]));
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(1, max - min);
    const x = (i) => pad.l + (i * (w - pad.l - pad.r) / Math.max(1, points.length - 1));
    const y = (v) => pad.t + ((max - v) * (h - pad.t - pad.b) / span);
    const line = points.map((p,i) => `${i===0?'M':'L'} ${x(i).toFixed(1)} ${y(Number(p[valueKey])).toFixed(1)}`).join(" ");
    const area = `${line} L ${x(points.length-1).toFixed(1)} ${(h-pad.b).toFixed(1)} L ${x(0).toFixed(1)} ${(h-pad.b).toFixed(1)} Z`;
    const grid = [0,0.25,0.5,0.75,1].map(t => {
      const gy = pad.t + (h-pad.t-pad.b)*t;
      const gv = max - span*t;
      return `<line x1="${pad.l}" y1="${gy}" x2="${w-pad.r}" y2="${gy}" stroke="#243041" stroke-width="1"/>
        <text x="8" y="${gy+4}" fill="#7f8ea1" font-size="11">${money(gv).replace('$','')}</text>`;
    }).join("");
    const last = points[points.length-1];
    svg.innerHTML = `
      <defs><linearGradient id="balGrad-${svgId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#D4A853" stop-opacity="0.28"/><stop offset="100%" stop-color="#D4A853" stop-opacity="0"/></linearGradient></defs>
      ${grid}
      <path d="${area}" fill="url(#balGrad-${svgId})"></path>
      <path d="${line}" fill="none" stroke="#D4A853" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"></path>
      <circle cx="${x(points.length-1).toFixed(1)}" cy="${y(Number(last[valueKey])).toFixed(1)}" r="3.5" fill="#D4A853"/>
    `;
  }

  function renderWinLossChart(snap) {
    const svg = $("analyticsWinLossChart");
    if (!svg) return;
    const wins = Number(snap.stats?.wins ?? 0);
    const losses = Number(snap.stats?.losses ?? 0);
    const total = Math.max(1, wins + losses);
    const w = 800, h = 260, pad = {l:60,r:40,t:30,b:40};
    const bw = 140;
    const baseY = h - pad.b;
    const maxV = Math.max(1, wins, losses);
    const scale = (v) => (v / maxV) * (h - pad.t - pad.b);
    const x1 = 220, x2 = 440;
    const h1 = scale(wins), h2 = scale(losses);
    svg.innerHTML = `
      <line x1="${pad.l}" y1="${baseY}" x2="${w-pad.r}" y2="${baseY}" stroke="#2A3441"/>
      <rect x="${x1}" y="${baseY-h1}" width="${bw}" height="${h1}" rx="4" fill="#5FB38A" opacity="0.85"></rect>
      <rect x="${x2}" y="${baseY-h2}" width="${bw}" height="${h2}" rx="4" fill="#D96C6C" opacity="0.85"></rect>
      <text x="${x1+bw/2}" y="${baseY-h1-10}" text-anchor="middle" fill="#E7EDF5" font-size="14" font-weight="600">${wins}</text>
      <text x="${x2+bw/2}" y="${baseY-h2-10}" text-anchor="middle" fill="#E7EDF5" font-size="14" font-weight="600">${losses}</text>
      <text x="${x1+bw/2}" y="${h-12}" text-anchor="middle" fill="#9AA8B7" font-size="12">Wins</text>
      <text x="${x2+bw/2}" y="${h-12}" text-anchor="middle" fill="#9AA8B7" font-size="12">Losses</text>
      <text x="${w/2}" y="20" text-anchor="middle" fill="#7f8ea1" font-size="12">Settled bets: ${wins+losses} · Win rate: ${total ? Math.round((wins/(wins+losses||1))*100) : 0}%</text>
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
    const snap = await api(`/api/state?txLimit=60&txOffset=0`);
    renderSnapshot(snap);
    return snap;
  }

  async function loadTransactions() {
    const params = new URLSearchParams();
    params.set("limit", String(state.txLimit));
    params.set("offset", String(state.txOffset));
    if (state.txFilters.type) params.set("type", state.txFilters.type);
    if (state.txFilters.outcome) params.set("outcome", state.txFilters.outcome);
    if (state.txFilters.q) params.set("q", state.txFilters.q);
    const data = await api(`/api/transactions?${params.toString()}`);
    const items = data.items || [];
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
    $("startBtn").addEventListener("click", async () => { try { renderSnapshot(await api("/api/simulation/start", {method:"POST"})); toast("Simulation started."); } catch(e){ toast(e.message,"error"); } });
    $("overviewStartBtn").addEventListener("click", () => $("startBtn").click());
    $("stopBtn").addEventListener("click", async () => { try { renderSnapshot(await api("/api/simulation/stop", {method:"POST"})); toast("Simulation stopped."); } catch(e){ toast(e.message,"error"); } });
    $("overviewStopBtn").addEventListener("click", () => $("stopBtn").click());
    $("pauseBtn").addEventListener("click", async () => { try { renderSnapshot(await api("/api/simulation/pause", {method:"POST"})); toast("Simulation paused."); } catch(e){ toast(e.message,"error"); } });
    $("resetBtn").addEventListener("click", async () => {
      if (!confirm("Reset the paper session? This preserves history in the store but starts a fresh session state.")) return;
      try { renderSnapshot(await api("/api/simulation/reset", {method:"POST"})); toast("Session reset."); } catch(e){ toast(e.message,"error"); }
    });
    $("settingsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const body = Object.fromEntries(fd.entries());
      try { renderSnapshot(await api("/api/simulation/config", {method:"POST", body})); toast("Configuration saved."); }
      catch(err){ toast(err.message, "error"); }
    });
    $("reconcileBtn").addEventListener("click", async () => {
      if (!confirm("Void unresolved bet and return stake to balance? This is a manual reconciliation action.")) return;
      try { renderSnapshot(await api("/api/simulation/reconcile", {method:"POST", body:{action:"void"}})); toast("Unresolved bet reconciled."); }
      catch(e){ toast(e.message,"error"); }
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
    $("exportJsonBtn").addEventListener("click", async () => {
      try {
        const data = await api("/api/export");
        const blob = new Blob([JSON.stringify(data, null, 2)], {type:"application/json"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a"); a.href = url; a.download = `aviator-sim-export-${Date.now()}.json`; a.click();
        URL.revokeObjectURL(url);
      } catch(e){ toast(e.message,"error"); }
    });
    $("refreshHealthBtn").addEventListener("click", () => loadHealth().catch(e=>toast(e.message,"error")));
  }

  function startClock() {
    const tick = () => { $("clockPill").textContent = new Date().toLocaleTimeString(); };
    tick(); setInterval(tick, 1000);
  }

  function connectEvents() {
    if (state.eventsSource) { try { state.eventsSource.close(); } catch {} }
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

  async function boot() {
    bindNav();
    bindActions();
    bindClaimLab();
    startClock();
    await loadState().catch((e) => { toast(e.message || "Failed to load state.", "error"); });
    await loadHealth().catch(() => {});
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
