import { Account, Journal } from "../models/accounting.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { washEntryTotal } from "../utils/wash-billing.js";
import { resolveCreditEntriesWithPayments } from "../utils/customer-outstanding.js";
import { Employee } from "../models/employee.model.js";
import { syncMissingBankOpeningJournals } from "./bank-account.controller.js";

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

function dateRange(req, field = "date") {
  const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
  const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;
  const filter = {};
  if (fromDate || toDate) {
    filter[field] = { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) };
  }
  return { fromDate, toDate, filter };
}

/**
 * Cash Flow Statement built from real movements on the Cash (1001) and Bank
 * (1201) control accounts, classified by the type of the counter-account.
 */
export async function getCashFlowStatement(req, res, next) {
  try {
    await syncMissingBankOpeningJournals();
    const { fromDate, toDate } = dateRange(req);
    const [cashAccount, bankAccount] = await Promise.all([
      Account.findOne({ code: "1001" }),
      Account.findOne({ code: "1201" }),
    ]);
    if (!cashAccount || !bankAccount) throw httpError(404, "Cash and bank control accounts are not configured.");

    const liquidIds = [String(cashAccount._id), String(bankAccount._id)];
    const isLiquid = (line) => liquidIds.includes(String(line.accountId?._id ?? line.accountId));
    const baseOpening = (cashAccount.openingBalance || 0) + (bankAccount.openingBalance || 0);

    const [priorJournals, periodJournals] = await Promise.all([
      fromDate ? Journal.find({ status: "posted", date: { $lt: fromDate } }).lean() : Promise.resolve([]),
      Journal.find({
        status: "posted",
        ...((fromDate || toDate) && { date: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) } }),
      }).populate("lines.accountId", "code name type").lean(),
    ]);

    const liquidMovement = (journals) => journals.reduce((sum, journal) =>
      sum + (journal.lines || []).filter(isLiquid).reduce((s, l) => s + (l.debit || 0) - (l.credit || 0), 0), 0);

    const openingBalance = baseOpening + liquidMovement(priorJournals);

    const buckets = { operating: 0, investing: 0, financing: 0 };
    const details = { operating: [], investing: [], financing: [] };

    for (const journal of periodJournals) {
      const liquidLines = (journal.lines || []).filter(isLiquid);
      if (!liquidLines.length) continue;
      const net = liquidLines.reduce((sum, l) => sum + (l.debit || 0) - (l.credit || 0), 0);
      // A pure cash <-> bank contra nets to zero and is not a cash flow.
      if (Math.abs(net) < 0.001) continue;

      const counterLine = (journal.lines || []).find((line) => !isLiquid(line));
      const counterType = counterLine?.accountId?.type;
      const activity = counterType === "equity" || counterType === "liability" ? "financing" : "operating";

      buckets[activity] += net;
      details[activity].push({
        date: journal.date,
        voucherNumber: journal.voucherNumber,
        particulars: journal.narration,
        account: counterLine?.accountId?.name,
        inflow: net > 0 ? net : 0,
        outflow: net < 0 ? -net : 0,
      });
    }

    const netChange = buckets.operating + buckets.investing + buckets.financing;

    res.json({
      report: "Cash Flow Statement",
      fromDate,
      toDate,
      openingBalance,
      activities: [
        { activity: "Operating Activities", amount: buckets.operating, lines: details.operating },
        { activity: "Investing Activities", amount: buckets.investing, lines: details.investing },
        { activity: "Financing Activities", amount: buckets.financing, lines: details.financing },
      ],
      netChange,
      closingBalance: openingBalance + netChange,
    });
  } catch (error) { next(error); }
}

const REGISTER_TITLES = {
  receipt: "Receipt Register",
  payment: "Payment Register",
  contra: "Contra Register",
  journal: "Journal Register",
  adjustment: "Adjustment Register",
};

/** Voucher register - pass ?voucherType=receipt|payment|contra|journal. */
export async function getVoucherRegister(req, res, next) {
  try {
    const { fromDate, toDate, filter } = dateRange(req);
    if (req.query.voucherType) filter.voucherType = req.query.voucherType;
    filter.status = "posted";

    const journals = await Journal.find(filter)
      .populate("lines.accountId", "code name type")
      .sort({ date: 1, voucherNumber: 1 })
      .lean();

    const lines = journals.map((journal) => ({
      date: journal.date,
      voucherNumber: journal.voucherNumber,
      voucherType: journal.voucherType,
      narration: journal.narration,
      accounts: (journal.lines || [])
        .map((line) => `${line.accountId?.code || ""} ${line.accountId?.name || ""}`.trim())
        .filter(Boolean)
        .join(", "),
      debit: (journal.lines || []).reduce((sum, l) => sum + (l.debit || 0), 0),
      credit: (journal.lines || []).reduce((sum, l) => sum + (l.credit || 0), 0),
    }));

    res.json({
      report: REGISTER_TITLES[req.query.voucherType] || "Voucher Register",
      fromDate,
      toDate,
      lines,
      totals: {
        count: lines.length,
        debit: lines.reduce((sum, l) => sum + l.debit, 0),
        credit: lines.reduce((sum, l) => sum + l.credit, 0),
      },
    });
  } catch (error) { next(error); }
}

/** Vehicle-wise washing history, optionally narrowed to one vehicle/customer. */
export async function getVehicleHistoryReport(req, res, next) {
  try {
    const { fromDate, toDate, filter } = dateRange(req, "entryDate");
    filter.status = { $ne: "cancelled" };
    if (req.query.vehicleId) filter.vehicleId = req.query.vehicleId;
    if (req.query.customerId) filter.customerId = req.query.customerId;

    const entries = await WashEntry.find(filter)
      .populate("vehicleId", "vehicleNumber driverName")
      .populate("customerId", "name")
      .populate("washTypeId", "name")
      .sort({ entryDate: -1 })
      .lean();

    const byVehicle = new Map();
    for (const entry of entries) {
      const key = String(entry.vehicleId?._id ?? entry.vehicleId);
      const bucket = byVehicle.get(key) || {
        vehicleNumber: entry.vehicleId?.vehicleNumber || "-",
        customerName: entry.customerId?.name || "-",
        washCount: 0,
        totalAmount: 0,
        lastWashDate: null,
        washes: [],
      };
      bucket.washCount += 1;
      bucket.totalAmount += washEntryTotal(entry);
      if (!bucket.lastWashDate || entry.entryDate > bucket.lastWashDate) bucket.lastWashDate = entry.entryDate;
      bucket.washes.push({
        date: entry.entryDate,
        entryNumber: entry.entryNumber,
        washType: entry.washTypeId?.name || "-",
        amount: washEntryTotal(entry),
        status: entry.status,
        paymentType: entry.paymentType,
      });
      byVehicle.set(key, bucket);
    }

    const lines = [...byVehicle.values()].sort((a, b) => b.washCount - a.washCount);
    res.json({
      report: "Vehicle History Report",
      fromDate,
      toDate,
      lines,
      summary: {
        vehicles: lines.length,
        totalWashes: lines.reduce((sum, l) => sum + l.washCount, 0),
        totalAmount: lines.reduce((sum, l) => sum + l.totalAmount, 0),
      },
    });
  } catch (error) { next(error); }
}

/** Employee-wise wash assignment and work history. */
export async function getEmployeeWorkReport(req, res, next) {
  try {
    const { fromDate, toDate, filter } = dateRange(req, "entryDate");
    filter.status = { $ne: "cancelled" };
    if (req.query.employeeId) filter.employeeIds = req.query.employeeId;

    const [employees, entries] = await Promise.all([
      Employee.find({ status: "active" }).lean(),
      WashEntry.find(filter)
        .populate("employeeIds", "name")
        .populate("vehicleId", "vehicleNumber")
        .populate("washTypeId", "name")
        .sort({ entryDate: -1 })
        .lean(),
    ]);

    const lines = employees
      .map((employee) => {
        const assigned = entries.filter((entry) =>
          (entry.employeeIds || []).some((e) => String(e?._id ?? e) === String(employee._id)),
        );
        return {
          employeeId: employee._id,
          employeeName: employee.name,
          mobileNumber: employee.mobileNumber,
          washCount: assigned.length,
          totalWashValue: assigned.reduce((sum, e) => sum + e.savedRate, 0),
          washes: assigned.map((entry) => ({
            date: entry.entryDate,
            entryNumber: entry.entryNumber,
            vehicle: entry.vehicleId?.vehicleNumber || "-",
            washType: entry.washTypeId?.name || "-",
            status: entry.status,
          })),
        };
      })
      .filter((line) => line.washCount > 0);

    res.json({
      report: "Employee Work History",
      fromDate,
      toDate,
      lines,
      summary: {
        employees: lines.length,
        totalAssignments: lines.reduce((sum, l) => sum + l.washCount, 0),
        totalWashValue: lines.reduce((sum, l) => sum + l.totalWashValue, 0),
      },
    });
  } catch (error) { next(error); }
}

/** Credit wash charges past their due date that are still unpaid. */
export async function getOverdueReport(req, res, next) {
  try {
    const asOf = req.query.asOf ? new Date(`${req.query.asOf}T23:59:59.999Z`) : new Date();

    const overdueEntries = await WashEntry.find({
      paymentType: "credit",
      status: { $ne: "cancelled" },
      dueDate: { $lt: asOf },
    })
      .populate("customerId", "name mobileNumber creditLimit creditPeriod openingBalance")
      .populate("vehicleId", "vehicleNumber")
      .sort({ dueDate: 1 })
      .lean();

    const overdueCustIds = [...new Set(overdueEntries.map((e) => String(e.customerId?._id ?? e.customerId)).filter(Boolean))];
    const [custEntriesAll, custPaymentsAll, custAdjustmentsAll] = overdueCustIds.length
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
    const resolvedByCustomer = new Map();
    for (const custId of overdueCustIds) {
      const sample = overdueEntries.find((e) => String(e.customerId?._id ?? e.customerId) === custId);
      const opening = Number(sample?.customerId?.openingBalance || 0);
      resolvedByCustomer.set(
        custId,
        resolveCreditEntriesWithPayments({
          openingBalance: opening,
          entries: custEntriesAll.filter((e) => String(e.customerId) === custId),
          payments: custPaymentsAll.filter((p) => String(p.customerId) === custId),
          adjustments: custAdjustmentsAll.filter((a) => String(a.customerId) === custId),
        }),
      );
    }

    const byCustomer = new Map();
    for (const entry of overdueEntries) {
      const key = String(entry.customerId?._id ?? entry.customerId);
      const outstanding = resolvedByCustomer.get(key)?.get(String(entry._id))?.outstanding ?? washEntryTotal(entry);
      if (outstanding <= 0.001) continue;
      const bucket = byCustomer.get(key) || {
        customerName: entry.customerId?.name || "-",
        mobileNumber: entry.customerId?.mobileNumber || "-",
        creditLimit: entry.customerId?.creditLimit || 0,
        overdueCount: 0,
        overdueAmount: 0,
        oldestDueDate: null,
        entries: [],
      };
      bucket.overdueCount += 1;
      bucket.overdueAmount += outstanding;
      if (!bucket.oldestDueDate || entry.dueDate < bucket.oldestDueDate) bucket.oldestDueDate = entry.dueDate;
      bucket.entries.push({
        entryNumber: entry.entryNumber,
        vehicle: entry.vehicleId?.vehicleNumber || "-",
        entryDate: entry.entryDate,
        dueDate: entry.dueDate,
        daysOverdue: Math.floor((asOf - new Date(entry.dueDate)) / 86400000),
        amount: washEntryTotal(entry),
        outstanding,
      });
      byCustomer.set(key, bucket);
    }

    const lines = [...byCustomer.values()].sort((a, b) => b.overdueAmount - a.overdueAmount);
    res.json({
      report: "Overdue Payments Report",
      asOf,
      lines,
      summary: {
        customers: lines.length,
        totalOverdueEntries: lines.reduce((sum, l) => sum + l.overdueCount, 0),
        totalOverdueAmount: lines.reduce((sum, l) => sum + l.overdueAmount, 0),
      },
    });
  } catch (error) { next(error); }
}

/** Collections grouped by payment method (cash / UPI / bank). */
export function buildCollectionReportLines(payments, counterWashes) {
  return [
    ...payments.map((payment) => ({
      date: payment.paymentDate,
      receiptNumber: payment.receiptNumber,
      customerName: payment.customerId?.name || "-",
      paymentMethod: payment.paymentMethod,
      bankAccount: payment.bankAccountId
        ? `${payment.bankAccountId.bankName} - ${payment.bankAccountId.accountName}`
        : "-",
      amount: payment.amount,
      allocated: (payment.allocations || []).reduce((sum, allocation) => sum + allocation.amount, 0),
      unallocated: payment.unallocatedAmount || 0,
      source: "Customer payment",
    })),
    ...counterWashes.map((entry) => ({
      date: entry.entryDate,
      receiptNumber: entry.entryNumber,
      customerName: entry.customerId?.name || "-",
      paymentMethod: entry.paymentMethod,
      bankAccount: entry.bankAccountId
        ? `${entry.bankAccountId.bankName} - ${entry.bankAccountId.accountName}`
        : "-",
      amount: washEntryTotal(entry),
      allocated: 0,
      unallocated: 0,
      source: "Counter wash payment",
    })),
  ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
}

export async function getCollectionReport(req, res, next) {
  try {
    const { fromDate, toDate, filter } = dateRange(req, "paymentDate");
    filter.status = { $ne: "cancelled" };
    if (req.query.paymentMethod) filter.paymentMethod = req.query.paymentMethod;

    const washFilter = {
      paymentType: "immediate",
      status: { $ne: "cancelled" },
      ...((fromDate || toDate) && {
        entryDate: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) },
      }),
    };
    if (req.query.paymentMethod) washFilter.paymentMethod = req.query.paymentMethod;

    const [payments, counterWashes] = await Promise.all([
      LedgerPayment.find(filter)
        .populate("customerId", "name")
        .populate("bankAccountId", "bankName accountName")
        .lean(),
      WashEntry.find(washFilter)
        .populate("customerId", "name")
        .populate("bankAccountId", "bankName accountName")
        .lean(),
    ]);

    const lines = buildCollectionReportLines(payments, counterWashes);

    const byMethod = {};
    for (const method of ["cash", "upi", "bank", "cheque"]) {
      const rows = lines.filter((l) => l.paymentMethod === method);
      byMethod[method] = { count: rows.length, amount: rows.reduce((sum, l) => sum + l.amount, 0) };
    }

    res.json({
      report: "Collection Report",
      fromDate,
      toDate,
      lines,
      byMethod,
      totals: {
        count: lines.length,
        amount: lines.reduce((sum, l) => sum + l.amount, 0),
        allocated: lines.reduce((sum, l) => sum + l.allocated, 0),
        unallocated: lines.reduce((sum, l) => sum + l.unallocated, 0),
      },
    });
  } catch (error) { next(error); }
}
