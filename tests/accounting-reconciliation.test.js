import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReversalLines } from "../src/controllers/accounting.controller.js";
import { buildSalaryJournalLines } from "../src/controllers/finance.controller.js";
import { buildCashOrBankBookStatement } from "../src/controllers/reports.controller.js";

test("journal reversal flips debits and credits so original plus reversal nets to zero", () => {
  const originalLines = [
    { accountId: "acc-cash", debit: 2500, credit: 0, description: "Cash receipt" },
    { accountId: "acc-income", debit: 0, credit: 2500, description: "Wash fee" },
  ];
  const reversed = buildReversalLines(originalLines);
  const netByAccount = new Map();
  for (const line of [...originalLines, ...reversed]) {
    netByAccount.set(
      line.accountId,
      (netByAccount.get(line.accountId) || 0) + line.debit - line.credit,
    );
  }
  assert.equal(netByAccount.get("acc-cash"), 0);
  assert.equal(netByAccount.get("acc-income"), 0);
});

test("salary advance debits 6101 and final salary settles unsettled advances into 5101", () => {
  const advLines = buildSalaryJournalLines({
    type: "advance",
    amount: 3000,
    paymentMethod: "cash",
  });
  const salLines = buildSalaryJournalLines({
    type: "salary",
    amount: 7000,
    paymentMethod: "bank",
    unsettledAdvances: 3000,
  });

  const combined = [...advLines, ...salLines];
  const debitTotal = combined.reduce((sum, l) => sum + (l.debit || 0), 0);
  const creditTotal = combined.reduce((sum, l) => sum + (l.credit || 0), 0);
  assert.equal(debitTotal, creditTotal);

  const byCode = new Map();
  for (const line of combined) {
    byCode.set(line.accountCode, (byCode.get(line.accountCode) || 0) + (line.debit || 0) - (line.credit || 0));
  }
  assert.equal(byCode.get("6101"), 0);
  assert.equal(byCode.get("5101"), 10000);
  assert.equal(byCode.get("1001"), -3000);
  assert.equal(byCode.get("1201"), -7000);
});

test("cash and bank book roll forward prior posted movements into opening balance B/F", () => {
  const account = {
    _id: "1201-id",
    openingBalance: 5000,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
  };
  const journals = [
    {
      date: new Date("2026-04-05T10:00:00.000Z"),
      narration: "Bank opening receipt",
      lines: [{ accountId: "1201-id", debit: 2000, credit: 0 }],
    },
    {
      date: new Date("2026-04-12T10:00:00.000Z"),
      narration: "Diesel expense",
      lines: [{ accountId: { _id: "1201-id" }, debit: 0, credit: 1500 }],
    },
  ];

  const statement = buildCashOrBankBookStatement(
    account,
    journals,
    new Date("2026-04-10T00:00:00.000Z"),
    "bank",
  );

  assert.equal(statement.lines.length, 2);
  assert.equal(statement.lines[0].particulars, "Opening Balance B/F");
  assert.equal(statement.lines[0].deposit, 7000);
  assert.equal(statement.lines[0].balance, 7000);
  assert.equal(statement.lines[1].withdrawal, 1500);
  assert.equal(statement.closingBalance, 5500);
});
