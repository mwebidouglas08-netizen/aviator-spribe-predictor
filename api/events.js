import { route } from "./_lib/route.js";
import { dashboardPayload } from "./_lib/sessions.js";

/**
 * GET /api/events[?sessionId=uuid]
 *
 * Server-Sent Events endpoint for the dashboard stream.
 *
 * IMPORTANT — what this is and is not:
 *
 * Vercel's Node functions stop at `maxDuration`, so this cannot be the open-ended
 * stream that `server.js` provides in local development. Instead it emits the same
 * `data:` snapshot the frontend already parses, then closes the response. The
 * browser's EventSource reconnects automatically, which yields a polling cadence
 * driven by the client rather than a held socket.
 *
 * The alternative — keeping the connection open until Vercel kills it — would look
 * more like a real stream while silently dying at an unpredictable point. A clean,
 * short-lived response is the honest shape for a stateless host.
 *
 * The payload is identical to /api/state so `renderSnapshot` needs no special case,
 * and nothing here is cacheable: every value is the authenticated user's own data.
 */
export default route({
  methods: ["GET"],
  handler: async (req, res, ctx) => {
    const url = new URL(req.url, "http://localhost");
    const sessionId = url.searchParams.get("sessionId") || undefined;

    // Build the snapshot BEFORE committing SSE headers so a failure still returns a
    // normal JSON error with a real status code, which the frontend handles.
    const data = await dashboardPayload(ctx, sessionId);

    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    // no-transform stops intermediary compression from buffering the stream.
    res.setHeader("cache-control", "no-cache, no-store, no-transform");
    res.setHeader("connection", "keep-alive");
    // Prevent a proxy from treating this as a file download or caching it.
    res.setHeader("x-accel-buffering", "no");

    // A comment line lets EventSource fire onopen immediately.
    res.write(`: connected ${Date.now()}\n\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    // Close deliberately. EventSource fires onmessage for the buffered event, then
    // onerror, and reconnects — the frontend treats that as normal and keeps going.
    res.end();
    return undefined;
  },
});
