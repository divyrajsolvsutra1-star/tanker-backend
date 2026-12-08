import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCustomerWiseRows,
  buildGeneralLedgerStatement,
  calculateProfitAndLoss,
} from "../src/controllers/reports.controller.js";
import { buildCollectionReportLines } from "../src/controllers/reports-extra.controller.js";

test("profit and loss uses period debits and credits, not account opening balances", () => {
  const report = calculateProfitAndLoss({
    income: {
      code: "4001",
      name: "Wash Income",
      type: "income",
      opening: 9000,
      debit: 100,
      credit: 500,
    },
    expense: {
      code: "5001",
      name: "Operating Expenses",
      type: "expense",
      opening: 7000,
      debit: 180,
      credit: 20,
    },
    cash: {
      code: "1001",
      name: "Cash",
      type: "asset",
      opening: 500,
      debit: 400,
      credit: 0,
    },
  });

  assert.equal(report.totalIncome, 400);
  assert.equal(report.totalExpense, 160);
  assert.equal(report.netProfit, 240);
  assert.equal(report.incomes[0].balance, 400);
  assert.equal(report.expenses[0].balance, 160);
});

test("general ledger date ranges bring forward earlier debit and credit activity", () => {
  const account = {
    _id: "cash",
    type: "asset",
    openingBalance: 50,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
  };
  const result = buildGeneralLedgerStatement(
    account,
    [
      {
        date: new Date("2026-04-10T12:00:00.000Z"),
        voucherNumber: "JV-1",
        lines: [{ accountId: "cash", debit: 30, credit: 0 }],
      },
      {
        date: new Date("2026-04-12T12:00:00.000Z"),
        voucherNumber: "JV-2",
        lines: [{ accountId: { _id: "cash" }, debit: 0, credit: 10 }],
      },
    ],
    new Date("2026-04-12T00:00:00.000Z"),
  );

  assert.deepEqual(result.lines.map((line) => [line.voucherNumber, line.debit, line.credit, line.balance]), [
    ["Opening Balance B/F", 80, 0, 80],
    ["JV-2", 0, 10, 70],
  ]);
  assert.equal(result.closingBalance, 70);
});

test("customer report shows current all-time due while turnover and paid remain period-scoped", () => {
  const rows = buildCustomerWiseRows(
    [{ _id: "customer-1", name: "Wash Larva", openingBalance: 100 }],
    [{ customerId: "customer-1", savedRate: 250, totalAmount: 295 }],
    [{ customerId: "customer-1", amount: 50 }],
    [
      { customerId: "customer-1", savedRate: 200, totalAmount: 236 },
      { customerId: "customer-1", savedRate: 300, totalAmount: 354 },
    ],
    [
      { customerId: "customer-1", amount: 100 },
      { customerId: "customer-1", amount: 50 },
    ],
  );

  assert.deepEqual(rows[0], {
    customerId: "customer-1",
    customerName: "Wash Larva",
    count: 1,
    turnover: 295,
    paid: 50,
    outstanding: 540,
  });
});

test("collection report totals include immediate counter washes and customer receipts", () => {
  const lines = buildCollectionReportLines(
    [{
      paymentDate: new Date("2026-04-15T12:00:00.000Z"),
      receiptNumber: "RCV-1",
      customerId: { name: "Wash Larva" },
      paymentMethod: "cash",
      amount: 100,
      allocations: [{ amount: 75 }],
      unallocatedAmount: 25,
    }],
    [{
      entryDate: new Date("2026-04-15T11:00:00.000Z"),
      entryNumber: "WASH-1",
      customerId: { name: "Counter Customer" },
      paymentMethod: "upi",
      savedRate: 200,
      totalAmount: 236,
    }],
  );

  assert.equal(lines.length, 2);
  assert.equal(lines.reduce((sum, line) => sum + line.amount, 0), 336);
  assert.equal(lines[1].source, "Counter wash payment");
});
