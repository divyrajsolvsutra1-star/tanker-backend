import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOpaqueToken,
  hashPassword,
  hashToken,
  validatePassword,
  verifyPassword,
} from "../src/utils/security.js";
import { getViewScope, hasPermission, requireAuth } from "../src/middleware/auth.js";
import { AuthSession } from "../src/models/auth-session.model.js";
import { normalizePermissions } from "../src/controllers/roles.controller.js";
import { RolePermission } from "../src/models/role-permission.model.js";
import { resolveSalaryEmployeeId } from "../src/controllers/finance.controller.js";

test("password hashing verifies only the original password", async () => {
  const hash = await hashPassword("correct horse battery staple");

  assert.equal(await verifyPassword("correct horse battery staple", hash), true);
  assert.equal(await verifyPassword("different password", hash), false);
});

test("password policy rejects values outside the supported length", () => {
  assert.equal(validatePassword("short"), false);
  assert.equal(validatePassword("123456"), true);
  assert.equal(validatePassword("long enough password"), true);
  assert.equal(validatePassword("x".repeat(129)), false);
});

test("opaque invitation tokens are high entropy and stored as one-way hashes", () => {
  const first = createOpaqueToken();
  const second = createOpaqueToken();

  assert.notEqual(first, second);
  assert.notEqual(hashToken(first), first);
  assert.equal(hashToken(first).length, 64);
});

test("linked employee permissions default safely and follow the saved role policy", async () => {
  const employee = { role: "washer", employeeId: "employee-1" };
  const originalFindOne = RolePermission.findOne;
  let savedPermissions = {};
  RolePermission.findOne = () => ({
    lean: async () => ({ permissions: savedPermissions }),
  });

  try {
    assert.equal(await hasPermission(employee, "washEntries", "read"), true);
    assert.equal(await hasPermission(employee, "washStatuses", "update"), true);
    assert.equal(await hasPermission(employee, "washEntries", "create"), false);
    assert.equal(await getViewScope(employee, "washEntries"), "assigned");
    assert.equal(await getViewScope(employee, "employees"), null);

    savedPermissions = {
      washEntries: ["view_global", "create"],
      washStatuses: ["update"],
      expenses: ["view_global"],
    };
    assert.equal(await hasPermission(employee, "expenses", "read"), true);
    assert.equal(await hasPermission(employee, "expenses", "create"), false);
    assert.equal(await hasPermission(employee, "washEntries", "create"), true);
    assert.equal(await getViewScope(employee, "washEntries"), "assigned");

    savedPermissions = { washEntries: [], washStatuses: [] };
    assert.equal(await hasPermission(employee, "washEntries", "read"), false);
    assert.equal(await hasPermission(employee, "washStatuses", "update"), false);
  } finally {
    RolePermission.findOne = originalFindOne;
  }
});

test("unlinked legacy washer roles have no permissions", async () => {
  const legacyWasher = { role: "washer" };

  assert.equal(await hasPermission(legacyWasher, "washEntries", "read"), false);
  assert.equal(await getViewScope(legacyWasher, "washEntries"), null);
});

test("employee salary operations are scoped to the linked employee", () => {
  const employee = { role: "washer", employeeId: "employee-1" };

  assert.equal(resolveSalaryEmployeeId(employee), "employee-1");
  assert.equal(resolveSalaryEmployeeId(employee, "employee-1"), "employee-1");
  assert.throws(
    () => resolveSalaryEmployeeId(employee, "employee-2"),
    { status: 403 },
  );
  assert.equal(
    resolveSalaryEmployeeId({ role: "owner_admin" }, "employee-2"),
    "employee-2",
  );
});

test("role permission updates migrate legacy view actions and reject unknown modules", () => {
  assert.deepEqual(
    normalizePermissions({
      washEntries: ["read", "export"],
      washStatuses: ["update"],
    }),
    {
      washEntries: ["view_global", "export"],
      washStatuses: ["update"],
    },
  );
  assert.throws(
    () => normalizePermissions({ dashboard: ["read"] }),
    { status: 400 },
  );
});

test("requireAuth accepts Authorization Bearer tokens when third-party cookies are blocked", async () => {
  const originalFindOne = AuthSession.findOne;
  let queriedHash = null;
  AuthSession.findOne = ({ tokenHash }) => {
    queriedHash = tokenHash;
    return {
      populate: async () => ({
        _id: "session-1",
        userId: {
          status: "active",
          role: "owner_admin",
          mustChangePassword: false,
          toObject: () => ({
            _id: "user-1",
            displayName: "Owner",
            email: "owner@example.com",
            role: "owner_admin",
            mustChangePassword: false,
          }),
        },
      }),
    };
  };

  try {
    const token = "mobile-opaque-session-token";
    const req = {
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
      originalUrl: "/api/auth/me",
    };
    const res = {
      statusCode: 200,
      append() { },
      status(code) { this.statusCode = code; return this; },
      json() { return this; },
    };
    let nextCalled = false;
    await requireAuth(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(queriedHash, hashToken(token));
    assert.equal(req.auth?.email, "owner@example.com");
  } finally {
    AuthSession.findOne = originalFindOne;
  }
});
