import mongoose from "mongoose";

// Dashboard is intentionally absent: it is a read-only summary available to
// every signed-in user and is not permission-controlled.
export const PERMISSION_MODULES = [
  "customers",
  "vehicles",
  "washTypesRates",
  "washAreas",
  "washEntries",
  "washStatuses",
  "receipts",
  "customerLedger",
  "adjustmentPayments",
  "cashBank",
  "expenses",
  "employees",
  "salary",
  "accounting",
  "reports",
  "userManagement",
  "auditLogs",
];

/**
 * `view_global` sees every record in the module; `view_own` sees only records
 * the signed-in user created. They are mutually exclusive - `view_global` wins
 * when both are granted.
 */
export const VIEW_ACTIONS = ["view_global", "view_own"];

export const PERMISSION_ACTIONS = [
  ...VIEW_ACTIONS,
  "create",
  "update",
  "delete",
  "deactivate",
  "approve",
  "export",
];

export const DEFAULT_WORKER_PERMISSIONS = Object.freeze({
  washEntries: Object.freeze(["view_own"]),
  washStatuses: Object.freeze(["update"]),
});

const rolePermissionSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      required: true,
      unique: true,
    },
    name: {
      type: String,
      trim: true,
      maxlength: 60,
    },
    permissions: {
      type: Map,
      of: [String],
      default: {},
    },
  },
  { timestamps: true },
);

export const RolePermission =
  mongoose.models.RolePermission ??
  mongoose.model("RolePermission", rolePermissionSchema);
