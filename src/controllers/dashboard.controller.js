import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { Expense } from "../models/expense.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { WashType } from "../models/wash-type.model.js";
import { Account, Journal } from "../models/accounting.model.js";
import { washEntryTotal } from "../utils/wash-billing.js";
import { calculateTrackedCreditUsage, resolveCreditEntriesWithPayments } from "../utils/customer-outstanding.js";
import { syncMissingBankOpeningJournals } from "./bank-account.controller.js";

const DASHBOARD_PERIODS = ["today", "last30", "month", "year", "all", "custom"];

const pad2 = (n) => String(n).padStart(2, "0");

/** Daily trend buckets spanning a custom from/to range (capped at 120 days). */
function getCustomDailyBuckets(start, end) {
  const buckets = [];
  const cursor = new Date(start);
  cursor.setHours(0, 0, 0, 0);
  const last = new Date(end);
  last.setHours(0, 0, 0, 0);
  while (cursor <= last && buckets.length < 120) {
    buckets.push({
      key: `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}-${pad2(cursor.getDate())}`,
      label: cursor.toLocaleString("en-IN", { day: "2-digit", month: "short" }),
    });
    cursor.setDate(cursor.getDate() + 1);
  }
  return buckets;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function getPeriodWindow(period, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);

  if (period === "month") start.setDate(1);
  if (period === "last30") {
    start.setDate(start.getDate() - 29);
  } else if (period === "year") {
    start.setMonth(0, 1);
  }

  return { start: period === "all" ? null : start, end: now };
}

function getTrendBuckets(period, now) {
  if (period === "today") {
    return Array.from({ length: 24 }, (_, hour) => ({
      key: String(hour).padStart(2, "0"),
      label: `${String(hour).padStart(2, "0")}:00`,
    }));
  }

  if (period === "month") {
    const daysInMonth = now.getDate();
    return Array.from({ length: daysInMonth }, (_, index) => {
      const day = index + 1;
      return {
        key: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
        label: String(day),
      };
    });
  }

  if (period === "last30") {
    const start = getPeriodWindow(period, now).start;
    return Array.from({ length: 30 }, (_, index) => {
      const date = new Date(start);
      date.setDate(start.getDate() + index);
      return {
        key: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
        label: date.toLocaleString("en-IN", { day: "2-digit", month: "short" }),
      };
    });
  }

  const firstMonth = period === "year" ? 0 : now.getMonth() - 11;
  const monthCount = period === "year" ? now.getMonth() + 1 : 12;
  return Array.from({ length: monthCount }, (_, index) => {
    const date = new Date(now.getFullYear(), firstMonth + index, 1);
    return {
      key: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
      label: `${date.toLocaleString("en-IN", { month: "short" })}${period === "all" ? ` '${String(date.getFullYear()).slice(-2)}` : ""}`,
    };
  });
}

function getTrendMatch(period, start, end, now) {
  const trendStart = period === "all"
    ? new Date(now.getFullYear(), now.getMonth() - 11, 1)
    : start;
  return { $gte: trendStart, $lte: end };
}

function moneyTrendPipeline(field, dateFilter, format, timezone, extraMatch = {}, amountField = "amount") {
  const amountExpression = typeof amountField === "string" ? `$${amountField}` : amountField;
  return [
    { $match: { ...extraMatch, [field]: dateFilter } },
    {
      $group: {
        _id: { $dateToString: { format, date: `$${field}`, timezone } },
        total: { $sum: amountExpression },
      },
    },
  ];
}

export function countCurrentWashStatuses(entries) {
  const counts = {};
  for (const entry of entries) {
    if (entry.status) counts[entry.status] = (counts[entry.status] || 0) + 1;
  }
  return counts;
}

export async function getDashboard(req, res, next) {
  try {
    const period = typeof req.query.period === "string" ? req.query.period : "today";
    if (!DASHBOARD_PERIODS.includes(period)) {
      throw httpError(400, "Dashboard period must be today, last30, month, year, all or custom.");
    }

    const now = new Date();

    // A custom date-to-date range overrides the preset window.
    let start;
    let end;
    if (period === "custom") {
      const fromStr = typeof req.query.from === "string" ? req.query.from : "";
      const toStr = typeof req.query.to === "string" ? req.query.to : "";
      start = new Date(`${fromStr}T00:00:00`);
      end = new Date(`${toStr}T23:59:59.999`);
      if (!fromStr || !toStr || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
        throw httpError(400, "A custom range needs valid from and to dates (from on or before to).");
      }
    } else {
      ({ start, end } = getPeriodWindow(period, now));
    }

    const periodDateFilter = start ? { $gte: start, $lte: end } : { $lte: end };
    const trendDateFilter = period === "custom" ? { $gte: start, $lte: end } : getTrendMatch(period, start, end, now);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const trendFormat = period === "today"
      ? "%H"
      : period === "year" || period === "all"
        ? "%Y-%m"
        : "%Y-%m-%d";
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    await syncMissingBankOpeningJournals();
    const [
      todayEntries, todayVehicles, allCustomers, expenses, periodExpenses, expenseByCategory, payments, immediatePayments,
      allBankAccounts, washTypes, washEntries, collectionTrend, immediateCollectionTrend,
      expenseTrend, monthCollections, monthImmediateCollections, topWasherRows, unassignedWashes
    ] = await Promise.all([
      WashEntry.countDocuments({ entryDate: periodDateFilter }),
      WashEntry.distinct("vehicleId", { entryDate: periodDateFilter }),
      Customer.find().lean(),
      Expense.aggregate([{ $match: { status: "active", expenseDate: { $gte: monthStart, $lte: now } } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      Expense.aggregate([{ $match: { status: "active", expenseDate: periodDateFilter } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      Expense.aggregate([
        { $match: { status: "active", expenseDate: periodDateFilter } },
        { $group: { _id: "$category", total: { $sum: "$amount" } } },
        { $sort: { total: -1 } },
      ]),
      LedgerPayment.aggregate([{ $match: { status: { $ne: "cancelled" }, paymentDate: periodDateFilter } }, { $group: { _id: "$paymentMethod", total: { $sum: "$amount" } } }]),
      WashEntry.aggregate([
        { $match: { entryDate: periodDateFilter, paymentType: "immediate", status: { $ne: "cancelled" } } },
        { $group: { _id: "$paymentMethod", total: { $sum: { $ifNull: ["$totalAmount", "$savedRate"] } } } },
      ]),
      BankAccount.find().lean(),
      WashType.find({ active: true }).lean(),
      WashEntry.find({ entryDate: periodDateFilter }).populate("washTypeId").lean(),
      LedgerPayment.aggregate(moneyTrendPipeline("paymentDate", trendDateFilter, trendFormat, timezone, { status: { $ne: "cancelled" } })),
      WashEntry.aggregate(moneyTrendPipeline("entryDate", trendDateFilter, trendFormat, timezone, {
        paymentType: "immediate",
        status: { $ne: "cancelled" },
      }, { $ifNull: ["$totalAmount", "$savedRate"] })),
      Expense.aggregate(moneyTrendPipeline("expenseDate", trendDateFilter, trendFormat, timezone, { status: "active" })),
      // This calendar month's collections, always shown regardless of the
      // selected dashboard period.
      LedgerPayment.aggregate([{ $match: { status: { $ne: "cancelled" }, paymentDate: { $gte: monthStart, $lte: now } } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      WashEntry.aggregate([
        {
          $match: {
            entryDate: { $gte: monthStart, $lte: now },
            paymentType: "immediate",
            status: { $ne: "cancelled" },
          },
        },
        { $group: { _id: null, total: { $sum: { $ifNull: ["$totalAmount", "$savedRate"] } } } },
      ]),
      // Washer leaderboard. A wash can be handled by a team, so every assigned
      // employee is credited with the full wash; counts can exceed the entry
      // total when crews work together.
      WashEntry.aggregate([
        { $match: { entryDate: periodDateFilter, status: { $ne: "cancelled" }, employeeIds: { $ne: [] } } },
        { $unwind: "$employeeIds" },
        { $group: { _id: "$employeeIds", washes: { $sum: 1 }, revenue: { $sum: "$savedRate" } } },
        { $sort: { washes: -1, revenue: -1 } },
        { $lookup: { from: "employees", localField: "_id", foreignField: "_id", as: "employee" } },
        { $unwind: { path: "$employee", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            employeeId: "$_id",
            name: { $ifNull: ["$employee.name", "Removed employee"] },
            // Flags a washer who still appears in history but is no longer on strength.
            status: { $ifNull: ["$employee.status", "inactive"] },
            washes: 1,
            revenue: 1,
          },
        },
      ]),
      WashEntry.countDocuments({
        entryDate: periodDateFilter,
        status: { $ne: "cancelled" },
        $or: [{ employeeIds: { $size: 0 } }, { employeeIds: { $exists: false } }],
      }),
    ]);
    const statuses = countCurrentWashStatuses(washEntries);
    const periodCreditEntries = washEntries.filter(
      (entry) => entry.paymentType === "credit" && entry.status !== "cancelled",
    );
    const periodCreditAmount = periodCreditEntries.reduce(
      (sum, entry) => sum + washEntryTotal(entry),
      0,
    );
    const periodCreditCount = periodCreditEntries.length;
    const periodCreditVehicles = new Set(
      periodCreditEntries
        .map((entry) => String(entry.vehicleId || ""))
        .filter(Boolean),
    ).size;
    const customers = allCustomers.filter((customer) => customer.status === "active");
    const openingOutstanding = allCustomers.reduce((sum, c) => sum + Number(c.openingBalance || 0), 0);
    const allCustomerIds = allCustomers.map((customer) => customer._id);
    const [washAmount, customerPayments, customerAdjustments] = await Promise.all([
      WashEntry.aggregate([
        {
          $match: {
            customerId: { $in: allCustomerIds },
            paymentType: "credit",
            status: { $ne: "cancelled" },
            entryDate: { $lte: end },
          }
        },
        { $group: { _id: null, total: { $sum: { $ifNull: ["$totalAmount", "$savedRate"] } } } }
      ]),
      LedgerPayment.aggregate([
        {
          $match: {
            status: { $ne: "cancelled" },
            customerId: { $in: allCustomerIds },
            paymentDate: { $lte: end },
          }
        },
        { $group: { _id: null, total: { $sum: "$amount" } } }
    ]),
      AdjustmentPayment.aggregate([
        {
          $match: {
            category: "customer",
            status: { $ne: "cancelled" },
            customerId: { $in: allCustomerIds },
            adjustmentDate: { $lte: end },
          }
        },
        {
          $group: {
            _id: null,
            netDebit: {
              $sum: {
                $cond: [
                  { $eq: ["$direction", "debit"] },
                  "$amount",
                  { $multiply: ["$amount", -1] },
                ],
              },
            },
          },
        },
      ]),
    ]);
    const totalCustomerOutstanding = openingOutstanding
      + (washAmount[0]?.total || 0)
      + (customerAdjustments[0]?.netDebit || 0)
      - (customerPayments[0]?.total || 0);
    const todayCollections = [...payments, ...immediatePayments].reduce((sum, row) => sum + row.total, 0);
    const collectionByMethod = {};
    for (const row of [...payments, ...immediatePayments]) {
      collectionByMethod[row._id] = (collectionByMethod[row._id] || 0) + row.total;
    }
    const washSummary = Object.fromEntries(washTypes.map((type) => [
      type.name,
      washEntries.filter((entry) => String(entry.washTypeId?._id) === String(type._id)).length
    ]));
    const bankBalancesRaw = await Promise.all(allBankAccounts.map(async (account) => {
      const tx = await CashBankTransaction.aggregate([
        { $match: { transactionDate: { $lte: now }, $or: [{ toAccountId: account._id }, { fromAccountId: account._id }] } },
        {
          $group: {
            _id: null,
            in: { $sum: { $cond: [{ $eq: ["$toAccountId", account._id] }, "$amount", 0] } },
            out: { $sum: { $cond: [{ $eq: ["$fromAccountId", account._id] }, "$amount", 0] } }
          }
        }
      ]);
      const row = tx[0];
      return {
        id: account._id,
        name: account.accountName,
        bankName: account.bankName,
        active: account.active !== false,
        balance: Number(account.openingBalance || 0) + (row?.in || 0) - (row?.out || 0),
      };
    }));
    const bankBalances = bankBalancesRaw
      .filter((b) => b.active || Math.abs(b.balance) > 0.001)
      .map(({ active, ...rest }) => rest);
    const cashAccount = await Account.findOne({ code: "1001" }).lean();
    const [cashTx, manualCashAgg] = await Promise.all([
      CashBankTransaction.aggregate([
        { $match: { transactionDate: { $lte: now } } },
        {
          $group: {
            _id: null,
            receipts: { $sum: { $cond: [{ $eq: ["$type", "cash_in"] }, "$amount", 0] } },
            bankToCash: { $sum: { $cond: [{ $eq: ["$type", "bank_to_cash"] }, "$amount", 0] } },
            cashOutflows: { $sum: { $cond: [{ $eq: ["$type", "cash_out"] }, "$amount", 0] } },
            cashToBank: { $sum: { $cond: [{ $eq: ["$type", "cash_to_bank"] }, "$amount", 0] } },
          },
        },
      ]),
      cashAccount
        ? Journal.aggregate([
          { $match: { status: "posted", referenceType: { $in: ["Manual", "AdjustmentJournal"] }, date: { $lte: now }, "lines.accountId": cashAccount._id } },
          { $unwind: "$lines" },
          { $match: { "lines.accountId": cashAccount._id } },
          { $group: { _id: null, net: { $sum: { $subtract: [{ $ifNull: ["$lines.debit", 0] }, { $ifNull: ["$lines.credit", 0] }] } } } },
        ])
        : Promise.resolve([]),
    ]);
    // Cash in hand includes the opening balance on the Cash ledger account
    // (1001) plus any manual cash journals, matching the Cash Book report.
    const cashOpening = Number(cashAccount?.openingBalance || 0);
    const manualCashAdjustments = Number(manualCashAgg[0]?.net || 0);
    const cashBalanceBreakdown = {
      openingBalance: cashOpening,
      receipts: cashTx[0]?.receipts || 0,
      bankToCash: cashTx[0]?.bankToCash || 0,
      cashOutflows: cashTx[0]?.cashOutflows || 0,
      cashToBank: cashTx[0]?.cashToBank || 0,
      manualAdjustments: manualCashAdjustments,
    };
    const cashBalance = cashBalanceBreakdown.openingBalance
      + cashBalanceBreakdown.receipts
      + cashBalanceBreakdown.bankToCash
      + cashBalanceBreakdown.manualAdjustments
      - cashBalanceBreakdown.cashOutflows
      - cashBalanceBreakdown.cashToBank;
    const collectionTrendByKey = {};
    for (const row of [...collectionTrend, ...immediateCollectionTrend]) {
      collectionTrendByKey[row._id] = (collectionTrendByKey[row._id] || 0) + row.total;
    }
    const expenseTrendByKey = Object.fromEntries(expenseTrend.map((row) => [row._id, row.total]));
    const trendBuckets = period === "custom" ? getCustomDailyBuckets(start, end) : getTrendBuckets(period, now);
    const trend = trendBuckets.map(({ key, label }) => ({
      label,
      collections: collectionTrendByKey[key] || 0,
      expenses: expenseTrendByKey[key] || 0,
    }));

    const creditCustomers = customers.filter((c) => Number(c.creditLimit) > 0 && c.paymentTerms !== "immediate");
    const creditCustIds = creditCustomers.map((c) => c._id);
    const [creditCustomerEntries, creditCustomerPayments, creditCustomerAdjustments, overdueEntries] = await Promise.all([
      creditCustIds.length
        ? WashEntry.find({
          customerId: { $in: creditCustIds },
          paymentType: "credit",
          status: { $ne: "cancelled" },
        }).select("customerId _id savedRate totalAmount status creditSnapshot.usageTracked").lean()
        : Promise.resolve([]),
      creditCustIds.length
        ? LedgerPayment.find({
          customerId: { $in: creditCustIds },
          status: { $ne: "cancelled" },
        }).select("customerId amount allocations unallocatedAmount status").lean()
        : Promise.resolve([]),
      creditCustIds.length
        ? AdjustmentPayment.find({
          customerId: { $in: creditCustIds },
          category: "customer",
          status: { $ne: "cancelled" },
        }).select("customerId category direction amount allocations unallocatedAmount status").lean()
        : Promise.resolve([]),
      WashEntry.find({
        paymentType: "credit",
        status: { $ne: "cancelled" },
        dueDate: { $lt: end },
      }).populate("customerId", "name openingBalance").lean(),
    ]);
    const overdueCustIds = [...new Set(overdueEntries.map((e) => String(e.customerId?._id || e.customerId)).filter(Boolean))];
    const [allOverdueCustEntries, allOverdueCustPayments, allOverdueCustAdjustments] = overdueCustIds.length
      ? await Promise.all([
        WashEntry.find({
          customerId: { $in: overdueCustIds },
          paymentType: "credit",
          status: { $ne: "cancelled" },
  }).select("_id customerId entryDate savedRate totalAmount status").lean(),
    LedgerPayment.find({
      customerId: { $in: overdueCustIds },
      status: { $ne: "cancelled" },
    }).select("customerId amount allocations unallocatedAmount status").lean(),
    AdjustmentPayment.find({
      customerId: { $in: overdueCustIds },
      category: "customer",
      status: { $ne: "cancelled" },
    }).select("customerId category direction amount allocations unallocatedAmount status").lean(),
      ])
      : [[], [], []];
  const resolvedOverdueByCustomer = new Map();
  for (const custId of overdueCustIds) {
    const custEntries = allOverdueCustEntries.filter((e) => String(e.customerId) === custId);
    const custPayments = allOverdueCustPayments.filter((p) => String(p.customerId) === custId);
    const custAdjustments = allOverdueCustAdjustments.filter((a) => String(a.customerId) === custId);
    const opening = Number(allCustomers.find((c) => String(c._id) === custId)?.openingBalance || 0);
    resolvedOverdueByCustomer.set(custId, resolveCreditEntriesWithPayments({ openingBalance: opening, entries: custEntries, payments: custPayments, adjustments: custAdjustments }));
  }
  const alerts = [];
  for (const customer of creditCustomers) {
    const custId = String(customer._id);
    const custEntries = creditCustomerEntries.filter((e) => String(e.customerId) === custId);
    const custPayments = creditCustomerPayments.filter((p) => String(p.customerId) === custId);
    const custAdjustments = creditCustomerAdjustments.filter((a) => String(a.customerId) === custId);
    const creditUsed = calculateTrackedCreditUsage(custEntries, custPayments, customer.openingBalance, custAdjustments);
    if (creditUsed > Number(customer.creditLimit)) {
      alerts.push({ type: "credit_exceeded", customerId: customer._id, customerName: customer.name, message: `${customer.name} has exceeded its credit limit usage (₹${creditUsed.toLocaleString("en-IN")} / ₹${Number(customer.creditLimit).toLocaleString("en-IN")}).` });
    } else if (creditUsed >= Number(customer.creditLimit) * 0.8) {
      alerts.push({ type: "credit_approaching", customerId: customer._id, customerName: customer.name, message: `${customer.name} has used ₹${creditUsed.toLocaleString("en-IN")} of its ₹${Number(customer.creditLimit).toLocaleString("en-IN")} credit limit.` });
    }
  }
  const overdueByCustomer = new Map();
  for (const entry of overdueEntries) {
    const key = String(entry.customerId?._id || entry.customerId);
    const rem = resolvedOverdueByCustomer.get(key)?.get(String(entry._id))?.outstanding ?? washEntryTotal(entry);
    if (rem <= 0.001) continue;
    const existing = overdueByCustomer.get(key) || { customerName: entry.customerId?.name || "Customer", count: 0, amount: 0 };
    existing.count += 1;
    existing.amount += rem;
    overdueByCustomer.set(key, existing);
  }
  for (const [customerId, info] of overdueByCustomer.entries()) {
    alerts.push({ type: "overdue", customerId, customerName: info.customerName, message: `${info.customerName} has ${info.count} overdue wash ${info.count === 1 ? "entry" : "entries"} totalling ₹${info.amount.toLocaleString("en-IN")}.` });
  }
  res.json({
    period,
    todayWashEntries: todayEntries,
    todayVehicles: todayVehicles.length,
    washTypeSummary: washSummary,
    statuses: { booked: statuses.booked || 0, washing: statuses.washing || 0, completed: statuses.completed || 0, delivered: statuses.delivered || 0, cancelled: statuses.cancelled || 0 },
    todayCollections,
    collectionByMethod,
    totalCustomerOutstanding,
    cashBalance,
    cashBalanceBreakdown,
    bankBalances,
    monthlyExpenses: expenses[0]?.total || 0,
    monthlyCollections: (monthCollections[0]?.total || 0) + (monthImmediateCollections[0]?.total || 0),
    periodCreditAmount,
    periodCreditCount,
    periodCreditVehicles,
    periodExpenses: periodExpenses[0]?.total || 0,
    expenseByCategory: expenseByCategory.map((row) => ({ category: row._id, total: row.total })),
    topWashers: topWasherRows.map((row) => ({
      employeeId: String(row.employeeId),
      name: row.name,
      status: row.status,
      washes: row.washes,
      revenue: row.revenue,
    })),
    unassignedWashes,
    trend,
    alerts
  });
} catch (error) { next(error); }
}
