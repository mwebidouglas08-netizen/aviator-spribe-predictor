import { roundMoney } from "./utils.js";

export function evaluateRisk({ session, config, amount }) {
  if (!session) return { allowed: false, reason: "No active session." };
  if (session.status !== "running") return { allowed: false, reason: `Session is ${session.status}.` };
  if (session.halted_reason) return { allowed: false, reason: session.halted_reason };
  if (session.active_bet && session.active_bet.status === "open") return { allowed: false, reason: "An active bet is already open." };
  if (!Number.isFinite(amount) || amount <= 0) return { allowed: false, reason: "Invalid simulated bet amount." };
  if (session.session_bets >= config.maxBetsPerSession) return { allowed: false, reason: "Maximum bets per session reached." };
  if (session.consecutive_losses >= config.maxConsecutiveLosses) return { allowed: false, reason: "Maximum consecutive losses reached." };
  if (session.session_net <= -config.maxSessionLoss) return { allowed: false, reason: "Session loss limit reached." };
  if (session.session_net >= config.maxSessionProfit) return { allowed: false, reason: "Session profit target reached." };
  if (roundMoney(session.current_balance - amount) < Number(config.minBalanceReserve || 0)) return { allowed: false, reason: "Minimum balance reserve would be breached." };
  if (session.current_balance < amount) return { allowed: false, reason: "Insufficient simulated balance." };
  return { allowed: true, reason: null };
}

export function computeSettlement({ session, config, outcome, multiplier }) {
  const bet = session.active_bet;
  if (!bet || bet.status !== "open") throw new Error("No active bet to settle.");
  const amount = roundMoney(Number(bet.amount));
  let credit = 0;
  let net = 0;
  let m = null;
  if (outcome === "WIN") {
    m = Number(multiplier);
    if (!Number.isFinite(m) || m <= 0) throw new Error("Win settlement requires multiplier.");
    credit = roundMoney(amount * m);
    net = roundMoney(credit - amount);
  } else if (outcome === "LOSS") {
    credit = 0;
    net = roundMoney(-amount);
    m = null;
  } else {
    throw new Error("Invalid outcome.");
  }
  const newBalance = roundMoney(Number(session.current_balance) + credit);
  const newNet = roundMoney(Number(session.session_net) + net);
  const newConsecutive = net < 0 ? (Number(session.consecutive_losses) + 1) : 0;

  let haltedReason = session.halted_reason || null;
  if (newNet <= -Number(config.maxSessionLoss)) haltedReason = "Session loss limit reached.";
  else if (newNet >= Number(config.maxSessionProfit)) haltedReason = "Session profit target reached.";
  else if (newConsecutive >= Number(config.maxConsecutiveLosses)) haltedReason = "Maximum consecutive losses reached.";

  return { amount, credit, net, multiplier: m, newBalance, newNet, newConsecutive, haltedReason };
}
