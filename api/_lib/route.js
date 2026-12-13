import { json, handleOptions, securityHeaders, setCors, errorJson } from "./http.js";
import { requireAuth, ApiError } from "./context.js";

/**
 * Wrap a handler with the boilerplate every route must not forget:
 * CORS, security headers, preflight, method gating, authentication and
 * consistent error shapes.
 *
 * Handlers receive (req, res, ctx) and return a plain serialisable value.
 */
export function route({ methods, auth = true, handler }) {
  return async function wrapped(req, res) {
    setCors(req, res);
    securityHeaders(res);
    if (handleOptions(req, res)) return;

    if (!methods.includes(req.method)) {
      res.setHeader("allow", methods.join(", "));
      return json(res, 405, { error: "Method not allowed." });
    }

    try {
      const ctx = auth ? await requireAuth(req) : null;
      const result = await handler(req, res, ctx);
      if (res.writableEnded) return;
      return json(res, result?.status ?? 200, result?.body ?? result ?? {});
    } catch (error) {
      if (error instanceof ApiError && error.details) {
        return json(res, error.statusCode, { error: error.message, details: error.details });
      }
      return errorJson(res, error);
    }
  };
}

export { ApiError };
