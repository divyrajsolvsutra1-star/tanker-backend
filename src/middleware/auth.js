import { env } from "../config/env.js";
import { AuthSession } from "../models/auth-session.model.js";
import { RolePermission } from "../models/role-permission.model.js";
import { hashToken } from "../utils/security.js";

const SESSION_COOKIE = "tanker_session";

function readSessionToken(req) {
  const cookies = req.headers.cookie?.split(";") ?? [];
  const sessionCookie = cookies
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`));

  return sessionCookie?.slice(SESSION_COOKIE.length + 1) ?? null;
}

export function setSessionCookie(res, token) {
  const attributes = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/api",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(env.sessionDurationMs / 1000)}`,
  ];

  if (env.nodeEnv === "production") attributes.push("Secure");
  res.append("Set-Cookie", attributes.join("; "));
}

export function clearSessionCookie(res) {
  const attributes = [
    `${SESSION_COOKIE}=`,
    "Path=/api",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];

  if (env.nodeEnv === "production") attributes.push("Secure");
  res.append("Set-Cookie", attributes.join("; "));
}

export async function requireAuth(req, res, next) {
  try {
    const token = readSessionToken(req);
    if (!token) {
      return res.status(401).json({ error: "Authentication required." });
    }

    const session = await AuthSession.findOne({
      tokenHash: hashToken(token),
      expiresAt: { $gt: new Date() },
    }).populate("userId", "displayName email role status mustChangePassword");

    if (!session || !session.userId || session.userId.status !== "active") {
      clearSessionCookie(res);
      return res.status(401).json({ error: "Authentication required." });
    }

    req.auth = session.userId;
    req.authSessionId = session._id;
    if (
      req.auth.mustChangePassword &&
      !(
        (req.method === "GET" && req.originalUrl.endsWith("/auth/me")) ||
        (req.method === "POST" && req.originalUrl.endsWith("/auth/logout")) ||
        (req.method === "PUT" && req.originalUrl.endsWith("/auth/password"))
      )
    ) {
      return res.status(403).json({
        error: "Change your temporary password before continuing.",
        code: "PASSWORD_CHANGE_REQUIRED",
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireOwnerAdmin(req, res, next) {
  if (req.auth?.role !== "owner_admin" && req.auth?.role !== "admin") {
    return res.status(403).json({ error: "Owner/Admin permission required." });
  }

  return next();
}

async function moduleActions(auth, moduleName) {
  const policy = await RolePermission.findOne({ role: auth?.role }).lean();
  const permissions = policy?.permissions;
  return permissions instanceof Map
    ? permissions.get(moduleName) ?? []
    : permissions?.[moduleName] ?? [];
}

export async function hasPermission(auth, moduleName, action) {
  if (auth?.role === "owner_admin" || auth?.role === "admin") return true;
  const actions = await moduleActions(auth, moduleName);
  if (action === "read") {
    return actions.includes("view_global") || actions.includes("view_own") || actions.includes("read");
  }
  return actions.includes(action);
}

/**
 * Resolves how much of a module the signed-in user may see.
 * Returns "global" (all records), "own" (only records they created) or null.
 */
export async function getViewScope(auth, moduleName) {
  if (auth?.role === "owner_admin" || auth?.role === "admin") return "global";
  const actions = await moduleActions(auth, moduleName);
  if (actions.includes("view_global") || actions.includes("read")) return "global";
  if (actions.includes("view_own")) return "own";
  return null;
}

/** Mongo filter fragment that narrows a query to the user's own records. */
export function ownershipFilter(scope, auth) {
  return scope === "own" ? { createdBy: auth?._id } : {};
}

export function requirePermission(moduleName, action) {
  return async function permissionMiddleware(req, res, next) {
    try {
      if (await hasPermission(req.auth, moduleName, action)) {
        if (action === "read") {
          req.viewScope = await getViewScope(req.auth, moduleName);
        }
        return next();
      }
      return res.status(403).json({ error: "Permission denied." });
    } catch (error) {
      return next(error);
    }
  };
}
