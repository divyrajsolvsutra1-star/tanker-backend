import { isAllowedOrigin } from "../config/env.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function requireSameOrigin(req, res, next) {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const origin = req.get("origin");
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ error: "Request origin is not allowed." });
  }

  return next();
}
