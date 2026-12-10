import { env } from "../config/env.js";
import { AuthSession } from "../models/auth-session.model.js";
import {
  DEFAULT_WORKER_PERMISSIONS,
  RolePermission,
} from "../models/role-permission.model.js";
import { hashToken } from "../utils/security.js";

const SESSION_COOKIE = "tanker_session";
const WORKER_ROLES = new Set(["washer", "washer_employee"]);

  export function readSessionToken(req) {
    const cookies = req.headers.cookie?.split(";") ?? [];
    const sessionCookie = cookies
      .map((cookie) => cookie.trim())
      .find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`));

    const cookieToken = sessionCookie?.slice(SESSION_COOKIE.length + 1)?.trim();
    if (cookieToken) return cookieToken;

    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
      const bearerToken = authHeader.slice(7).trim();
      if (bearerToken) return bearerToken;
    }

    return null;
  }

  /**
   * In production the API and the browser app are served from different sites
   * (Render and Vercel), and a cross-site cookie is only sent when it carries
   * `SameSite=None; Secure`. Locally both run on http://localhost, where
   * `SameSite=None` would be rejected for not being Secure, so `Lax` is used.
   */
  function sessionCookieAttributes() {
    const attributes = ["Path=/api", "HttpOnly"];
    if (env.nodeEnv === "production") {
      attributes.push("SameSite=None", "Secure");
    } else {
      attributes.push("SameSite=Lax");
    }
    return attributes;
  }

  export function setSessionCookie(res, token) {
    res.append(
      "Set-Cookie",
      [
        `${SESSION_COOKIE}=${token}`,
        ...sessionCookieAttributes(),
        `Max-Age=${Math.floor(env.sessionDurationMs / 1000)}`,
      ].join("; "),
    );
  }

  export function clearSessionCookie(res) {
    // The attributes must match the ones the cookie was set with, or the
    // browser keeps the original cookie.
    res.append(
      "Set-Cookie",
      [`${SESSION_COOKIE}=`, ...sessionCookieAttributes(), "Max-Age=0"].join("; "),
    );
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
      }).populate({
        path: "userId",
        select: "displayName email role status mustChangePassword employeeId",
        populate: { path: "employeeId", select: "status" },
      });

      if (!session || !session.userId || session.userId.status !== "active") {
        clearSessionCookie(res);
        return res.status(401).json({ error: "Authentication required." });
      }

      const linkedEmployee = session.userId.employeeId;
      if (WORKER_ROLES.has(session.userId.role) && !linkedEmployee) {
        clearSessionCookie(res);
        return res.status(403).json({
          error: "Ask an administrator to link this washer account to an active employee record.",
        });
      }
      if (linkedEmployee && linkedEmployee.status !== "active") {
        clearSessionCookie(res);
        return res.status(401).json({ error: "Authentication required." });
      }

      req.auth = session.userId.toObject({ depopulate: true });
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
    if (
      req.auth?.employeeId ||
      (req.auth?.role !== "owner_admin" && req.auth?.role !== "admin")
    ) {
      return res.status(403).json({ error: "Owner/Admin permission required." });
    }

    return next();
  }

  async function moduleActions(auth, moduleName) {
    const policy = await RolePermission.findOne({ role: auth?.role }).lean();
    const permissions = policy?.permissions;
    const actions = permissions instanceof Map
      ? permissions.get(moduleName) ?? []
      : permissions?.[moduleName] ?? [];
    if (
      auth?.employeeId &&
      WORKER_ROLES.has(auth.role) &&
      Object.keys(permissions instanceof Map ? Object.fromEntries(permissions) : permissions ?? {}).length === 0
    ) {
      return DEFAULT_WORKER_PERMISSIONS[moduleName] ?? [];
    }
    return actions;
  }

  export async function hasPermission(auth, moduleName, action) {
    if (WORKER_ROLES.has(auth?.role) && !auth?.employeeId) return false;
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
    if (WORKER_ROLES.has(auth?.role) && !auth?.employeeId) return null;
    if (auth?.role === "owner_admin" || auth?.role === "admin") return "global";
    const actions = await moduleActions(auth, moduleName);
    if (auth?.employeeId && moduleName === "washEntries") {
      return actions.includes("view_global") ||
        actions.includes("view_own") ||
        actions.includes("read")
        ? "assigned"
        : null;
    }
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
