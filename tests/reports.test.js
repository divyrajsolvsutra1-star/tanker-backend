import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGeneralLedgerStatement,
  calculateProfitAndLoss,
} from "../src/controllers/reports.controller.js";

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
