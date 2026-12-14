import { Router } from "express";
import { requireAuth, requirePermission } from "../middleware/auth.js";
import { requireDatabase } from "../middleware/require-database.js";
import { createCrudController } from "../controllers/crud.controller.js";
import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { createVehicle, updateVehicle } from "../controllers/vehicle.controller.js";
import { createCustomer, updateCustomer, removeCustomer } from "../controllers/customer.controller.js";
import { createBankAccount, updateBankAccount, removeBankAccount } from "../controllers/bank-account.controller.js";
import { washEntryTotal } from "../utils/wash-billing.js";
import { WashType } from "../models/wash-type.model.js";
import { WashArea } from "../models/wash-area.model.js";
import {
  listWashAreas,
  getWashArea,
  createWashArea,
  updateWashArea,
} from "../controllers/wash-area.controller.js";
import { Employee } from "../models/employee.model.js";
import { Expense } from "../models/expense.model.js";
import { ExpenseCategory } from "../models/expense-category.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { SalaryTransaction } from "../models/salary.model.js";
import { User } from "../models/user.model.js";
import { Settings } from "../models/settings.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import {
  createWashEntry,
  deleteWashEntry,
  listWashEntries,
  nextEntryNumber,
  updateWashStatus,
  updateWashEntry,
  updateWashEntryCertificateVerification,
} from "../controllers/wash.controller.js";
import { getDashboard } from "../controllers/dashboard.controller.js";
import {
  getMonthlyTarget,
  saveMonthlyTarget,
  deleteMonthlyTarget,
} from "../controllers/target.controller.js";
import {
  createCustomerPayment,
  listCustomerPayments,
  cancelCustomerPayment,
  getCustomerLedger,
  getCustomerCreditStatus,
  getSalaryRegister,
  createSalaryTransaction,
  listAccounting,
  listCashBankTransactions,
  createCashBankTransfer,
  listSalaryTransactions,
  getEmployeeSalaryLedger,
  getBankAccountSummaries,
} from "../controllers/finance.controller.js";
import {
  listAdjustmentPayments,
  getAdjustmentPayment,
  createAdjustmentPayment,
  cancelAdjustmentPayment,
} from "../controllers/adjustment.controller.js";
import {
  listExpenses,
  getExpense,
  createExpense,
  updateExpense,
  removeExpense,
} from "../controllers/expense.controller.js";
import {
  getTrialBalance,
  getProfitAndLoss,
  getBalanceSheet,
  getGeneralLedger,
  getDayBook,
  getCashBook,
  getBankBook,
  getSalaryReport,
  getExpenseReport,
  getWashTypeWiseReport,
  getCustomerWiseReport
} from "../controllers/reports.controller.js";
import {
  getCashFlowStatement,
  getVoucherRegister,
  getVehicleHistoryReport,
  getEmployeeWorkReport,
  getOverdueReport,
  getCollectionReport,
} from "../controllers/reports-extra.controller.js";
import {
  listAccounts,
  createAccount,
  updateAccount,
  removeAccount,
  listJournals,
  createJournalVoucher,
  reverseJournalVoucher,
} from "../controllers/accounting.controller.js";
import { exportReport, listExportFormats } from "../controllers/export.controller.js";
import {
  getWhatsAppSettings,
  getWhatsAppStatus,
  saveWhatsAppSettings,
  shareWashEntryReceipt,
  testWhatsAppConnection,
} from "../controllers/whatsapp.controller.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { isValidEmail, isValidGst } from "../utils/validators.js";

const router = Router();
router.use(requireDatabase, requireAuth);

function addCrud(path, Model, moduleName, searchFields, references = [], overrides = {}) {
  const c = createCrudController(Model, searchFields, references);
  router.get(path, requirePermission(moduleName, "read"), overrides.list || c.list);
  router.get(`${path}/:id`, requirePermission(moduleName, "read"), overrides.get || c.get);
  router.post(path, requirePermission(moduleName, "create"), overrides.create || c.create);
  router.put(`${path}/:id`, requirePermission(moduleName, "update"), overrides.update || c.update);
  router.delete(`${path}/:id`, requirePermission(moduleName, "delete"), overrides.remove || c.remove);
}

// Dashboard is a read-only summary available to every signed-in user.
router.get("/dashboard", (req, res, next) => {
  if (req.auth?.employeeId) {
    return res.status(403).json({ error: "Dashboard is not available for employee accounts." });
  }
  return getDashboard(req, res, next);
});
addCrud(
  "/customers",
  Customer,
  "customers",
  ["name", "ownerName", "contactPerson", "mobileNumber", "gstNumber"],
  [
    { model: Vehicle, field: "customerId", label: "vehicles" },
    { model: WashType, field: "rates.customerId", label: "wash-type rates" },
    { model: WashEntry, field: "customerId", label: "wash entries" },
    { model: LedgerPayment, field: "customerId", label: "ledger payments" },
  ],
  // Custom handlers post an opening-balance journal so the books reflect
  // pre-system customer dues.
  { create: createCustomer, update: updateCustomer, remove: removeCustomer },
);
addCrud(
  "/vehicles",
  Vehicle,
  "vehicles",
  ["vehicleNumber", "driverName", "driverMobileNumber"],
  [{ model: WashEntry, field: "vehicleId", label: "wash entries" }],
  { create: createVehicle, update: updateVehicle },
);
addCrud(
  "/wash-types",
  WashType,
  "washTypesRates",
  ["name", "description"],
  [{ model: WashEntry, field: "washTypeId", label: "wash entries" }],
);
// Washing bays. Each area runs its own queue, so services handled in
// different areas never hold each other up.
addCrud(
  "/wash-areas",
  WashArea,
  "washAreas",
  ["name", "code", "description"],
  [{ model: WashEntry, field: "washAreaId", label: "wash entries" }],
  { list: listWashAreas, get: getWashArea, create: createWashArea, update: updateWashArea },
);
addCrud(
  "/employees",
  Employee,
  "employees",
  ["name", "mobileNumber", "address"],
  [
    { model: WashEntry, field: "employeeIds", label: "wash entries" },
    { model: SalaryTransaction, field: "employeeId", label: "salary transactions" },
    { model: User, field: "employeeId", label: "login accounts" },
  ],
);
// Monthly business targets with live achievement, shown on the dashboard.
router.get("/targets/monthly", requirePermission("reports", "read"), getMonthlyTarget);
router.post("/targets/monthly", requirePermission("reports", "create"), saveMonthlyTarget);
router.delete("/targets/monthly/:month", requirePermission("reports", "delete"), deleteMonthlyTarget);

router.get("/expenses", requirePermission("expenses", "read"), listExpenses);
router.get("/expenses/:id", requirePermission("expenses", "read"), getExpense);
router.post("/expenses", requirePermission("expenses", "create"), createExpense);
router.put("/expenses/:id", requirePermission("expenses", "update"), updateExpense);
router.delete("/expenses/:id", requirePermission("expenses", "delete"), removeExpense);
addCrud(
  "/expense-categories",
  ExpenseCategory,
  "expenses",
  ["name", "description"],
);
addCrud(
  "/bank-accounts",
  BankAccount,
  "cashBank",
  ["bankName", "accountName", "accountNumber"],
  [
    { model: CashBankTransaction, field: "fromAccountId", label: "transfers from this account" },
    { model: CashBankTransaction, field: "toAccountId", label: "transfers to this account" },
    { model: LedgerPayment, field: "bankAccountId", label: "ledger payments" },
    { model: SalaryTransaction, field: "bankAccountId", label: "salary transactions" },
    { model: WashEntry, field: "bankAccountId", label: "wash entries" },
    { model: Expense, field: "accountId", label: "expenses" },
  ],
  // Custom handlers post an opening-balance journal so 1201 Bank stays in sync.
  { create: createBankAccount, update: updateBankAccount, remove: removeBankAccount },
);
router.get("/settings", requirePermission("auditLogs", "read"), async (req, res, next) => {
  try {
    const items = await Settings.find({
      recordKind: { $ne: "adjustment_payment" },
      key: { $not: /^ADJP-/ },
    }).sort({ key: 1 }).lean();
    // The WhatsApp gateway key is a credential; it is configured and read
    // back through /whatsapp/settings, which only ever returns it masked.
    res.json({
      items: items.map((item) =>
        item.key === "whatsapp" && item.value?.apiKey
          ? { ...item, value: { ...item.value, apiKey: "" } }
          : item,
      ),
    });
  } catch (error) { next(error); }
});
router.post("/settings", requirePermission("auditLogs", "update"), async (req, res, next) => {
  try {
    let { key, value } = req.body || {};
    if (!key) throw Object.assign(new Error("Setting key is required."), { status: 400 });
    if (String(key).startsWith("ADJP-")) {
      throw Object.assign(new Error("Reserved adjustment voucher key."), { status: 400 });
    }
    // Writing "whatsapp" here would blank the API key, which this endpoint
    // never hands out; PUT /whatsapp/settings preserves it instead.
    if (key === "whatsapp") {
      throw Object.assign(new Error("Use PUT /whatsapp/settings to change WhatsApp settings."), { status: 400 });
    }
    if (key === "business" && value?.gstNumber && !isValidGst(String(value.gstNumber).trim().toUpperCase())) {
      throw Object.assign(new Error("Business GST number must be a valid 15-character GSTIN."), { status: 400 });
    }
    if (key === "business" && value?.panNumber && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(value.panNumber).trim().toUpperCase())) {
      throw Object.assign(new Error("Business PAN number must be a valid 10-character PAN."), { status: 400 });
    }
    if (key === "business" && value?.email && !isValidEmail(String(value.email).trim())) {
      throw Object.assign(new Error("Business email must be valid."), { status: 400 });
    }
    if (key === "business" && value?.invoiceNumberPrefix !== undefined && !/^[A-Z0-9]{1,10}$/i.test(String(value.invoiceNumberPrefix).trim())) {
      throw Object.assign(new Error("Invoice number prefix must be 1 to 10 letters or numbers."), { status: 400 });
    }
    if (key === "business" && value?.invoiceNumberStart !== undefined && (!Number.isInteger(Number(value.invoiceNumberStart)) || Number(value.invoiceNumberStart) < 1 || Number(value.invoiceNumberStart) > 99999)) {
      throw Object.assign(new Error("Invoice series starting number must be between 1 and 99,999."), { status: 400 });
    }
    if (key === "business" && value && typeof value === "object" && value.gstNumber) {
      value = { ...value, gstNumber: String(value.gstNumber).trim().toUpperCase() };
    }
    if (key === "business" && value && typeof value === "object") {
      value = {
        ...value,
        ...(value.panNumber ? { panNumber: String(value.panNumber).trim().toUpperCase() } : {}),
        ...(value.email ? { email: String(value.email).trim().toLowerCase() } : {}),
        ...(value.invoiceNumberPrefix ? { invoiceNumberPrefix: String(value.invoiceNumberPrefix).trim().toUpperCase() } : {}),
        ...(value.invoiceNumberStart !== undefined ? { invoiceNumberStart: Number(value.invoiceNumberStart) } : {}),
      };
    }
    const item = await Settings.findOneAndUpdate({ key }, { $set: { value } }, { upsert: true, new: true, setDefaultsOnInsert: true });
    res.json({ item });
  } catch (error) { next(error); }
});
// WhatsApp gateway credentials. Read gives back a masked key; the test call
// proves the key works and lists the devices that can send.
// Anyone who may print a receipt may also ask whether it can be sent.
router.get("/whatsapp/status", requirePermission("receipts", "read"), getWhatsAppStatus);
router.get("/whatsapp/settings", requirePermission("auditLogs", "read"), getWhatsAppSettings);
router.put("/whatsapp/settings", requirePermission("auditLogs", "update"), saveWhatsAppSettings);
router.post("/whatsapp/test", requirePermission("auditLogs", "update"), testWhatsAppConnection);

router.get("/audit-logs", requirePermission("auditLogs", "read"), async (req, res, next) => {
  try {
    const items = await AuditLog.find().populate("userId", "displayName email").sort({ createdAt: -1 }).limit(500).lean();
    res.json({ items });
  } catch (error) { next(error); }
});

router.get("/wash-entries", requirePermission("washEntries", "read"), listWashEntries);
router.get("/wash-entries/next-number", requirePermission("washEntries", "create"), async (req, res, next) => {
  try {
    res.json({ entryNumber: await nextEntryNumber() });
  } catch (error) { next(error); }
});
router.get("/wash-entries/check-number", requirePermission("washEntries", "read"), async (req, res, next) => {
  try {
    const entryNumber = String(req.query.entryNumber || "").trim().toUpperCase();
    if (!entryNumber || entryNumber.length > 40 || !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(entryNumber)) {
      throw Object.assign(new Error("Enter a valid invoice number using letters, numbers, and hyphens."), { status: 400 });
    }
    const filter = { entryNumber };
    if (req.query.excludeId) {
      if (!/^[a-f\d]{24}$/i.test(String(req.query.excludeId))) {
        throw Object.assign(new Error("Wash entry ID is invalid."), { status: 400 });
      }
      filter._id = { $ne: req.query.excludeId };
    }
    res.json({ available: !(await WashEntry.exists(filter)) });
  } catch (error) { next(error); }
});
router.post("/wash-entries", requirePermission("washEntries", "create"), createWashEntry);
router.get("/wash-entries/:id", requirePermission("receipts", "read"), async (req, res, next) => {
  try {
    const { WashEntry } = await import("../models/wash-entry.model.js");
    const filter = {
      _id: req.params.id,
      ...(req.auth?.employeeId ? { employeeIds: req.auth.employeeId } : {}),
    };
    const query = WashEntry.findOne(filter);
    if (req.auth?.employeeId) {
      query
        .select("_id entryNumber customerId vehicleId washTypeId employeeIds driverName cargoName status statusHistory entryDate")
        .populate("customerId", "name")
        .populate({
          path: "vehicleId",
          select: "vehicleNumber driverName driverMobileNumber make customerId",
          populate: { path: "customerId", select: "name customerType" },
        })
        .populate("washTypeId", "name durationMinutes")
        .populate("employeeIds", "name");
    } else {
      query
        .populate("customerId")
        .populate({
          path: "vehicleId",
          populate: { path: "customerId", select: "name customerType" },
        })
        .populate("washTypeId employeeIds");
    }
    const item = await query.lean();
    if (!item) throw Object.assign(new Error("Wash entry not found."), { status: 404 });
    res.json({ item });
  } catch (error) { next(error); }
});
// Shares the printed slip over WhatsApp. The browser posts the same PDF it
// would print, so the message and the paper slip can never disagree.
router.post(
  "/wash-entries/:id/whatsapp",
  requirePermission("receipts", "read"),
  shareWashEntryReceipt,
);
router.put("/wash-entries/:id", requirePermission("washEntries", "update"), updateWashEntry);
router.patch(
  "/wash-entries/:id/certificate-verification",
  requirePermission("washStatuses", "update"),
  updateWashEntryCertificateVerification,
);
router.patch("/wash-entries/:id/status", requirePermission("washStatuses", "update"), updateWashStatus);
router.delete("/wash-entries/:id", requirePermission("washEntries", "delete"), deleteWashEntry);

router.get("/ledger/payments", requirePermission("customerLedger", "read"), listCustomerPayments);
router.post("/ledger/payments", requirePermission("customerLedger", "create"), createCustomerPayment);
router.delete("/ledger/payments/:id", requirePermission("customerLedger", "delete"), cancelCustomerPayment);
router.get("/customers/:customerId/credit-status", requirePermission("customerLedger", "read"), getCustomerCreditStatus);
router.get("/ledger/:customerId", requirePermission("customerLedger", "read"), getCustomerLedger);

router.get("/adjustments/accounts", requirePermission("adjustmentPayments", "read"), listAccounts);
router.get("/adjustments", requirePermission("adjustmentPayments", "read"), listAdjustmentPayments);
router.get("/adjustments/:id", requirePermission("adjustmentPayments", "read"), getAdjustmentPayment);
router.post("/adjustments", requirePermission("adjustmentPayments", "create"), createAdjustmentPayment);
router.delete("/adjustments/:id", requirePermission("adjustmentPayments", "delete"), cancelAdjustmentPayment);

router.get("/salary/register", requirePermission("salary", "read"), getSalaryRegister);
router.get("/salary/transactions", requirePermission("salary", "read"), listSalaryTransactions);
router.get("/salary/ledger/:employeeId", requirePermission("salary", "read"), getEmployeeSalaryLedger);
router.post("/salary/transactions", requirePermission("salary", "create"), createSalaryTransaction);

router.get("/accounting", requirePermission("accounting", "read"), listAccounting);
router.get("/accounting/accounts", requirePermission("accounting", "read"), listAccounts);
router.post("/accounting/accounts", requirePermission("accounting", "create"), createAccount);
router.put("/accounting/accounts/:id", requirePermission("accounting", "update"), updateAccount);
router.delete("/accounting/accounts/:id", requirePermission("accounting", "delete"), removeAccount);
router.get("/accounting/vouchers", requirePermission("accounting", "read"), listJournals);
router.post("/accounting/vouchers", requirePermission("accounting", "create"), createJournalVoucher);
router.post("/accounting/vouchers/:id/reverse", requirePermission("accounting", "update"), reverseJournalVoucher);

router.get("/cash-bank/account-summaries", requirePermission("cashBank", "read"), getBankAccountSummaries);
router.get("/cash-bank/transactions", requirePermission("cashBank", "read"), listCashBankTransactions);
router.post("/cash-bank/transactions", requirePermission("cashBank", "create"), createCashBankTransfer);

router.get("/reports/wash", requirePermission("reports", "read"), async (req, res, next) => {
  try {
    const filter = { status: { $ne: "cancelled" } };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.from || req.query.to) {
      filter.entryDate = {};
      if (req.query.from) filter.entryDate.$gte = new Date(`${req.query.from}T00:00:00.000Z`);
      if (req.query.to) filter.entryDate.$lte = new Date(`${req.query.to}T23:59:59.999Z`);
    }
    if (req.query.customerId) filter.customerId = req.query.customerId;
    if (req.query.washTypeId) filter.washTypeId = req.query.washTypeId;
    const items = await WashEntry.find(filter).populate("customerId vehicleId washTypeId employeeIds").sort({ entryDate: -1 }).lean();
    res.setHeader("Content-Type", "application/json");
    res.json({ items, totals: { count: items.length, amount: items.reduce((sum, item) => sum + washEntryTotal(item), 0) } });
  } catch (error) { next(error); }
});

router.get("/reports/trial-balance", requirePermission("reports", "read"), getTrialBalance);
router.get("/reports/profit-loss", requirePermission("reports", "read"), getProfitAndLoss);
router.get("/reports/balance-sheet", requirePermission("reports", "read"), getBalanceSheet);
router.get("/reports/general-ledger", requirePermission("reports", "read"), getGeneralLedger);
router.get("/reports/day-book", requirePermission("reports", "read"), getDayBook);
router.get("/reports/cash-book", requirePermission("reports", "read"), getCashBook);
router.get("/reports/bank-book", requirePermission("reports", "read"), getBankBook);
router.get("/reports/salary", requirePermission("reports", "read"), getSalaryReport);
router.get("/reports/expenses", requirePermission("reports", "read"), getExpenseReport);
router.get("/reports/wash-type-wise", requirePermission("reports", "read"), getWashTypeWiseReport);
router.get("/reports/customer-wise", requirePermission("reports", "read"), getCustomerWiseReport);
router.get("/reports/cash-flow", requirePermission("reports", "read"), getCashFlowStatement);
router.get("/reports/voucher-register", requirePermission("reports", "read"), getVoucherRegister);
router.get("/reports/vehicle-history", requirePermission("reports", "read"), getVehicleHistoryReport);
router.get("/reports/employee-work", requirePermission("reports", "read"), getEmployeeWorkReport);
router.get("/reports/overdue", requirePermission("reports", "read"), getOverdueReport);
router.get("/reports/collections", requirePermission("reports", "read"), getCollectionReport);

router.post("/export", requirePermission("reports", "read"), exportReport);
router.get("/export-formats", listExportFormats);

export default router;
