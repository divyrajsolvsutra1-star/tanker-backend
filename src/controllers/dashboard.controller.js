import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { Expense } from "../models/expense.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { WashType } from "../models/wash-type.model.js";
import { Account } from "../models/accounting.model.js";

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
  return [
    { $match: { ...extraMatch, [field]: dateFilter } },
    {
      $group: {
        _id: { $dateToString: { format, date: `$${field}`, timezone } },
        total: { $sum: `$${amountField}` },
      },
    },
  ];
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
    const [
      todayEntries, todayVehicles, statusCounts, customers, expenses, periodExpenses, payments, immediatePayments,
      bankAccounts, washTypes, washEntries, collectionTrend, immediateCollectionTrend,
      expenseTrend, monthCollections, monthImmediateCollections
    ] = await Promise.all([
      WashEntry.countDocuments({ entryDate: periodDateFilter }),
      WashEntry.distinct("vehicleId", { entryDate: periodDateFilter }),
      WashEntry.aggregate([{ $match: { entryDate: periodDateFilter } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
      Customer.find({ status:"active" }).lean(),
      Expense.aggregate([{ $match: { status: "active", expenseDate: { $gte: monthStart, $lte: now } } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      Expense.aggregate([{ $match: { status: "active", expenseDate: periodDateFilter } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      LedgerPayment.aggregate([{ $match: { paymentDate: periodDateFilter } }, { $group: { _id: "$paymentMethod", total: { $sum: "$amount" } } }]),
      WashEntry.aggregate([
        { $match: { entryDate: periodDateFilter, paymentType: "immediate", status: { $ne: "cancelled" } } },
        { $group: { _id: "$paymentMethod", total: { $sum: "$savedRate" } } },
      ]),
      BankAccount.find({active:true}).lean(),
      WashType.find({active:true}).lean(),
      WashEntry.find({ entryDate: periodDateFilter }).populate("washTypeId").lean(),
      LedgerPayment.aggregate(moneyTrendPipeline("paymentDate", trendDateFilter, trendFormat, timezone)),
      WashEntry.aggregate(moneyTrendPipeline("entryDate", trendDateFilter, trendFormat, timezone, {
        paymentType: "immediate",
        status: { $ne: "cancelled" },
      }, "savedRate")),
      Expense.aggregate(moneyTrendPipeline("expenseDate", trendDateFilter, trendFormat, timezone, { status: "active" })),
      // This calendar month's collections, always shown regardless of the
      // selected dashboard period.
      LedgerPayment.aggregate([{ $match: { paymentDate: { $gte: monthStart, $lte: now } } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      WashEntry.aggregate([
        {
          $match: {
            entryDate: { $gte: monthStart, $lte: now },
            paymentType: "immediate",
            status: { $ne: "cancelled" },
          },
        },
        { $group: { _id: null, total: { $sum: "$savedRate" } } },
      ]),
    ]);
    const statuses = Object.fromEntries(statusCounts.map((row) => [row._id,row.count]));
    const openingOutstanding = customers.reduce((sum,c) => sum + Number(c.openingBalance || 0), 0);
    const [washAmount, allocatedAmount, paymentAdvances] = await Promise.all([
      WashEntry.aggregate([
        { $match:{ customerId:{ $in:customers.map((customer)=>customer._id) }, paymentType:"credit" } },
        { $group:{ _id:null,total:{ $sum:"$savedRate" } } }
      ]),
      LedgerPayment.aggregate([
        { $match:{ customerId:{ $in:customers.map((customer)=>customer._id) } } },
        { $unwind:{path:"$allocations",preserveNullAndEmptyArrays:true} },
        { $group:{ _id:null,total:{ $sum:{ $ifNull:["$allocations.amount",0] } } } }
      ]),
      LedgerPayment.aggregate([
        { $match:{ customerId:{ $in:customers.map((customer)=>customer._id) } } },
        { $group:{ _id:null,total:{ $sum:"$unallocatedAmount" } } }
      ])
    ]);
    const totalCustomerOutstanding = openingOutstanding
      + (washAmount[0]?.total || 0)
      - (allocatedAmount[0]?.total || 0)
      - (paymentAdvances[0]?.total || 0);
    const todayCollections = [...payments, ...immediatePayments].reduce((sum,row) => sum + row.total,0);
    const collectionByMethod = {};
    for (const row of [...payments, ...immediatePayments]) {
      collectionByMethod[row._id] = (collectionByMethod[row._id] || 0) + row.total;
    }
    const washSummary = Object.fromEntries(washTypes.map((type) => [
      type.name,
      washEntries.filter((entry) => String(entry.washTypeId?._id) === String(type._id)).length
    ]));
    const bankBalances = await Promise.all(bankAccounts.map(async (account) => {
      const tx = await CashBankTransaction.aggregate([
        { $match:{ $or:[{toAccountId:account._id},{fromAccountId:account._id}] } },
        { $group:{ _id:null,
          in:{ $sum:{ $cond:[{$eq:["$toAccountId",account._id]},"$amount",0] } },
          out:{ $sum:{ $cond:[{$eq:["$fromAccountId",account._id]},"$amount",0] } }
        } }
      ]);
      const row = tx[0];
      return { id:account._id,name:account.accountName,bankName:account.bankName,balance:Number(account.openingBalance||0)+(row?.in||0)-(row?.out||0) };
    }));
    const cashTx = await CashBankTransaction.aggregate([
      { $match:{ transactionDate:{ $lte:now } } },
      { $group:{ _id:null,in:{ $sum:{ $cond:[{ $in:["$type",["cash_in","bank_to_cash"]] },"$amount",0] } },out:{ $sum:{ $cond:[{ $in:["$type",["cash_out","cash_to_bank"]] },"$amount",0] } } } }
    ]);
    // Cash in hand includes the opening balance on the Cash ledger account
    // (1001), matching the Cash Book report.
    const cashAccount = await Account.findOne({ code: "1001" }).lean();
    const cashOpening = Number(cashAccount?.openingBalance || 0);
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

    const creditCustomerIds = customers.filter((c) => Number(c.creditLimit) > 0).map((c) => c._id);
    const [creditEntryTotals, paymentTotals, overdueEntries] = await Promise.all([
      WashEntry.aggregate([
        { $match: { customerId: { $in: customers.map((c) => c._id) }, paymentType: "credit", status: { $ne: "cancelled" } } },
        { $group: { _id: "$customerId", total: { $sum: "$savedRate" } } },
      ]),
      LedgerPayment.aggregate([
        { $match: { customerId: { $in: customers.map((c) => c._id) } } },
        { $group: { _id: "$customerId", total: { $sum: "$amount" } } },
      ]),
      WashEntry.find({
        paymentType: "credit",
        status: { $ne: "cancelled" },
        dueDate: { $lt: end },
      }).populate("customerId", "name").lean(),
    ]);
    const overdueEntryIds = overdueEntries.map((e) => e._id);
    const overdueAllocations = await LedgerPayment.aggregate([
      { $match: { "allocations.washEntryId": { $in: overdueEntryIds } } },
      { $unwind: "$allocations" },
      { $match: { "allocations.washEntryId": { $in: overdueEntryIds } } },
      { $group: { _id: "$allocations.washEntryId", total: { $sum: "$allocations.amount" } } },
    ]);
    const allocatedByEntry = Object.fromEntries(overdueAllocations.map((r) => [String(r._id), r.total]));
    const unpaidOverdueEntries = overdueEntries.filter(
      (entry) => entry.savedRate - (allocatedByEntry[String(entry._id)] || 0) > 0.001,
    );
    const creditByCustomer = Object.fromEntries(creditEntryTotals.map((r) => [String(r._id), r.total]));
    const paidByCustomer = Object.fromEntries(paymentTotals.map((r) => [String(r._id), r.total]));
    const alerts = [];
    for (const customer of customers) {
      if (!creditCustomerIds.some((id) => String(id) === String(customer._id))) continue;
      const outstanding = Number(customer.openingBalance || 0) + (creditByCustomer[String(customer._id)] || 0) - (paidByCustomer[String(customer._id)] || 0);
      if (outstanding > Number(customer.creditLimit)) {
        alerts.push({ type: "credit_exceeded", customerId: customer._id, customerName: customer.name, message: `${customer.name} has exceeded its credit limit (₹${outstanding.toLocaleString("en-IN")} / ₹${Number(customer.creditLimit).toLocaleString("en-IN")}).` });
      } else if (outstanding >= Number(customer.creditLimit) * 0.8) {
        alerts.push({ type: "credit_approaching", customerId: customer._id, customerName: customer.name, message: `${customer.name} is approaching its credit limit (₹${outstanding.toLocaleString("en-IN")} / ₹${Number(customer.creditLimit).toLocaleString("en-IN")}).` });
      }
    }
    const overdueByCustomer = new Map();
    for (const entry of unpaidOverdueEntries) {
      const key = String(entry.customerId?._id || entry.customerId);
      const existing = overdueByCustomer.get(key) || { customerName: entry.customerId?.name || "Customer", count: 0, amount: 0 };
      existing.count += 1;
      existing.amount += entry.savedRate - (allocatedByEntry[String(entry._id)] || 0);
      overdueByCustomer.set(key, existing);
    }
    for (const [customerId, info] of overdueByCustomer.entries()) {
      alerts.push({ type: "overdue", customerId, customerName: info.customerName, message: `${info.customerName} has ${info.count} overdue wash ${info.count === 1 ? "entry" : "entries"} totalling ₹${info.amount.toLocaleString("en-IN")}.` });
    }
    res.json({
      period,
      todayWashEntries:todayEntries,
      todayVehicles:todayVehicles.length,
      washTypeSummary:washSummary,
      statuses:{ booked:statuses.booked||0,washing:statuses.washing||0,completed:statuses.completed||0,delivered:statuses.delivered||0,cancelled:statuses.cancelled||0 },
      todayCollections,
      collectionByMethod,
      totalCustomerOutstanding,
      cashBalance:cashOpening+(cashTx[0]?.in||0)-(cashTx[0]?.out||0),
      bankBalances,
      monthlyExpenses:expenses[0]?.total||0,
      monthlyCollections:(monthCollections[0]?.total||0) + (monthImmediateCollections[0]?.total||0),
      periodExpenses:periodExpenses[0]?.total||0,
      trend,
      alerts
    });
  } catch (error) { next(error); }
}
