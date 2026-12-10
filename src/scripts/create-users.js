import mongoose from "mongoose";
import { env } from "../config/env.js";
import { RolePermission } from "../models/role-permission.model.js";
import { User } from "../models/user.model.js";
import { hashPassword } from "../utils/security.js";

const demoUsers = [
  {
    displayName: "Owner Admin",
    email: "admin@gmail.com",
    password: "Admin@123",
    role: "owner_admin",
  },
  {
    displayName: "Manager User",
    email: "manager@tanker.local",
    password: "Manager@123456",
    role: "manager",
  },
  {
    displayName: "Entry Operator",
    email: "operator@tanker.local",
    password: "Operator@123456",
    role: "entry_operator",
  },
  {
    displayName: "Accountant User",
    email: "accountant@tanker.local",
    password: "Accountant@123456",
    role: "accountant",
  },
  {
    displayName: "Washer Employee",
    email: "washer@tanker.local",
    password: "Washer@123456",
    role: "washer_employee",
  },
];

const rolePermissions = {
  manager: {
    customers: ["view_global", "create", "update"],
    vehicles: ["view_global", "create", "update"],
    washTypesRates: ["view_global", "update"],
    washAreas: ["view_global", "create", "update"],
    washEntries: ["view_global", "create", "update", "approve"],
    washStatuses: ["view_global", "update"],
    receipts: ["view_global"],
    employees: ["view_global"],
    adjustmentPayments: ["view_global", "create"],
    reports: ["view_global"],
  },
  entry_operator: {
    customers: ["view_global", "create"],
    vehicles: ["view_global", "create"],
    washTypesRates: ["view_global"],
    washAreas: ["view_global"],
    washEntries: ["view_own", "create"],
    washStatuses: ["view_own", "update"],
    receipts: ["view_own"],
    employees: ["view_global"],
  },
  accountant: {
    customerLedger: ["view_global", "create"],
    cashBank: ["view_global", "create"],
    expenses: ["view_global", "create"],
    employees: ["view_global", "create"],
    salary: ["view_global", "create"],
    adjustmentPayments: ["view_global", "create"],
    accounting: ["view_global"],
    reports: ["view_global", "export"],
  },
  washer_employee: {
    // Washers see the whole job queue (so they know what to wash next) and can
    // move a wash through its stages, but have no access to money, so the UI
    // hides every price from them.
    washEntries: ["view_global"],
    washStatuses: ["view_global", "update"],
  },
};

async function createDevelopmentUsers() {
  if (env.nodeEnv === "production") {
    throw new Error("Development demo accounts cannot be created in production.");
  }

  let databaseHost;
  try {
    databaseHost = new URL(env.mongoUri).hostname;
  } catch {
    throw new Error("MONGODB_URI must be a valid MongoDB connection URL.");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(databaseHost)) {
    if (process.env.ALLOW_REMOTE_DEMO_SEED !== "true") {
      throw new Error(
        "Remote demo seeding requires ALLOW_REMOTE_DEMO_SEED=true and a non-production environment.",
      );
    }
  }

  await mongoose.connect(env.mongoUri, {
    serverSelectionTimeoutMS: env.mongoServerSelectionTimeoutMs,
  });

  for (const [role, permissions] of Object.entries(rolePermissions)) {
    await RolePermission.updateOne(
      { role },
      { $setOnInsert: { role, permissions } },
      { upsert: true },
    );
  }

  let created = 0;
  let skipped = 0;
  const createdUsers = [];
  for (const demoUser of demoUsers) {
    const existing = await User.findOne({ email: demoUser.email }).select("_id");
    if (existing) {
      skipped += 1;
      console.log(`Skipped existing account: ${demoUser.email}`);
      continue;
    }

    try {
      await User.create({
        displayName: demoUser.displayName,
        email: demoUser.email,
        role: demoUser.role,
        status: "active",
        passwordHash: await hashPassword(demoUser.password),
      });
      created += 1;
      createdUsers.push(demoUser);
    } catch (error) {
      if (error?.code !== 11000) throw error;
      skipped += 1;
      console.log(`Skipped concurrently created account: ${demoUser.email}`);
    }
  }

  console.log(`Created ${created} demo accounts; skipped ${skipped} existing accounts.`);
  if (createdUsers.length === 0) {
    console.log("No passwords were changed; sign in with the existing account credentials.");
  }
  for (const { email, password } of createdUsers) {
    console.log(`  ${email} / ${password}`);
  }
}

createDevelopmentUsers()
  .catch((error) => {
    console.error(`Could not create development users: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
