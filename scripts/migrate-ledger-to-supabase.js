import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const USER_ID = process.env.TARGET_USER_ID; // Supabase auth.users id
const LEDGER_PATH = process.env.LEDGER_PATH || path.resolve("data/ledger.json");

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !USER_ID) {
  console.error("Missing SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, or TARGET_USER_ID.");
  process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(LEDGER_PATH, "utf8"));
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const startingBalance = Number(raw.initialBalance ?? 1000);
const currentBalance = Number(raw.balance ?? startingBalance);
const txs = Array.isArray(raw.transactions) ? raw.transactions : [];

const { data: session, error: sErr } = await supabase.from("simulation_sessions").insert({
  user_id: USER_ID,
  name: "Imported legacy session",
  status: "stopped",
  initial_balance: startingBalance,
  current_balance: currentBalance,
  session_net: 0,
  session_bets: 0,
  consecutive_losses: 0,
  halted_reason: null,
  active_bet: null,
  config: {},
  last_round_number: 0
}).select("*").single();
if (sErr) throw sErr;

let inserted = 0;
for (const t of txs.slice().reverse()) { // oldest first
  const row = {
    user_id: USER_ID,
    session_id: session.id,
    round_number: t.roundId ?? null,
    transaction_type: t.type || "UNKNOWN",
    amount: t.amount ?? null,
    credit: t.credit ?? null,
    net: t.net ?? null,
    balance_after: t.balanceAfter ?? null,
    multiplier: t.multiplier ?? null,
    outcome: t.outcome ?? null,
    idempotency_key: t.id ? `legacy:${t.id}` : null,
    metadata: { ...t, migrated_from_ledger: true },
    created_at: t.timestamp || new Date().toISOString(),
  };
  const { error } = await supabase.from("transactions").insert(row);
  if (error) { console.error("Insert failed:", error.message, row.idempotency_key); }
  else inserted++;
}
console.log(`Imported session ${session.id} with ${inserted}/${txs.length} transactions.`);
