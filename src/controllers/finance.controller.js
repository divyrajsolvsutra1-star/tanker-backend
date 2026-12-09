import mongoose from "mongoose";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { Customer } from "../models/customer.model.js";
import { Account, Journal } from "../models/accounting.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { SalaryTransaction } from "../models/salary.model.js";
import { Employee } from "../models/employee.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { ensureDefaultAccounts } from "../config/seed-defaults.js";
import { syncMissingBankOpeningJournals } from "./bank-account.controller.js";
import { nextSequentialCode } from "../utils/sequence.js";
import {
  calculateTrackedCreditUsage,
  calculateCustomerCreditPosition,
  getCustomerCreditUsed,
  getCustomerOutstanding,
  resolveCreditEntriesWithPayments,
} from "../utils/customer-outstanding.js";
import { hasPermission } from "../middleware/auth.js";
import {
  buildCustomerLedgerLines,
  findDuplicatePaymentAllocationId,
} from "../utils/customer-ledger.js";
import { washEntryTotal } from "../utils/wash-billing.js";

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

function parseDateBound(raw, endOfDay = false) {
  const value = String(raw || "").trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(isDateOnly ? `${value}${endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : value);
  if (Number.isNaN(date.getTime())) throw httpError(400, "Invalid date filter.");
  return date;
}

export function buildSalaryJournalLines({ type, amount, paymentMethod, unsettledAdvances = 0 }) {
  const cashOrBankCode = paymentMethod === "cash" ? "1001" : "1201";
  if (type === "advance") {
    return [
      { accountCode: "6101", debit: amount },
      { accountCode: cashOrBankCode, credit: amount },
    ];
  }
  const settled = Math.max(0, Number(unsettledAdvances) || 0);
  return [
    { accountCode: "5101", debit: amount + settled },
    { accountCode: cashOrBankCode, credit: amount },
    ...(settled > 0
      ? [{ accountCode: "6101", credit: settled, description: "Advance adjusted against salary" }]
      : []),
  ];
}

export function resolveSalaryEmployeeId(auth, requestedEmployeeId) {
  if (!auth?.employeeId) {
    return requestedEmployeeId ? String(requestedEmployeeId) : undefined;
  }
  const ownEmployeeId = String(auth.employeeId);
  if (requestedEmployeeId && String(requestedEmployeeId) !== ownEmployeeId) {
    throw httpError(403, "Employee accounts can access salary records only for themselves.");
  }
  return ownEmployeeId;
}

async function numberedVoucher(prefix, Model, field = "voucherNumber") {
  return nextSequentialCode(Model, field, `${prefix}-${new Date().getFullYear()}`, 6);
}

async function postJournal({ req, voucherType, lines, narration, referenceType, referenceId, date = new Date() }) {
  await ensureDefaultAccounts();
  const debit = lines.reduce((sum, line) => sum + Number(line.debit || 0), 0);
  const credit = lines.reduce((sum, line) => sum + Number(line.credit || 0), 0);
  if (Math.abs(debit - credit) > 0.001) throw httpError(400, "Journal voucher must balance.");
  const uniqueCodes = [...new Set(lines.map((line) => line.accountCode))];
  const [accounts, voucherNumber] = await Promise.all([
    Account.find({ code: { $in: uniqueCodes } }).select("code _id").lean(),
    numberedVoucher(voucherType === "receipt" ? "RCV" : voucherType === "payment" ? "PAY" : voucherType === "contra" ? "CON" : "JV", Journal),
  ]);
  const accountByCode = new Map(accounts.map((acc) => [acc.code, acc]));
  const populated = [];
  for (const line of lines) {
    const account = accountByCode.get(line.accountCode);
    if (!account) throw httpError(400, `Accounting account ${line.accountCode} is missing.`);
    populated.push({ accountId: account._id, debit: Number(line.debit || 0), credit: Number(line.credit || 0), description: line.description });
  }
  const journal = await Journal.create({
    voucherNumber,
    voucherType,
    date,
    lines: populated,
    narration,
    referenceType,
    referenceId,
    status: "posted",
    createdBy: req.auth?._id
  });
  return journal;
}

export async function createCustomerPayment(req, res, next) {
  try {
    await ensureDefaultAccounts();
    const body = req.body || {};
    if (!body.customerId || !Number(body.amount) || Number(body.amount) <= 0) throw httpError(400, "Customer and positive payment amount are required.");
    if (!["cash", "upi", "bank"].includes(body.paymentMethod)) throw httpError(400, "Valid payment method is required.");
    if (["bank", "upi"].includes(body.paymentMethod) && !body.bankAccountId) throw httpError(400, "Bank account is required.");
    const paymentDate = body.paymentDate ? new Date(body.paymentDate) : new Date();
    if (Number.isNaN(paymentDate.getTime())) throw httpError(400, "Payment date is invalid.");
    if (body.idempotencyKey) {
      const existing = await LedgerPayment.findOne({ idempotencyKey: body.idempotencyKey });
      if (existing?.status === "cancelled") throw httpError(409, "This payment was cancelled; submit it as a new payment.");
      if (existing) { return res.json({ item: existing }); }
    }
    const customer = await Customer.findById(body.customerId);
    if (!customer || customer.status === "inactive") throw httpError(404, "Active customer not found.");
    const allocations = body.allocations ?? [];
    if (!Array.isArray(allocations)) throw httpError(400, "Payment allocations must be a list.");
    if (findDuplicatePaymentAllocationId(allocations)) {
      throw httpError(400, "Allocate to each wash entry only once per payment.");
    }
    let allocated = 0;
    if (allocations.length > 0) {
      const allocationIds = allocations.map((a) => a.washEntryId);
      const [entries, priorAllocations] = await Promise.all([
        WashEntry.find({ _id: { $in: allocationIds }, customerId: customer._id }).lean(),
        LedgerPayment.aggregate([
          { $match: { customerId: customer._id, status: { $ne: "cancelled" }, "allocations.washEntryId": { $in: allocationIds } } },
          { $unwind: "$allocations" },
          { $match: { "allocations.washEntryId": { $in: allocationIds } } },
          { $group: { _id: "$allocations.washEntryId", total: { $sum: "$allocations.amount" } } },
        ]),
      ]);
      const entryById = new Map(entries.map((entry) => [String(entry._id), entry]));
      const allocatedByEntryId = new Map(priorAllocations.map((row) => [String(row._id), Number(row.total || 0)]));
      for (const allocation of allocations) {
        const entry = entryById.get(String(allocation.washEntryId));
        if (!entry || entry.status === "cancelled") throw httpError(400, "Allocation wash entry is invalid.");
        const amount = Number(allocation.amount || 0);
        if (amount <= 0) throw httpError(400, "Allocation amounts must be positive.");
        allocated += amount;
        const previouslyAllocated = allocatedByEntryId.get(String(entry._id)) || 0;
        if (amount > (washEntryTotal(entry) - previouslyAllocated)) throw httpError(400, "Allocation exceeds the outstanding wash amount.");
      }
    }
    if (allocated > Number(body.amount)) throw httpError(400, "Allocated amount cannot exceed payment amount.");
    const unallocatedAmount = Number(body.amount) - allocated;
    const receiptNumber = await numberedVoucher("RCT", LedgerPayment, "receiptNumber");
    const payment = await LedgerPayment.create({
      receiptNumber,
      customerId: customer._id,
      amount: Number(body.amount),
      paymentMethod: body.paymentMethod,
      bankAccountId: body.bankAccountId,
      allocations,
      unallocatedAmount,
      paymentDate,
      idempotencyKey: body.idempotencyKey,
      createdBy: req.auth?._id
    });
    const cashCode = body.paymentMethod === "cash" ? "1001" : "1201";
    await Promise.all([
      postJournal({ req, voucherType: "receipt", lines: [{ accountCode: cashCode, debit: Number(body.amount) }, { accountCode: "1101", credit: Number(body.amount) }], narration: `Customer payment ${payment.receiptNumber}`, referenceType: "LedgerPayment", referenceId: payment._id, date: paymentDate }),
      CashBankTransaction.create({ type: body.paymentMethod === "upi" ? "upi_in" : body.paymentMethod === "cash" ? "cash_in" : "bank_in", amount: Number(body.amount), transactionDate: payment.paymentDate, description: `Customer receipt ${payment.receiptNumber}`, toAccountId: body.bankAccountId, referenceType: "LedgerPayment", referenceId: payment._id, createdBy: req.auth?._id }),
      AuditLog.create({ userId: req.auth?._id, action: "create", entityType: "LedgerPayment", entityId: payment._id, changes: payment.toObject(), ipAddress: req.ip }),
    ]);
    res.status(201).json({ item: payment });
  } catch (error) { next(error); }
}

export async function listCustomerPayments(req, res, next) {
  try {
    const filter = {};
    if (req.query.customerId) filter.customerId = req.query.customerId;
    if (req.query.paymentMethod) filter.paymentMethod = req.query.paymentMethod;
    if (req.query.from || req.query.to) {
      filter.paymentDate = {};
      if (req.query.from) {
        const from = new Date(`${req.query.from}T00:00:00.000Z`);
        if (Number.isNaN(from.getTime())) throw httpError(400, "Payment start date is invalid.");
        filter.paymentDate.$gte = from;
      }
      if (req.query.to) {
        const to = new Date(`${req.query.to}T23:59:59.999Z`);
        if (Number.isNaN(to.getTime())) throw httpError(400, "Payment end date is invalid.");
        filter.paymentDate.$lte = to;
      }
    }
    const items = await LedgerPayment.find(filter).populate("customerId allocations.washEntryId").sort({ paymentDate: -1 }).lean();
    res.json({ items });
  } catch (error) { next(error); }
}

export async function cancelCustomerPayment(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw httpError(400, "Payment ID is invalid.");
    const payment = await LedgerPayment.findById(req.params.id);
    if (!payment) throw httpError(404, "Payment not found.");
    if (payment.status === "cancelled") throw httpError(409, "This payment has already been cancelled.");

    const [journal, transaction] = await Promise.all([
      Journal.findOne({ referenceType: "LedgerPayment", referenceId: payment._id, status: "posted" }),
      CashBankTransaction.findOne({ referenceType: "LedgerPayment", referenceId: payment._id, reversalOf: { $exists: false } }),
    ]);
    if (!journal || !transaction) {
      throw httpError(409, "This payment is missing its accounting or cash/bank record and cannot be safely cancelled.");
    }

    const reversalType = {
      cash_in: "cash_out",
      bank_in: "bank_out",
      upi_in: "upi_out",
    }[transaction.type];
    if (!reversalType) throw httpError(409, "This payment has an unsupported cash/bank transaction type.");

    let reversal = await Journal.findOne({ reversalOf: journal._id });
    if (!reversal) {
      reversal = await Journal.create({
        voucherNumber: await numberedVoucher("ADJ", Journal),
        voucherType: "adjustment",
        date: new Date(),
        lines: journal.lines.map((line) => ({
          accountId: line.accountId,
          debit: line.credit,
          credit: line.debit,
          description: `Reversal: ${line.description || ""}`.trim(),
        })),
        narration: `Cancellation of customer payment ${payment.receiptNumber}`,
        referenceType: "LedgerPayment",
        referenceId: payment._id,
        reversalOf: journal._id,
        status: "posted",
        createdBy: req.auth?._id,
      });
    }

    const existingCashReversal = await CashBankTransaction.findOne({ reversalOf: transaction._id });
    if (!existingCashReversal) {
      await CashBankTransaction.create({
        type: reversalType,
        amount: transaction.amount,
        transactionDate: new Date(),
        description: `Cancellation of customer receipt ${payment.receiptNumber}`,
        fromAccountId: transaction.toAccountId,
        referenceType: "LedgerPayment",
        referenceId: payment._id,
        reversalOf: transaction._id,
        createdBy: req.auth?._id,
      });
    }

    payment.status = "cancelled";
    await payment.save();
    await AuditLog.create({
      userId: req.auth?._id,
      action: "delete",
      entityType: "LedgerPayment",
      entityId: payment._id,
      changes: { receiptNumber: payment.receiptNumber, amount: payment.amount, reversalVoucher: reversal.voucherNumber },
      ipAddress: req.ip,
    });
    res.status(204).end();
  } catch (error) { next(error); }
}

/** Lightweight credit position for a customer, used live in the wash form. */
export async function getCustomerCreditStatus(req, res, next) {
  try {
    if (req.auth?.employeeId) {
      throw httpError(403, "Employee accounts cannot access customer credit details.");
    }
    const customer = await Customer.findById(req.params.customerId).lean();
    if (!customer) throw httpError(404, "Customer not found.");
    const now = new Date();
      const [outstanding, creditUsed, creditEntries, activePayments] = await Promise.all([
      getCustomerOutstanding(customer._id, customer.openingBalance),
      getCustomerCreditUsed(customer._id, customer.openingBalance),
      WashEntry.find({
        customerId: customer._id,
        paymentType: "credit",
        status: { $ne: "cancelled" },
        }).select("_id entryDate dueDate savedRate totalAmount status").lean(),
    LedgerPayment.find({ customerId: customer._id, status: { $ne: "cancelled" } })
      .select("amount allocations unallocatedAmount status")
      .lean(),
      ]);
  const resolvedByEntry = resolveCreditEntriesWithPayments({
    openingBalance: customer.openingBalance,
    entries: creditEntries,
    payments: activePayments,
  });
  let overdueCount = 0;
  let overdueAmount = 0;
      for (const entry of creditEntries) {
        if (!entry.dueDate || new Date(entry.dueDate) >= now) continue;
        const dueRem = resolvedByEntry.get(String(entry._id))?.outstanding ?? washEntryTotal(entry);
        if (dueRem > 0.001) {
          overdueCount += 1;
          overdueAmount += dueRem;
        }
      }
      const creditAllowed = customer.paymentTerms !== "immediate";
      const limit = creditAllowed ? (Number(customer.creditLimit) || 0) : 0;
      const effectiveCreditDays = !creditAllowed
        ? 0
        : Number(customer.creditPeriod) > 0
          ? Number(customer.creditPeriod)
          : customer.paymentTerms === "15_days"
            ? 15
            : customer.paymentTerms === "30_days"
              ? 30
              : 0;
      const position = calculateCustomerCreditPosition(limit, creditUsed);
      res.json({
        customerId: customer._id,
        creditAllowed,
        creditLimit: limit,
        creditPeriod: customer.creditPeriod || 0,
        effectiveCreditDays,
        paymentTerms: customer.paymentTerms,
        outstanding,
        creditUsed: position.used,
        remaining: position.remaining,
        overdueCount,
        overdueAmount,
      });
    } catch (error) { next(error); }
  }

  export async function getCustomerLedger(req, res, next) {
    try {
      const customer = await Customer.findById(req.params.customerId).lean();
      if (!customer) throw httpError(404, "Customer not found.");
      const [creditEntries, immediateEntries, payments] = await Promise.all([
        WashEntry.find({ customerId: customer._id, paymentType: "credit", status: { $ne: "cancelled" } })
          .populate("vehicleId", "vehicleNumber")
          .populate("washTypeId", "name")
          .sort({ entryDate: 1 })
          .lean(),
        WashEntry.find({ customerId: customer._id, paymentType: "immediate", status: { $ne: "cancelled" } })
          .populate("vehicleId", "vehicleNumber")
          .populate("washTypeId", "name")
          .sort({ entryDate: 1 })
          .lean(),
        LedgerPayment.find({ customerId: customer._id })
          .populate("bankAccountId", "bankName accountName")
          .sort({ paymentDate: 1 })
          .lean()
      ]);
      const resolvedEntries = resolveCreditEntriesWithPayments({
        openingBalance: customer.openingBalance,
        entries: creditEntries,
        payments,
      });
      const today = new Date();
      const todayDay = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
      const pendingEntries = creditEntries.map((entry) => {
        const statusInfo = resolvedEntries.get(String(entry._id));
        const totalAmount = statusInfo?.totalAmount ?? washEntryTotal(entry);
        const rawSaved = Number(entry.savedRate);
        const rawGst = Number(entry.gstAmount);
        const washAmount = Number.isFinite(rawSaved) && rawSaved >= 0
          ? rawSaved
          : Math.max(0, totalAmount - (Number.isFinite(rawGst) && rawGst > 0 ? rawGst : 0));
        const gstAmount = Number.isFinite(rawGst) && rawGst > 0
          ? rawGst
          : (entry.billingMode === "gst" || totalAmount > washAmount ? Math.max(0, totalAmount - washAmount) : 0);
        const allocatedAmount = statusInfo?.allocatedAmount ?? 0;
        const outstanding = statusInfo?.outstanding ?? Math.max(0, totalAmount - allocatedAmount);
        const dueDate = entry.dueDate ? new Date(entry.dueDate) : null;
        const dueDay = dueDate && Number.isFinite(dueDate.getTime())
          ? Date.UTC(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate())
          : null;
        const entryDate = new Date(entry.entryDate);
        const entryDay = Number.isFinite(entryDate.getTime())
          ? Date.UTC(entryDate.getFullYear(), entryDate.getMonth(), entryDate.getDate())
          : todayDay;
        const overdue = Boolean(dueDay !== null && outstanding > 0 && dueDay < todayDay);
        const daysOverdue = overdue ? Math.floor((todayDay - dueDay) / 86400000) : 0;
        const ageDays = Math.max(0, Math.floor((todayDay - entryDay) / 86400000));
        return {
          ...entry,
          washAmount,
          gstAmount,
          gstRate: Number(entry.gstRate) || 0,
          cgstAmount: Number(entry.cgstAmount) || 0,
          sgstAmount: Number(entry.sgstAmount) || 0,
          igstAmount: Number(entry.igstAmount) || 0,
          billingMode: entry.billingMode === "gst" || gstAmount > 0 ? "gst" : "non_gst",
          totalAmount,
          allocatedAmount,
          outstanding,
          ageDays,
          daysOverdue,
          vehicleNumber: entry.vehicleId?.vehicleNumber || "",
          washTypeName: entry.washTypeId?.name || "",
          overdue,
        };
      });

      const { lines, balance } = buildCustomerLedgerLines({
        openingBalance: customer.openingBalance,
        openingDate: customer.createdAt,
        creditEntries,
        immediateEntries,
        payments,
      });
      const pending = pendingEntries.filter((e) => e.outstanding > 0);
      const creditUsed = calculateTrackedCreditUsage(creditEntries, payments, customer.openingBalance);
      const creditLimit = customer.paymentTerms === "immediate" ? 0 : (Number(customer.creditLimit) || 0);
      res.json({
        customer,
        lines,
        pendingEntries: pending,
        overdueEntries: pending.filter((e) => e.overdue),
        advance: Math.max(0, -balance),
        outstanding: balance,
        creditLimit,
        creditUsed,
        creditRemaining: creditLimit > 0 ? Math.max(0, creditLimit - creditUsed) : null,
        creditPeriod: customer.creditPeriod,
        creditLimitApproaching: creditLimit > 0 && creditUsed >= creditLimit * 0.8,
      });
    } catch (error) { next(error); }
  }

  export async function getSalaryRegister(req, res, next) {
    try {
      const month = req.query.month || new Date().toISOString().slice(0, 7);
      const employeeId = resolveSalaryEmployeeId(req.auth);
      const employeeFilter = { status: "active", ...(employeeId ? { _id: employeeId } : {}) };
      const transactionFilter = { month, ...(employeeId ? { employeeId } : {}) };
      const [employees, transactions] = await Promise.all([Employee.find(employeeFilter).lean(), SalaryTransaction.find(transactionFilter).lean()]);
      const rows = employees.map((employee) => {
        const tx = transactions.filter((t) => String(t.employeeId) === String(employee._id));
        const advances = tx.filter((t) => t.type === "advance").reduce((sum, t) => sum + t.amount, 0);
        const paid = tx.filter((t) => t.type === "salary").reduce((sum, t) => sum + t.amount, 0);
        return { employee, monthlySalary: employee.monthlySalary, advances, paid, remaining: Math.max(0, employee.monthlySalary - advances - paid) };
      });
      res.json({ month, rows });
    } catch (error) { next(error); }
  }

  export async function listSalaryTransactions(req, res, next) {
    try {
      const filter = {};
      const employeeId = resolveSalaryEmployeeId(req.auth, req.query.employeeId);
      if (employeeId) filter.employeeId = employeeId;
      if (req.query.month) filter.month = req.query.month;
      if (req.query.type) filter.type = req.query.type;
      if (req.query.paymentMethod) filter.paymentMethod = req.query.paymentMethod;
      if (req.query.from || req.query.to) { filter.paymentDate = {}; if (req.query.from) filter.paymentDate.$gte = new Date(req.query.from); if (req.query.to) filter.paymentDate.$lte = new Date(req.query.to); }
      if (req.query.from || req.query.to) { filter.paymentDate = {}; if (req.query.from) filter.paymentDate.$gte = parseDateBound(req.query.from, false); if (req.query.to) filter.paymentDate.$lte = parseDateBound(req.query.to, true); }
      const items = await SalaryTransaction.find(filter)
        .populate("employeeId", "name mobileNumber monthlySalary")
        .populate("bankAccountId", "bankName accountName")
        .populate("createdBy", "displayName")
        .sort({ paymentDate: -1 })
        .lean();
      res.json({
        items,
        totals: {
          advances: items.filter((t) => t.type === "advance").reduce((sum, t) => sum + t.amount, 0),
          paid: items.filter((t) => t.type === "salary").reduce((sum, t) => sum + t.amount, 0),
          cash: items.filter((t) => t.paymentMethod === "cash").reduce((sum, t) => sum + t.amount, 0),
          bank: items.filter((t) => t.paymentMethod === "bank").reduce((sum, t) => sum + t.amount, 0),
          upi: items.filter((t) => t.paymentMethod === "upi").reduce((sum, t) => sum + t.amount, 0),
        },
      });
    } catch (error) { next(error); }
  }

  export async function getEmployeeSalaryLedger(req, res, next) {
    try {
      const employeeId = resolveSalaryEmployeeId(req.auth, req.params.employeeId);
      const employee = await Employee.findById(employeeId).lean();
      if (!employee) throw httpError(404, "Employee not found.");
      const filter = { employeeId: employee._id };
      if (req.query.month) filter.month = req.query.month;
      const transactions = await SalaryTransaction.find(filter)
        .populate("bankAccountId", "bankName accountName")
        .populate("createdBy", "displayName")
        .sort({ paymentDate: 1 })
        .lean();

      const byMonth = new Map();
      for (const tx of transactions) {
        const bucket = byMonth.get(tx.month) || { month: tx.month, advances: 0, paid: 0, transactions: [] };
        if (tx.type === "advance") bucket.advances += tx.amount; else bucket.paid += tx.amount;
        bucket.transactions.push(tx);
        byMonth.set(tx.month, bucket);
      }
      const months = [...byMonth.values()]
        .map((bucket) => ({ ...bucket, monthlySalary: employee.monthlySalary, remaining: Math.max(0, employee.monthlySalary - bucket.advances - bucket.paid) }))
        .sort((a, b) => b.month.localeCompare(a.month));

      res.json({
        employee,
        months,
        transactions,
        totals: {
          advances: transactions.filter((t) => t.type === "advance").reduce((sum, t) => sum + t.amount, 0),
          paid: transactions.filter((t) => t.type === "salary").reduce((sum, t) => sum + t.amount, 0),
        },
      });
    } catch (error) { next(error); }
  }

  export async function createSalaryTransaction(req, res, next) {
    try {
      await ensureDefaultAccounts();
      const body = req.body || {};
      const amount = Number(body.amount);
      if (!body.employeeId || !body.month || !Number.isFinite(amount) || amount <= 0 || !["advance", "salary"].includes(body.type) || !["cash", "upi", "bank"].includes(body.paymentMethod)) throw httpError(400, "Valid employee, month, type, positive amount and payment method are required.");
      if (body.paymentMethod !== "cash" && !body.bankAccountId) throw httpError(400, "Bank account is required for bank or UPI payments.");
      if (body.paymentMethod !== "cash" && !(await hasPermission(req.auth, "cashBank", "create"))) throw httpError(403, "Cash & Bank create permission is required for bank or UPI salary payments.");
      const paymentDate = body.paymentDate ? new Date(body.paymentDate) : new Date();
      if (Number.isNaN(paymentDate.getTime())) throw httpError(400, "Salary payment date is invalid.");
      const employeeId = resolveSalaryEmployeeId(req.auth, body.employeeId);
      const employee = await Employee.findById(employeeId);
      if (!employee) throw httpError(404, "Employee not found.");
      let unsettledAdvances = 0;
      if (body.type === "salary") {
        const allTx = await SalaryTransaction.find({ employeeId: employee._id, month: body.month }).lean();
        const advances = allTx.filter((t) => t.type === "advance").reduce((sum, t) => sum + t.amount, 0);
        const paid = allTx.filter((t) => t.type === "salary").reduce((sum, t) => sum + t.amount, 0);
        const alreadySettled = allTx.filter((t) => t.type === "salary").reduce((sum, t) => sum + (t.settledAdvanceAmount || 0), 0);
        const remaining = Math.max(0, employee.monthlySalary - advances - paid);
        if (amount > remaining) throw httpError(400, `Salary payment exceeds remaining balance (₹${remaining}) after advances.`);
        unsettledAdvances = Math.max(0, advances - alreadySettled);
      }
      const item = await SalaryTransaction.create({
        ...body,
        amount,
        paymentDate,
        settledAdvanceAmount: unsettledAdvances,
        employeeId: employee._id,
        createdBy: req.auth?._id,
      });
      const journalLines = buildSalaryJournalLines({
        type: body.type,
        amount,
        paymentMethod: body.paymentMethod,
        unsettledAdvances,
      });
      await Promise.all([
        postJournal({ req, voucherType: "payment", lines: journalLines, narration: `${body.type === "advance" ? "Salary advance" : "Salary payment"} for ${employee.name}`, referenceType: "SalaryTransaction", referenceId: item._id, date: paymentDate }),
        CashBankTransaction.create({ type: body.paymentMethod === "cash" ? "cash_out" : body.paymentMethod === "upi" ? "upi_out" : "bank_out", amount, transactionDate: paymentDate, description: `${body.type} - ${employee.name}`, fromAccountId: body.paymentMethod === "cash" ? undefined : body.bankAccountId, referenceType: "SalaryTransaction", referenceId: item._id, createdBy: req.auth?._id }),
      ]);
      res.status(201).json({ item });
    } catch (error) { next(error); }
  }

  export async function listAccounting(req, res, next) {
    try {
      await ensureDefaultAccounts();
      await syncMissingBankOpeningJournals();
      const [accounts, journals] = await Promise.all([Account.find().sort({ code: 1 }).lean(), Journal.find().populate("lines.accountId", "code name").sort({ date: -1 }).lean()]);
      res.json({ accounts, journals });
    } catch (error) { next(error); }
  }

  export async function listCashBankTransactions(req, res, next) {
    try {
      const filter = {};
      if (req.query.type) filter.type = req.query.type;
      if (req.query.accountId) filter.$or = [{ fromAccountId: req.query.accountId }, { toAccountId: req.query.accountId }];
      if (req.query.from || req.query.to) { filter.transactionDate = {}; if (req.query.from) filter.transactionDate.$gte = new Date(req.query.from); if (req.query.to) filter.transactionDate.$lte = new Date(req.query.to); }
      if (req.query.from || req.query.to) { filter.transactionDate = {}; if (req.query.from) filter.transactionDate.$gte = parseDateBound(req.query.from, false); if (req.query.to) filter.transactionDate.$lte = parseDateBound(req.query.to, true); }
      const items = await CashBankTransaction.find(filter).populate("fromAccountId toAccountId").sort({ transactionDate: -1 }).lean();
      res.json({ items });
    } catch (error) { next(error); }
  }

  /**
   * Human labels for where money came from or went to, derived from the
   * reference that created the cash/bank transaction.
   */
  const MOVEMENT_SOURCE_LABELS = {
    WashEntry: "Wash collections",
    LedgerPayment: "Customer payments",
    SalaryTransaction: "Salary & advances",
    Expense: "Expenses",
    CashBankTransaction: "Transfers",
  };

  function movementLabel(tx) {
    if (!tx.referenceType) return "Transfers";
    return MOVEMENT_SOURCE_LABELS[tx.referenceType] ?? tx.referenceType;
  }

  /**
   * Per bank account: opening balance, every rupee in and out grouped by what
   * caused it, and the resulting closing balance.
   */
  export async function getBankAccountSummaries(req, res, next) {
    try {
      await syncMissingBankOpeningJournals();
      const accounts = await BankAccount.find().sort({ bankName: 1, accountName: 1 }).lean();
      const accountIds = accounts.map((a) => a._id);
      const transactions = await CashBankTransaction.find({
        $or: [{ toAccountId: { $in: accountIds } }, { fromAccountId: { $in: accountIds } }],
      })
        .sort({ transactionDate: -1 })
        .lean();

      const items = accounts.map((account) => {
        const id = String(account._id);
        const inflows = new Map();
        const outflows = new Map();
        let totalIn = 0;
        let totalOut = 0;
        const recent = [];

        for (const tx of transactions) {
          const isIn = String(tx.toAccountId ?? "") === id;
          const isOut = String(tx.fromAccountId ?? "") === id;
          if (!isIn && !isOut) continue;

          const label = movementLabel(tx);
          const bucket = isIn ? inflows : outflows;
          bucket.set(label, (bucket.get(label) ?? 0) + tx.amount);
          if (isIn) totalIn += tx.amount;
          else totalOut += tx.amount;

          if (recent.length < 10) {
            recent.push({
              date: tx.transactionDate,
              description: tx.description,
              source: label,
              direction: isIn ? "in" : "out",
              amount: tx.amount,
            });
          }
        }

        const toSorted = (map) =>
          [...map.entries()].map(([source, amount]) => ({ source, amount })).sort((a, b) => b.amount - a.amount);

        return {
          ...account,
          totalIn,
          totalOut,
          closingBalance: Number(account.openingBalance || 0) + totalIn - totalOut,
          inflows: toSorted(inflows),
          outflows: toSorted(outflows),
          recent,
        };
      });

      res.json({
        items,
        totals: {
          openingBalance: items.reduce((sum, a) => sum + Number(a.openingBalance || 0), 0),
          totalIn: items.reduce((sum, a) => sum + a.totalIn, 0),
          totalOut: items.reduce((sum, a) => sum + a.totalOut, 0),
          closingBalance: items.reduce((sum, a) => sum + a.closingBalance, 0),
        },
      });
    } catch (error) { next(error); }
  }

  const TRANSFER_TYPES = ["cash_to_bank", "bank_to_cash", "bank_to_bank"];

  export async function createCashBankTransfer(req, res, next) {
    try {
      await ensureDefaultAccounts();
      const body = req.body || {};
      const amount = Number(body.amount);
      if (!TRANSFER_TYPES.includes(body.type)) throw httpError(400, "Valid transfer type is required (cash_to_bank, bank_to_cash or bank_to_bank).");
      if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, "A positive transfer amount is required.");
      if (body.type === "cash_to_bank" && !body.toAccountId) throw httpError(400, "Destination bank account is required.");
      if (body.type === "bank_to_cash" && !body.fromAccountId) throw httpError(400, "Source bank account is required.");
      if (body.type === "bank_to_bank") {
        if (!body.fromAccountId || !body.toAccountId) throw httpError(400, "Both source and destination bank accounts are required.");
        if (String(body.fromAccountId) === String(body.toAccountId)) throw httpError(400, "Source and destination bank accounts must be different.");
      }

      const transactionDate = body.transactionDate ? new Date(body.transactionDate) : new Date();
      if (Number.isNaN(transactionDate.getTime())) throw httpError(400, "Transfer date is invalid.");
      const description = body.description || `${body.type.replace(/_/g, " ")} transfer`;

      const item = await CashBankTransaction.create({
        type: body.type,
        amount,
        transactionDate,
        description,
        fromAccountId: body.type === "cash_to_bank" ? undefined : body.fromAccountId,
        toAccountId: body.type === "bank_to_cash" ? undefined : body.toAccountId,
        createdBy: req.auth?._id,
      });

      if (body.type !== "bank_to_bank") {
        const destCode = body.type === "cash_to_bank" ? "1201" : "1001";
        const sourceCode = body.type === "cash_to_bank" ? "1001" : "1201";
        await postJournal({ req, voucherType: "contra", lines: [{ accountCode: destCode, debit: amount }, { accountCode: sourceCode, credit: amount }], narration: description, referenceType: "CashBankTransaction", referenceId: item._id, date: transactionDate });
      }

      await AuditLog.create({ userId: req.auth?._id, action: "create", entityType: "CashBankTransaction", entityId: item._id, changes: item.toObject(), ipAddress: req.ip });
      res.status(201).json({ item });
    } catch (error) { next(error); }
  }
