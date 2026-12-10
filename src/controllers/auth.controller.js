import { env } from "../config/env.js";
import { AuthSession } from "../models/auth-session.model.js";
import { User } from "../models/user.model.js";
import {
  RolePermission,
  DEFAULT_WORKER_PERMISSIONS,
  PERMISSION_MODULES,
  PERMISSION_ACTIONS,
} from "../models/role-permission.model.js";
import {
  clearSessionCookie,
  setSessionCookie,
} from "../middleware/auth.js";
import {
  createOpaqueToken,
  hashPassword,
  hashToken,
  validatePassword,
  verifyPassword,
} from "../utils/security.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function publicUser(user) {
  return {
    id: user._id.toString(),
    displayName: user.displayName,
    email: user.email,
    role: user.role,
    mustChangePassword: Boolean(user.mustChangePassword),
    employeeId: user.employeeId ? String(user.employeeId._id ?? user.employeeId) : null,
  };
}

/**
 * The effective permission map the signed-in user's UI should render against.
 * Owner/Admin implicitly holds every action on every module.
 */
async function effectivePermissions(user) {
  if (user.role === "owner_admin" || user.role === "admin") {
    // "view" and "read" are kept alongside the current action names so role
    // records still holding the older "read" action keep resolving.
    const allActions = [...new Set([...PERMISSION_ACTIONS, "view", "read"])];
    return Object.fromEntries(PERMISSION_MODULES.map((moduleName) => [moduleName, allActions]));
  }
  const policy = await RolePermission.findOne({ role: user.role }).lean();
  const permissions = policy?.permissions instanceof Map
    ? Object.fromEntries(policy.permissions)
    : policy?.permissions ?? {};
  if (
    user.employeeId &&
    ["washer", "washer_employee"].includes(user.role) &&
    Object.keys(permissions).length === 0
  ) {
    return DEFAULT_WORKER_PERMISSIONS;
  }
  return permissions;
}

async function createSession(user, res) {
  const token = createOpaqueToken();
  const expiresAt = new Date(Date.now() + env.sessionDurationMs);

  await AuthSession.create({
    userId: user._id,
    tokenHash: hashToken(token),
    expiresAt,
  });
  setSessionCookie(res, token);

  return {
    user: publicUser(user),
    permissions: await effectivePermissions(user),
    expiresAt: expiresAt.toISOString(),
    token,
  };
}

export async function login(req, res, next) {
  try {
    const { email, password } = req.body ?? {};
    if (
      typeof email !== "string" ||
      typeof password !== "string"
    ) {
      throw httpError(400, "Email and password are required.");
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail }).select("+passwordHash").exec();

    if (
      !user ||
      user.status !== "active" ||
      !(await verifyPassword(password, user.passwordHash))
    ) {
      throw httpError(401, "Email or password is incorrect.");
    }
    if (
      (user.role === "washer" || user.role === "washer_employee") &&
      !user.employeeId
    ) {
      throw httpError(403, "Ask an administrator to link this washer account to an active employee record.");
    }

      if (user.mustChangePassword) {
        user.mustChangePassword = false;
        await user.save();
      }

      return res.json(await createSession(user, res));
    } catch (error) {
      return next(error);
    }
  }

export async function acceptInvitation(req, res, next) {
    try {
      const { token, password } = req.body ?? {};
      if (
        typeof token !== "string" ||
        !token ||
        !validatePassword(password)
      ) {
        throw httpError(
          400,
          "A valid invitation token and a 5-128 character password are required.",
        );
      }

      const user = await User.findOne({
        invitationTokenHash: hashToken(token),
        invitationExpiresAt: { $gt: new Date() },
        status: "invited",
      }).select("+invitationTokenHash +invitationExpiresAt +passwordHash");

      if (!user) {
        throw httpError(400, "Invitation is invalid or has expired.");
      }

      user.passwordHash = await hashPassword(password);
      user.invitationTokenHash = undefined;
      user.invitationExpiresAt = undefined;
      user.pendingMfaSecretEncrypted = undefined;
      user.mfaSetupTokenHash = undefined;
      user.mfaSetupExpiresAt = undefined;
      user.mfaSecretEncrypted = undefined;
      user.mustChangePassword = false;
      user.status = "active";
      await user.save();

      return res.status(201).json(await createSession(user, res));
    } catch (error) {
      return next(error);
    }
  }

  export async function changeOwnPassword(req, res, next) {
    try {
      const { currentPassword, newPassword } = req.body ?? {};
      if (typeof currentPassword !== "string" || !validatePassword(newPassword)) {
        throw httpError(400, "Current and valid new passwords are required.");
      }

      const user = await User.findById(req.auth?._id).select("+passwordHash");
      if (!user || !user.mustChangePassword) {
        throw httpError(409, "A required password change is not pending.");
      }
      if (!(await verifyPassword(currentPassword, user.passwordHash))) {
        throw httpError(400, "Current password is incorrect.");
      }
      if (currentPassword === newPassword) {
        throw httpError(400, "Choose a new password different from the temporary password.");
      }

      user.passwordHash = await hashPassword(newPassword);
      user.mustChangePassword = false;
      await user.save();
      await AuthSession.deleteMany({
        userId: user._id,
        _id: { $ne: req.authSessionId },
      });

      return res.json({ user: publicUser(user) });
    } catch (error) {
      return next(error);
    }
  }

  export async function getCurrentUser(req, res, next) {
    try {
        if (req.auth.mustChangePassword) {
          await User.updateOne(
            { _id: req.auth._id },
            { $set: { mustChangePassword: false } },
          );
          req.auth.mustChangePassword = false;
        }

        return res.json({
          user: publicUser(req.auth),
          permissions: await effectivePermissions(req.auth),
        });
      } catch (error) {
        return next(error);
      }
    }

export async function logout(req, res, next) {
      try {
        if (req.authSessionId) {
          await AuthSession.deleteOne({ _id: req.authSessionId });
        }

        clearSessionCookie(res);
        return res.status(204).end();
      } catch (error) {
        return next(error);
      }
    }
