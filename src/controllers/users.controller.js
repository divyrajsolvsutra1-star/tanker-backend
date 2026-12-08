import mongoose from "mongoose";
import { env } from "../config/env.js";
import { AuditLog } from "../models/audit-log.model.js";
import { Employee } from "../models/employee.model.js";
import { AuthSession } from "../models/auth-session.model.js";
import { RolePermission } from "../models/role-permission.model.js";
import { User } from "../models/user.model.js";
import {
  createOpaqueToken,
  hashPassword,
  hashToken,
  validatePassword,
} from "../utils/security.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function publicUser(user) {
  const employeeRef = user.employeeId;
  const employeeId = employeeRef?._id ?? employeeRef;
  return {
    id: user._id.toString(),
    displayName: user.displayName,
    email: user.email,
    role: user.role,
    status: user.status,
    mustChangePassword: Boolean(user.mustChangePassword),
    employeeId: employeeId ? employeeId.toString() : null,
    employeeName:
      employeeRef && typeof employeeRef === "object" && employeeRef.name
        ? employeeRef.name
        : undefined,
    createdAt: user.createdAt,
  };
}

export async function listUsers(_req, res, next) {
  try {
    const users = await User.find({ role: { $ne: "owner_admin" } })
      .select("displayName email role status mustChangePassword employeeId createdAt")
      .populate("employeeId", "name")
      .sort({ createdAt: -1 })
      .lean();

    return res.json({ users: users.map(publicUser) });
  } catch (error) {
    return next(error);
  }
}

export async function createEmployeeAccount(req, res, next) {
  try {
    const { employeeId, email, temporaryPassword } = req.body ?? {};
    if (
      typeof employeeId !== "string" ||
      !mongoose.isValidObjectId(employeeId) ||
      typeof email !== "string" ||
      email.trim().length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      !validatePassword(temporaryPassword)
    ) {
      throw httpError(400, "Select an employee, enter a valid email, and provide a 6-128 character password.");
    }

    const employee = await Employee.findById(employeeId).select("name status").lean();
    if (!employee || employee.status !== "active") {
      throw httpError(404, "Active employee not found.");
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (await User.exists({ employeeId: employee._id })) {
      throw httpError(409, "This employee already has a login account.");
    }

    const existing = await User.findOne({ email: normalizedEmail }).select(
      "+passwordHash",
    );
    if (
      existing &&
      (existing.employeeId || !["washer", "washer_employee"].includes(existing.role))
    ) {
      throw httpError(409, "This email already belongs to another user account.");
    }

    await RolePermission.updateOne(
      { role: "washer" },
      {
        $setOnInsert: {
          role: "washer",
          name: "Washer / Employee",
          permissions: {},
        },
      },
      { upsert: true },
    );

    const user = existing ?? new User({ email: normalizedEmail });
    user.displayName = employee.name;
    user.role = "washer";
    user.employeeId = employee._id;
    user.status = "active";
    user.mustChangePassword = false;
    user.passwordHash = await hashPassword(temporaryPassword);
    user.invitationTokenHash = undefined;
    user.invitationExpiresAt = undefined;
    await user.save();
    if (existing) {
      await AuthSession.deleteMany({ userId: user._id });
    }
    await user.populate("employeeId", "name");
    await AuditLog.create({
      userId: req.auth?._id,
      action: existing ? "link_employee_account" : "create",
      entityType: "User",
      entityId: user._id,
      changes: {
        displayName: employee.name,
        email: normalizedEmail,
        role: "washer",
        employeeId: employee._id,
      },
      ipAddress: req.ip,
    });

    return res.status(existing ? 200 : 201).json({ user: publicUser(user) });
  } catch (error) {
    if (error?.code === 11000) {
      return next(httpError(409, "This employee or email already has a login account."));
    }
    return next(error);
  }
}

export async function inviteUser(req, res, next) {
  try {
    const { displayName, email, role } = req.body ?? {};
    if (
      typeof displayName !== "string" ||
      displayName.trim().length < 2 ||
      displayName.trim().length > 100 ||
      typeof email !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      typeof role !== "string"
    ) {
      throw httpError(400, "A valid name, email, and role are required.");
    }
    if (role === "washer" || role === "washer_employee") {
      throw httpError(400, "Create washer accounts from an active Employee record.");
    }
    if (role === "owner_admin") {
      throw httpError(400, "Owner/Admin access cannot be assigned to staff accounts.");
    }
    if (!(await RolePermission.exists({ role }))) {
      throw httpError(400, "The selected role does not exist.");
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await User.findOne({ email: normalizedEmail }).select(
      "+invitationTokenHash +invitationExpiresAt +passwordHash +pendingMfaSecretEncrypted +mfaSetupTokenHash +mfaSetupExpiresAt +mfaSecretEncrypted",
    );
    if (existing && existing.status !== "invited") {
      throw httpError(409, "A user with this email already exists.");
    }

    const token = createOpaqueToken();
    const invitationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const user =
      existing ??
      new User({
        displayName: displayName.trim(),
        email: normalizedEmail,
        role,
        status: "invited",
      });

    user.displayName = displayName.trim();
    user.role = role;
    user.invitationTokenHash = hashToken(token);
    user.invitationExpiresAt = invitationExpiresAt;
    user.passwordHash = undefined;
    user.mfaSecretEncrypted = undefined;
    user.pendingMfaSecretEncrypted = undefined;
    user.mfaSetupTokenHash = undefined;
    user.mfaSetupExpiresAt = undefined;
    try {
      await user.save();
    } catch (error) {
      if (error?.code === 11000) {
        throw httpError(409, "A user with this email already exists.");
      }
      throw error;
    }

    return res.status(existing ? 200 : 201).json({
      user: publicUser(user),
      activationUrl: `${env.frontendUrl}/activate?token=${encodeURIComponent(token)}`,
      expiresAt: invitationExpiresAt.toISOString(),
    });
  } catch (error) {
    return next(error);
  }
}

export async function updateUserRole(req, res, next) {
  try {
    const { id } = req.params;
    const { role } = req.body ?? {};
    if (!mongoose.isValidObjectId(id)) {
      throw httpError(400, "User ID is invalid.");
    }
    if (typeof role !== "string") {
      throw httpError(400, "The selected role does not exist.");
    }
    if (role === "owner_admin") {
      throw httpError(400, "Owner/Admin access cannot be assigned to staff accounts.");
    }
    if (!(await RolePermission.exists({ role }))) {
      throw httpError(400, "The selected role does not exist.");
    }

    const user = await User.findById(id);
    if (!user) {
      throw httpError(404, "User not found.");
    }
    if (user.employeeId && role !== "washer") {
      throw httpError(400, "Employee-linked accounts must keep the Washer / Employee role.");
    }
    if (!user.employeeId && ["washer", "washer_employee"].includes(role)) {
      throw httpError(400, "Washer roles must be linked to an Employee record.");
    }
    if (String(user._id) === String(req.auth?._id) && role !== "owner_admin") {
      throw httpError(400, "You cannot remove your own Owner/Admin access.");
    }

    const previousRole = user.role;
    user.role = role;
    await user.save();
    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "User",
      entityId: user._id,
      changes: { before: { role: previousRole }, after: { role } },
      ipAddress: req.ip,
    });

    return res.json({ user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
}

export async function activateUser(req, res, next) {
  try {
    const { id } = req.params;
    const { password } = req.body ?? {};
    if (!mongoose.isValidObjectId(id)) {
      throw httpError(400, "User ID is invalid.");
    }
    if (!validatePassword(password)) {
      throw httpError(400, "Password must be between 12 and 128 characters.");
    }

    const user = await User.findById(id).select(
      "+passwordHash +invitationTokenHash +invitationExpiresAt",
    );
    if (!user) {
      throw httpError(404, "User not found.");
    }
    if (!["invited", "disabled"].includes(user.status)) {
      throw httpError(409, "Only invited or disabled users can be activated.");
    }

    const previousStatus = user.status;
    user.passwordHash = await hashPassword(password);
    user.invitationTokenHash = undefined;
    user.invitationExpiresAt = undefined;
    user.status = "active";
    user.mustChangePassword = !user.employeeId;
    await user.save();
    await AuthSession.deleteMany({ userId: user._id });
    await AuditLog.create({
      userId: req.auth?._id,
      action: "activate",
      entityType: "User",
      entityId: user._id,
      changes: { before: { status: previousStatus }, after: { status: "active" } },
      ipAddress: req.ip,
    });

    return res.json({ user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
}

export async function deleteUser(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      throw httpError(400, "User ID is invalid.");
    }

    const user = await User.findById(id).lean();
    if (!user) {
      throw httpError(404, "User not found.");
    }
    if (String(user._id) === String(req.auth?._id)) {
      throw httpError(400, "You cannot delete your own account.");
    }

    await AuthSession.deleteMany({ userId: user._id });
    const deleted = await User.deleteOne({ _id: user._id });
    if (deleted.deletedCount !== 1) {
      throw httpError(404, "User not found.");
    }

    await AuditLog.create({
      userId: req.auth?._id,
      action: "delete",
      entityType: "User",
      entityId: user._id,
      changes: {
        displayName: user.displayName,
        email: user.email,
        role: user.role,
        status: user.status,
      },
      ipAddress: req.ip,
    });

    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
}

export async function updateUserPassword(req, res, next) {
  try {
    const { id } = req.params;
    const { password } = req.body ?? {};
    if (!mongoose.isValidObjectId(id)) {
      throw httpError(400, "User ID is invalid.");
    }
    const user = await User.findById(id).select("+passwordHash");
    if (!user) {
      throw httpError(404, "User not found.");
    }
    if (!validatePassword(password)) {
      throw httpError(400, "Password must be between 6 and 128 characters.");
    }

    user.passwordHash = await hashPassword(password);
    user.mustChangePassword = false;
    if (user.status === "invited" || user.status === "disabled") {
      user.status = "active";
    }
    await user.save();
    await AuthSession.deleteMany({ userId: user._id });
    await AuditLog.create({
      userId: req.auth?._id,
      action: "update_password",
      entityType: "User",
      entityId: user._id,
      changes: { action: "password_reset_by_admin" },
      ipAddress: req.ip,
    });

    return res.json({ message: "Password updated successfully.", user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
}

export async function updateUserDetails(req, res, next) {
  try {
    const { id } = req.params;
    const { displayName, email, role, password } = req.body ?? {};
    if (!mongoose.isValidObjectId(id)) {
      throw httpError(400, "User ID is invalid.");
    }

    const user = await User.findById(id).select("+passwordHash");
    if (!user) {
      throw httpError(404, "User not found.");
    }

    const changes = {};
    let invalidateSessions = false;
    if (typeof displayName === "string" && displayName.trim().length >= 2) {
      changes.displayName = { before: user.displayName, after: displayName.trim() };
      user.displayName = displayName.trim();
    }

    if (email !== undefined) {
      if (
        typeof email !== "string" ||
        email.trim().length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
      ) {
        throw httpError(400, "Enter a valid email address.");
      }
      const normalizedEmail = email.trim().toLowerCase();
      if (normalizedEmail !== user.email) {
        if (await User.exists({ email: normalizedEmail, _id: { $ne: user._id } })) {
          throw httpError(409, "This email already belongs to another account.");
        }
        changes.email = { before: user.email, after: normalizedEmail };
        user.email = normalizedEmail;
        invalidateSessions = true;
      }
    }

    if (typeof role === "string") {
      if (role === "owner_admin" && user.role !== "owner_admin") {
        throw httpError(400, "Owner/Admin access cannot be assigned to staff accounts.");
      }
      if (role !== "owner_admin" && !(await RolePermission.exists({ role }))) {
        throw httpError(400, "The selected role does not exist.");
      }
      if (user.employeeId && role !== "washer") {
        throw httpError(400, "Employee-linked accounts must keep the Washer / Employee role.");
      }
      if (!user.employeeId && ["washer", "washer_employee"].includes(role)) {
        throw httpError(400, "Washer roles must be linked to an Employee record.");
      }
      if (String(user._id) === String(req.auth?._id) && role !== "owner_admin") {
        throw httpError(400, "You cannot remove your own Owner/Admin access.");
      }
      changes.role = { before: user.role, after: role };
      user.role = role;
    }

    if (typeof password === "string" && password.length > 0) {
      if (!validatePassword(password)) {
        throw httpError(400, "Password must be between 6 and 128 characters.");
      }
      user.passwordHash = await hashPassword(password);
      user.mustChangePassword = false;
      changes.passwordChanged = true;
      invalidateSessions = true;
      if (user.status === "invited" || user.status === "disabled") {
        user.status = "active";
      }
    }

    if (user.employeeId) {
      user.mustChangePassword = false;
    }

    await user.save();
    if (invalidateSessions) {
      await AuthSession.deleteMany({ userId: user._id });
    }
    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "User",
      entityId: user._id,
      changes,
      ipAddress: req.ip,
    });

    return res.json({ user: publicUser(user), message: "User updated successfully." });
  } catch (error) {
    if (error?.code === 11000) {
      return next(httpError(409, "This email already belongs to another account."));
    }
    return next(error);
  }
}
