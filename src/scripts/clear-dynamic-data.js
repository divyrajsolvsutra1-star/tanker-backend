import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { Expense } from "../models/expense.model.js";
import { Journal, Account } from "../models/accounting.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { Employee } from "../models/employee.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { SalaryTransaction } from "../models/salary.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { WashType } from "../models/wash-type.model.js";
import { User } from "../models/user.model.js";
import { AuthSession } from "../models/auth-session.model.js";
import { Cargo } from "../models/cargo.model.js";
import { MonthlyTarget } from "../models/monthly-target.model.js";
import { ReceiptShare } from "../models/receipt-share.model.js";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { initializeDefaults } from "../config/seed-defaults.js";

async function clearData() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("No MONGODB_URI in .env");
  console.log("Connecting to MongoDB...");
  await mongoose.connect(uri);

  console.log("Clearing all dynamic operational data...");
  const delCustomers = await Customer.deleteMany({});
  const delVehicles = await Vehicle.deleteMany({});
  const delWashes = await WashEntry.deleteMany({});
  const delExpenses = await Expense.deleteMany({});
  const delJournals = await Journal.deleteMany({});
  const delPayments = await LedgerPayment.deleteMany({});
  const delTransactions = await CashBankTransaction.deleteMany({});
  const delEmployees = await Employee.deleteMany({});
  const delBankAccounts = await BankAccount.deleteMany({});
  const delSalaries = await SalaryTransaction.deleteMany({});
  const delAuditLogs = await AuditLog.deleteMany({});
  const delAuthSessions = await AuthSession.deleteMany({});
  const delCargos = await Cargo.deleteMany({});
  const delTargets = await MonthlyTarget.deleteMany({});
  const delReceiptShares = await ReceiptShare.deleteMany({});
  const delAdjustments = await AdjustmentPayment.deleteMany({ recordKind: "adjustment_payment" });

  // Reset WashType company rates
  await WashType.updateMany({}, { rates: [] });

  // Reset Account opening balances
  await Account.updateMany({}, { openingBalance: 0 });

  // Ensure default master structures exist
  await initializeDefaults();

  console.log("Deleted summary:");
  console.log("- Customers deleted:", delCustomers.deletedCount);
  console.log("- Vehicles deleted:", delVehicles.deletedCount);
  console.log("- Wash entries deleted:", delWashes.deletedCount);
  console.log("- Expenses deleted:", delExpenses.deletedCount);
  console.log("- Journals deleted:", delJournals.deletedCount);
  console.log("- Ledger payments deleted:", delPayments.deletedCount);
  console.log("- Cash & bank transactions deleted:", delTransactions.deletedCount);
  console.log("- Employees deleted:", delEmployees.deletedCount);
  console.log("- Bank accounts deleted:", delBankAccounts.deletedCount);
  console.log("- Salary transactions deleted:", delSalaries.deletedCount);
  console.log("- Audit logs deleted:", delAuditLogs.deletedCount);
  console.log("- Auth sessions deleted:", delAuthSessions.deletedCount);
  console.log("- Cargo records deleted:", delCargos.deletedCount);
  console.log("- Monthly targets deleted:", delTargets.deletedCount);
  console.log("- Receipt shares deleted:", delReceiptShares.deletedCount);
  console.log("- Adjustment payments deleted:", delAdjustments.deletedCount);

  const remainingUserCount = await User.countDocuments();
  console.log("\nPreserved login accounts:", remainingUserCount);

  await mongoose.disconnect();
  console.log("\nDatabase cleaned successfully: 0 dynamic records remaining.");
}

clearData().catch((err) => {
  console.error("Error clearing data:", err);
  process.exit(1);
});
