import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import { User } from "../models/user.model.js";
import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { Expense } from "../models/expense.model.js";
import { Journal } from "../models/accounting.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { Employee } from "../models/employee.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { SalaryTransaction } from "../models/salary.model.js";

async function run() {
  const uri = process.env.MONGODB_URI;
  console.log("Connecting to:", uri ? uri.replace(/:[^:@]+@/, ":***@") : "NO URI");
  await mongoose.connect(uri);
  console.log("Counts:");
  console.log("Users:", await User.countDocuments());
  console.log("Customers:", await Customer.countDocuments());
  console.log("Vehicles:", await Vehicle.countDocuments());
  console.log("WashEntries:", await WashEntry.countDocuments());
  console.log("Expenses:", await Expense.countDocuments());
  console.log("Journals:", await Journal.countDocuments());
  console.log("LedgerPayments:", await LedgerPayment.countDocuments());
  console.log("CashBankTransactions:", await CashBankTransaction.countDocuments());
  console.log("Employees:", await Employee.countDocuments());
  console.log("BankAccounts:", await BankAccount.countDocuments());
  console.log("SalaryTransactions:", await SalaryTransaction.countDocuments());
  await mongoose.disconnect();
}
run().catch(console.error);
