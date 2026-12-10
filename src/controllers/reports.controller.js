import { Account, Journal } from "../models/accounting.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { Expense } from "../models/expense.model.js";
import { SalaryTransaction } from "../models/salary.model.js";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { Customer } from "../models/customer.model.js";
import { Employee } from "../models/employee.model.js";
import { washEntryTotal } from "../utils/wash-billing.js";
import { summarizeEmployeeSalaryWithAdjustments } from "../utils/salary-adjustments.js";
import { syncMissingBankOpeningJournals } from "./bank-account.controller.js";

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

// Get all accounts with their balances
async function getAccountBalances(fromDate, toDate) {
  const accounts = await Account.find().sort({ code: 1 }).lean();
  const journals = await Journal.find({
    status: "posted",
    ...(fromDate || toDate) && { date: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) } }
  }).lean();

  const balances = {};
  for (const account of accounts) {
    balances[account._id] = {
      code: account.code,
      name: account.name,
      type: account.type,
      opening: account.openingBalance || 0,
      debit: 0,
      credit: 0
    };
  }

  for (const journal of journals) {
    for (const line of journal.lines || []) {
      if (balances[line.accountId]) {
        balances[line.accountId].debit += line.debit || 0;
        balances[line.accountId].credit += line.credit || 0;
      }
    }
  }

  for (const id in balances) {
    const bal = balances[id];
    if (bal.type === "asset" || bal.type === "expense") {
      bal.balance = bal.opening + bal.debit - bal.credit;
    } else {
      bal.balance = bal.opening + bal.credit - bal.debit;
    }
  }

  return balances;
}

export function calculateProfitAndLoss(balances) {
  const incomes = Object.values(balances)
    .filter((account) => account.type === "income")
    .map((account) => ({ ...account, balance: account.credit - account.debit }));
  const expenses = Object.values(balances)
    .filter((account) => account.type === "expense")
    .map((account) => ({ ...account, balance: account.debit - account.credit }));
  const totalIncome = incomes.reduce((sum, account) => sum + account.balance, 0);
  const totalExpense = expenses.reduce((sum, account) => sum + account.balance, 0);
  return { incomes, expenses, totalIncome, totalExpense, netProfit: totalIncome - totalExpense };
}

export function buildGeneralLedgerStatement(account, journals, fromDate) {
  const debitNormal = account.type === "asset" || account.type === "expense";
  let balance = Number(account.openingBalance) || 0;
  const lines = [];
  let openingLineAdded = false;
  const addOpeningLine = (date, voucherNumber) => {
    const debit = debitNormal ? Math.max(balance, 0) : Math.max(-balance, 0);
    const credit = debitNormal ? Math.max(-balance, 0) : Math.max(balance, 0);
    lines.push({ date, voucherNumber, debit, credit, balance });
    openingLineAdded = true;
  };
  if (!fromDate) addOpeningLine(account.createdAt, "Opening Balance");

  for (const journal of journals) {
    const journalDate = new Date(journal.date);
    const accountLines = (journal.lines || []).filter((line) => {
      const accountId = line.accountId?._id ?? line.accountId;
      return String(accountId) === String(account._id);
    });
    if (fromDate && journalDate < fromDate) {
      for (const line of accountLines) {
        balance += debitNormal
          ? (line.debit || 0) - (line.credit || 0)
          : (line.credit || 0) - (line.debit || 0);
      }
      continue;
    }

    if (fromDate && !openingLineAdded) {
      addOpeningLine(fromDate, "Opening Balance B/F");
    }
    for (const line of accountLines) {
      balance += debitNormal
        ? (line.debit || 0) - (line.credit || 0)
        : (line.credit || 0) - (line.debit || 0);
      lines.push({
        date: journal.date,
        voucherNumber: journal.voucherNumber,
        narration: journal.narration,
        debit: line.debit,
        credit: line.credit,
        balance,
      });
    }
  }
  if (fromDate && !openingLineAdded) addOpeningLine(fromDate, "Opening Balance B/F");
  return { lines, closingBalance: balance };
}

export function buildCashOrBankBookStatement(account, journals, fromDate, mode = "cash") {
  const inKey = mode === "bank" ? "deposit" : "receipt";
  const outKey = mode === "bank" ? "withdrawal" : "payment";
  let balance = Number(account.openingBalance) || 0;
  const lines = [];
  let openingAdded = false;
  const pushOpening = (date, particulars) => {
    lines.push({
      date: date || account.createdAt || new Date(),
      particulars,
      [inKey]: balance > 0 ? balance : 0,
      [outKey]: balance < 0 ? Math.abs(balance) : 0,
      balance,
    });
    openingAdded = true;
  };
  if (!fromDate) pushOpening(account.createdAt, "Opening Balance");

  for (const journal of journals) {
    const journalDate = new Date(journal.date);
    const matchingLines = (journal.lines || []).filter((line) => {
      const accountId = line.accountId?._id ?? line.accountId;
      return String(accountId) === String(account._id);
    });
    if (fromDate && journalDate < fromDate) {
      for (const line of matchingLines) {
        balance += (line.debit || 0) - (line.credit || 0);
      }
      continue;
    }
    if (fromDate && !openingAdded) {
      pushOpening(fromDate, "Opening Balance B/F");
    }
    for (const line of matchingLines) {
      const inflow = line.debit || 0;
      const outflow = line.credit || 0;
      balance += inflow - outflow;
      lines.push({
        date: journal.date,
        particulars: journal.narration,
        [inKey]: inflow,
        [outKey]: outflow,
        balance,
      });
    }
  }
  if (fromDate && !openingAdded) pushOpening(fromDate, "Opening Balance B/F");
  return { lines, closingBalance: balance };
}

export async function getTrialBalance(req, res, next) {
  try {
    await syncMissingBankOpeningJournals();
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    // Trial balance reports cumulative ledger balances as of `toDate` so prior
    // receivables, cash, and bank balances are never dropped mid-period.
    const balances = await getAccountBalances(null, toDate);
    const lines = Object.values(balances).map(bal => ({
      code: bal.code,
      name: bal.name,
      type: bal.type,
      debit: bal.type === "asset" || bal.type === "expense" ? bal.balance : 0,
      credit: bal.type !== "asset" && bal.type !== "expense" ? bal.balance : 0
    }));

    const totalDebit = lines.reduce((sum, line) => sum + line.debit, 0);
    const totalCredit = lines.reduce((sum, line) => sum + line.credit, 0);

    res.json({
      report: "Trial Balance",
      fromDate,
      toDate,
      lines,
      totalDebit,
      totalCredit,
      balanced: Math.abs(totalDebit - totalCredit) < 0.01
    });
  } catch (error) { next(error); }
}

export async function getProfitAndLoss(req, res, next) {
  try {
    await syncMissingBankOpeningJournals();
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    const balances = await getAccountBalances(fromDate, toDate);

    const { incomes, expenses, totalIncome, totalExpense, netProfit } =
      calculateProfitAndLoss(balances);

    res.json({
      report: "Profit & Loss Statement",
      fromDate,
      toDate,
      incomes: incomes.map(acc => ({ code: acc.code, name: acc.name, amount: acc.balance })),
      totalIncome,
      expenses: expenses.map(acc => ({ code: acc.code, name: acc.name, amount: acc.balance })),
      totalExpense,
      netProfit
    });
  } catch (error) { next(error); }
}

export async function getBalanceSheet(req, res, next) {
  try {
    await syncMissingBankOpeningJournals();
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : new Date();

    const balances = await getAccountBalances(null, toDate);

    const assets = Object.values(balances).filter(b => b.type === "asset");
    const liabilities = Object.values(balances).filter(b => b.type === "liability");
    const equity = Object.values(balances).filter(b => b.type === "equity");
    const incomes = Object.values(balances).filter(b => b.type === "income");
    const expenses = Object.values(balances).filter(b => b.type === "expense");

    const totalAssets = assets.reduce((sum, acc) => sum + acc.balance, 0);
    const totalLiabilities = liabilities.reduce((sum, acc) => sum + acc.balance, 0);
    const totalContributedEquity = equity.reduce((sum, acc) => sum + acc.balance, 0);
    const totalIncome = incomes.reduce((sum, acc) => sum + acc.balance, 0);
    const totalExpense = expenses.reduce((sum, acc) => sum + acc.balance, 0);
    const netProfit = totalIncome - totalExpense;

    const totalEquity = totalContributedEquity + netProfit;

    const equityLines = equity.map(acc => ({ code: acc.code, name: acc.name, amount: acc.balance }));
    if (netProfit !== 0) {
      equityLines.push({ code: "RE-01", name: "Current Period Earnings / (Loss)", amount: netProfit });
    }

    res.json({
      report: "Balance Sheet",
      asOfDate: toDate,
      assets: assets.map(acc => ({ code: acc.code, name: acc.name, amount: acc.balance })),
      totalAssets,
      liabilities: liabilities.map(acc => ({ code: acc.code, name: acc.name, amount: acc.balance })),
      totalLiabilities,
      equity: equityLines,
      totalEquity,
      currentPeriodProfit: netProfit,
      balanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01
    });
  } catch (error) { next(error); }
}

export async function getGeneralLedger(req, res, next) {
  try {
    await syncMissingBankOpeningJournals();
    const accountCode = req.query.accountCode;
    if (!accountCode) throw httpError(400, "Account code is required");

    const account = await Account.findOne({ code: accountCode });
    if (!account) throw httpError(404, "Account not found");

    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    const journals = await Journal.find({
      "lines.accountId": account._id,
      status: "posted",
      ...(toDate && { date: { $lte: toDate } })
    }).populate("lines.accountId").sort({ date: 1 }).lean();

    const { lines, closingBalance } =
      buildGeneralLedgerStatement(account, journals, fromDate);

    res.json({
      report: "General Ledger",
      account: { code: account.code, name: account.name, type: account.type },
      fromDate,
      toDate,
      lines,
      closingBalance
    });
  } catch (error) { next(error); }
}

export async function getDayBook(req, res, next) {
  try {
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : new Date();
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : new Date();

    const journals = await Journal.find({
      date: { $gte: fromDate, $lte: toDate },
      status: "posted"
    }).populate("lines.accountId", "code name type").sort({ date: 1 }).lean();

    const lines = [];
    let totalDebit = 0, totalCredit = 0;

    for (const journal of journals) {
      for (const line of journal.lines) {
        totalDebit += line.debit || 0;
        totalCredit += line.credit || 0;
        lines.push({
          date: journal.date,
          voucherNumber: journal.voucherNumber,
          voucherType: journal.voucherType,
          accountCode: line.accountId?.code,
          accountName: line.accountId?.name,
          narration: journal.narration,
          debit: line.debit || 0,
          credit: line.credit || 0,
          description: line.description
        });
      }
    }

    res.json({
      report: "Day Book",
      fromDate,
      toDate,
      lines,
      totalDebit,
      totalCredit
    });
  } catch (error) { next(error); }
}

export async function getCashBook(req, res, next) {
  try {
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    const cashAccount = await Account.findOne({ code: "1001" });
    if (!cashAccount) throw httpError(404, "Cash account not found");

    const journals = await Journal.find({
      "lines.accountId": cashAccount._id,
      status: "posted",
      ...(toDate && { date: { $lte: toDate } })
    }).populate("lines.accountId").sort({ date: 1 }).lean();

    const { lines, closingBalance } = buildCashOrBankBookStatement(cashAccount, journals, fromDate, "cash");

    res.json({
      report: "Cash Book",
      fromDate,
      toDate,
      lines,
      closingBalance
    });
  } catch (error) { next(error); }
}

export async function getBankBook(req, res, next) {
  try {
    await syncMissingBankOpeningJournals();
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    const bankAccount = await Account.findOne({ code: "1201" });
    if (!bankAccount) throw httpError(404, "Bank account not found");

    const journals = await Journal.find({
      "lines.accountId": bankAccount._id,
      status: "posted",
      ...(toDate && { date: { $lte: toDate } })
    }).populate("lines.accountId").sort({ date: 1 }).lean();

    const { lines, closingBalance } = buildCashOrBankBookStatement(bankAccount, journals, fromDate, "bank");

    res.json({
      report: "Bank Book",
      fromDate,
      toDate,
      lines,
      closingBalance
    });
  } catch (error) { next(error); }
}

export async function getSalaryReport(req, res, next) {
  try {
    const month = req.query.month || new Date().toISOString().slice(0, 7);

    const [employees, transactions, adjustments] = await Promise.all([
      Employee.find({ status: "active" }).lean(),
      SalaryTransaction.find({ month }).lean(),
      AdjustmentPayment.find({ category: "employee", month, status: { $ne: "cancelled" } }).lean(),
    ]);

    const lines = employees.map((employee) => {
      const tx = transactions.filter((t) => String(t.employeeId) === String(employee._id));
      const empAdjs = adjustments.filter((a) => String(a.employeeId) === String(employee._id));
      const summary = summarizeEmployeeSalaryWithAdjustments(employee.monthlySalary, tx, empAdjs);
      return {
        employeeCode: employee._id,
        employeeName: employee.name,
        mobileNumber: employee.mobileNumber,
        monthlySalary: summary.monthlySalary,
        advances: summary.advances,
        paid: summary.paid,
        additions: summary.additions,
        deductions: summary.deductions,
        remaining: summary.remaining,
      };
    });

    const totals = {
      monthlySalary: lines.reduce((sum, line) => sum + line.monthlySalary, 0),
      advances: lines.reduce((sum, line) => sum + line.advances, 0),
      paid: lines.reduce((sum, line) => sum + line.paid, 0),
      additions: lines.reduce((sum, line) => sum + line.additions, 0),
      deductions: lines.reduce((sum, line) => sum + line.deductions, 0),
      remaining: lines.reduce((sum, line) => sum + line.remaining, 0)
    };

    res.json({
      report: "Salary Register",
      month,
      lines,
      totals
    });
  } catch (error) { next(error); }
}

export async function getExpenseReport(req, res, next) {
  try {
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    const expenses = await Expense.find({
      status: "active",
      ...((fromDate || toDate) && {
        expenseDate: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) },
      }),
    }).sort({ expenseDate: 1 }).lean();

    const byCategory = {};
    expenses.forEach(exp => {
      if (!byCategory[exp.category]) {
        byCategory[exp.category] = { count: 0, amount: 0, items: [] };
      }
      byCategory[exp.category].count++;
      byCategory[exp.category].amount += exp.amount;
      byCategory[exp.category].items.push({
        date: exp.expenseDate,
        description: exp.description,
        amount: exp.amount,
        paymentMode: exp.paymentMode
      });
    });

    const lines = Object.entries(byCategory).map(([category, data]) => ({
      category,
      count: data.count,
      amount: data.amount,
      avgAmount: data.amount / data.count
    }));

    const totalAmount = expenses.reduce((sum, exp) => sum + exp.amount, 0);

    res.json({
      report: "Expense Report",
      fromDate,
      toDate,
      byCategory: lines,
      totalExpense: totalAmount,
      details: expenses
    });
  } catch (error) { next(error); }
}

export async function getWashTypeWiseReport(req, res, next) {
  try {
    const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;

    const entries = await WashEntry.find({
      status: { $ne: "cancelled" },
      ...((fromDate || toDate) && {
        entryDate: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) },
      }),
    }).populate("washTypeId").lean();

    const byWashType = {};
    entries.forEach(entry => {
      const washType = entry.washTypeId?.name || "Unknown";
      const total = washEntryTotal(entry);
      if (!byWashType[washType]) {
        byWashType[washType] = { count: 0, totalAmount: 0, immediate: 0, credit: 0 };
      }
      byWashType[washType].count++;
      byWashType[washType].totalAmount += total;
      if (entry.paymentType === "immediate") byWashType[washType].immediate++;
      else byWashType[washType].credit++;
    });

    const lines = Object.entries(byWashType).map(([washType, data]) => ({
      washType,
      count: data.count,
      totalAmount: data.totalAmount,
      avgAmount: data.totalAmount / data.count,
      immediate: data.immediate,
      credit: data.credit
    }));

    const totals = {
      count: entries.length,
      totalAmount: entries.reduce((sum, e) => sum + washEntryTotal(e), 0),
      immediate: entries.filter(e => e.paymentType === "immediate").length,
      credit: entries.filter(e => e.paymentType === "credit").length
    };

    res.json({
      report: "Wash Type-wise Report",
      fromDate,
      toDate,
      byWashType: lines,
      totals
    });
  } catch (error) { next(error); }
}

  export function buildCustomerWiseRows(customers, entries, periodPayments, creditEntries, allPayments, allAdjustments = []) {
    const byCustomer = new Map(customers.map((customer) => [
      String(customer._id),
      {
        customerId: String(customer._id),
        customerName: customer.name,
        count: 0,
        turnover: 0,
        paid: 0,
        outstanding: Number(customer.openingBalance) || 0,
      },
    ]));

    for (const entry of entries) {
      const row = byCustomer.get(String(entry.customerId));
      if (!row) continue;
      row.count += 1;
      row.turnover += washEntryTotal(entry);
    }
    for (const payment of periodPayments) {
      const row = byCustomer.get(String(payment.customerId));
      if (row) row.paid += Number(payment.amount) || 0;
    }
    for (const entry of creditEntries) {
      const row = byCustomer.get(String(entry.customerId));
      if (row) row.outstanding += washEntryTotal(entry);
    }
    for (const payment of allPayments) {
      const row = byCustomer.get(String(payment.customerId));
      if (row) row.outstanding -= Number(payment.amount) || 0;
    }
    for (const adj of allAdjustments || []) {
      if (adj.status === "cancelled" || adj.category !== "customer") continue;
      const row = byCustomer.get(String(adj.customerId));
      if (!row) continue;
      const amt = Number(adj.amount) || 0;
      if (adj.direction === "debit") row.outstanding += amt;
      else if (adj.direction === "credit") row.outstanding -= amt;
    }

    return [...byCustomer.values()]
      .map((row) => ({ ...row }))
      .sort((a, b) => b.outstanding - a.outstanding);
  }

  export async function getCustomerWiseReport(req, res, next) {
    try {
      const fromDate = req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
      const toDate = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;
      const periodEntryFilter = {
        status: { $ne: "cancelled" },
        ...((fromDate || toDate) && {
          entryDate: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) },
        }),
      };
      const periodPaymentFilter = {
        status: { $ne: "cancelled" },
        ...((fromDate || toDate) && {
          paymentDate: { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) },
        }),
      };

      const customers = await Customer.find().lean();
      const customerIds = customers.map((customer) => customer._id);
      const statusById = new Map(customers.map((c) => [String(c._id), c.status]));
    const [entries, periodPayments, creditEntries, allPayments, allAdjustments] = await Promise.all([
        WashEntry.find({ ...periodEntryFilter, customerId: { $in: customerIds } }).lean(),
        LedgerPayment.find({ ...periodPaymentFilter, customerId: { $in: customerIds } }).lean(),
        WashEntry.find({
          customerId: { $in: customerIds },
          paymentType: "credit",
          status: { $ne: "cancelled" },
        }).lean(),
        LedgerPayment.find({
          customerId: { $in: customerIds },
          status: { $ne: "cancelled" },
        }).lean(),
        AdjustmentPayment.find({
          customerId: { $in: customerIds },
          category: "customer",
          status: { $ne: "cancelled" },
        }).lean(),
      ]);

      const customerMap = new Map(customers.map((c) => [String(c._id), c]));
      const byCustomer = buildCustomerWiseRows(customers, entries, periodPayments, creditEntries, allPayments, allAdjustments)
        .filter((row) =>
          statusById.get(row.customerId) === "active"
          || row.count > 0
          || row.paid > 0
          || Math.abs(row.outstanding) > 0.001,
        )
        .map((row) => ({
          ...row,
          openingBalance: Number(customerMap.get(row.customerId)?.openingBalance) || 0,
        }));

      res.json({
        report: "Customer-wise Report",
        fromDate,
        toDate,
        byCustomer,
        summary: {
          customers: byCustomer.length,
          totalOpening: byCustomer.reduce((sum, row) => sum + row.openingBalance, 0),
          totalWashes: byCustomer.reduce((sum, row) => sum + row.count, 0),
          totalAmount: byCustomer.reduce((sum, row) => sum + row.turnover, 0),
          totalPayments: byCustomer.reduce((sum, row) => sum + row.paid, 0),
          totalOutstanding: byCustomer.reduce((sum, row) => sum + row.outstanding, 0)
        }
      });
    } catch (error) { next(error); }
  }
