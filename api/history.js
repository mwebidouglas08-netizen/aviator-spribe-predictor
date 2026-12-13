import { route, ApiError } from "./_lib/route.js";
import { resolveSession, listTransactions, listRounds, listEvents, getStats } from "./_lib/sessions.js";

/**
 * GET /api/history?sessionId=uuid&transactions=n&rounds=n&events=n
 *
 * Persisted history. Because it reads authoritative rows, a browser refresh
 * cannot erase it.
 */
export default route({
  methods: ["GET"],
  handler: async (req, res, ctx) => {
    const url = new URL(req.url, "http://localhost");
    const sessionId = url.searchParams.get("sessionId") || undefined;
    const clamp = (name, fallback, max) => {
      const n = Number(url.searchParams.get(name));
      return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
    };

    const session = await resolveSession(ctx, sessionId);
    if (!session) throw new ApiError(404, "Session not found.");

    const [transactions, rounds, events, stats] = await Promise.all([
      listTransactions(ctx, { sessionId: session.id, limit: clamp("transactions", 50, 200) }),
      listRounds(ctx, { sessionId: session.id, limit: clamp("rounds", 50, 200) }),
      listEvents(ctx, { sessionId: session.id, limit: clamp("events", 50, 200) }),
      getStats(ctx, session.id),
    ]);

    return {
      ok: true,
      sessionId: session.id,
      stats,
      transactions: transactions.items,
      transactionTotal: transactions.total,
      rounds,
      events,
    };
  },
});
