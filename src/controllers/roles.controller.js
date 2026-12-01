import {
  DEFAULT_WORKER_PERMISSIONS,
  PERMISSION_ACTIONS,
  PERMISSION_MODULES,
  RolePermission,
} from "../models/role-permission.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { User } from "../models/user.model.js";

const LEGACY_ROLES = [
  { role: "manager", name: "Manager" },
  { role: "entry_operator", name: "Entry Operator" },
  { role: "accountant", name: "Accountant" },
  { role: "washer", name: "Washer / Employee" },
];
const WORKER_ROLES = new Set(["washer", "washer_employee"]);
const LEGACY_ACTIONS = { read: "view_global" };

/**
 * Owner / Admin is built in: it holds every permission implicitly and has no
 * editable RolePermission record. It is reported to clients so they can list
 * and label it without hard-coding the name.
 */
export const OWNER_ROLE = Object.freeze({
  role: "owner_admin",
  name: "Owner / Admin",
  system: true,
});

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function normalizePermissions(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw httpError(400, "Permissions must be an object.");
  }

  const normalized = {};
  for (const [moduleName, actions] of Object.entries(input)) {
    const compatibleActions = Array.isArray(actions)
      ? actions.map((action) => LEGACY_ACTIONS[action] ?? action)
      : actions;
    if (
      !PERMISSION_MODULES.includes(moduleName) ||
      !Array.isArray(compatibleActions) ||
      compatibleActions.some((action) => !PERMISSION_ACTIONS.includes(action))
    ) {
      throw httpError(400, "Permission module or action is invalid.");
    }

    normalized[moduleName] = [...new Set(compatibleActions)];
  }

  return normalized;
}

function plainPermissions(permissions) {
  const entries = permissions instanceof Map
    ? [...permissions.entries()]
    : Object.entries(permissions ?? {});
  const normalized = {};

  for (const [moduleName, actions] of entries) {
    if (!PERMISSION_MODULES.includes(moduleName) || !Array.isArray(actions)) continue;
    const compatibleActions = actions
      .map((action) => LEGACY_ACTIONS[action] ?? action)
      .filter((action) => PERMISSION_ACTIONS.includes(action));
    normalized[moduleName] = [...new Set(compatibleActions)];
  }

  return normalized;
}

function displayRoleName(policy) {
  return (
    policy.name ??
    LEGACY_ROLES.find((role) => role.role === policy.role)?.name ??
    policy.role
      .split(/[_-]/)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

function normalizeRoleName(input) {
  if (
    typeof input !== "string" ||
    input.trim().length < 2 ||
    input.trim().length > 60
  ) {
    throw httpError(400, "Role name must be between 2 and 60 characters.");
  }
  return input.trim();
}

function roleKeyFromName(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function ensureUniqueRoleName(name, exceptRole) {
  const policies = await RolePermission.find({
    role: { $ne: exceptRole ?? "owner_admin" },
  })
    .select("role name")
    .lean();
  const normalizedName = name.toLocaleLowerCase();
  if (policies.some((policy) => displayRoleName(policy).toLocaleLowerCase() === normalizedName)) {
    throw httpError(409, "A role with this name already exists.");
  }
}

export async function getRolePermissions(_req, res, next) {
  try {
    const assignedRoles = await User.distinct("role", {
      role: { $ne: "owner_admin" },
    });
    const knownRoles = new Map(
      LEGACY_ROLES.map((role) => [role.role, role.name]),
    );
    for (const role of assignedRoles) {
      if (!knownRoles.has(role)) {
        knownRoles.set(
          role,
          role
            .split(/[_-]/)
            .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
            .join(" "),
        );
      }
    }
    await Promise.all(
      [...knownRoles.entries()].map(([role, name]) =>
        RolePermission.updateOne(
          { role },
          { $setOnInsert: { role, name, permissions: {} } },
          { upsert: true },
        ),
      ),
    );

    const policies = await RolePermission.find({ role: { $ne: "owner_admin" } })
      .sort({ createdAt: 1, role: 1 })
      .lean();

    return res.json({
      modules: PERMISSION_MODULES,
      actions: PERMISSION_ACTIONS,
      // The built-in owner role, so clients can label it without hard-coding.
      ownerRole: OWNER_ROLE,
      roles: policies.map((policy) => {
        const permissions = plainPermissions(policy.permissions);
        return {
          role: policy.role,
          name: displayRoleName(policy),
          permissions:
            WORKER_ROLES.has(policy.role) && Object.keys(permissions).length === 0
              ? DEFAULT_WORKER_PERMISSIONS
              : permissions,
          system: false,
        };
      }),
    });
  } catch (error) {
    return next(error);
  }
}

export async function createRole(req, res, next) {
  try {
    const name = normalizeRoleName(req.body?.name);
    await ensureUniqueRoleName(name);
    const role = roleKeyFromName(name);
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(role) || role === "owner_admin") {
      throw httpError(400, "Role name must produce a valid unique role key.");
    }

    const policy = await RolePermission.create({
      role,
      name,
      permissions: {},
    });
    return res.status(201).json({
      role: policy.role,
      name: displayRoleName(policy),
      permissions: plainPermissions(policy.permissions),
    });
  } catch (error) {
    if (error?.code === 11000) {
      return next(httpError(409, "A role with this name already exists."));
    }
    return next(error);
  }
}

export async function updateRole(req, res, next) {
  try {
    const { role } = req.params;
    if (role === "owner_admin") {
      throw httpError(400, "The Owner/Admin role cannot be edited.");
    }

    const name = normalizeRoleName(req.body?.name);
    const policy = await RolePermission.findOne({ role });
    if (!policy) {
      throw httpError(404, "Role not found.");
    }
    await ensureUniqueRoleName(name, role);

    policy.name = name;
    await policy.save();
    return res.json({
      role: policy.role,
      name: displayRoleName(policy),
      permissions: plainPermissions(policy.permissions),
    });
  } catch (error) {
    return next(error);
  }
}

export async function deleteRole(req, res, next) {
  try {
    const { role } = req.params;
    if (role === "owner_admin") {
      throw httpError(400, "The Owner/Admin role cannot be deleted.");
    }

    const policy = await RolePermission.findOne({ role }).lean();
    if (!policy) {
      throw httpError(404, "Role not found.");
    }

    const assignedUsers = await User.countDocuments({ role });
    if (assignedUsers > 0) {
      throw httpError(
        409,
        `Cannot delete this role while ${assignedUsers} user(s) are assigned to it. Reassign or delete those users first.`,
      );
    }

    await RolePermission.deleteOne({ role });
    await AuditLog.create({
      userId: req.auth?._id,
      action: "delete",
      entityType: "Role",
      entityId: policy._id,
      changes: { role, name: displayRoleName(policy) },
      ipAddress: req.ip,
    });
    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
}

export async function updateRolePermissions(req, res, next) {
  try {
    const { role } = req.params;
    if (role === "owner_admin") {
      throw httpError(400, "The Owner/Admin role cannot be configured.");
    }
    const permissions = normalizePermissions(req.body?.permissions);
    if (WORKER_ROLES.has(role) && Object.keys(permissions).length === 0) {
      permissions.washEntries = [];
      permissions.washStatuses = [];
    }
    const policy = await RolePermission.findOne({ role });
    if (!policy) {
      throw httpError(404, "Role not found.");
    }

    policy.permissions = permissions;
    await policy.save();
    return res.json({
      role: policy.role,
      name: displayRoleName(policy),
      permissions: plainPermissions(policy.permissions),
    });
  } catch (error) {
    return next(error);
  }
}
