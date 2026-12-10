import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateTrackedCreditUsage,
  resolveCreditEntriesWithPayments,
  summarizeCustomerAdjustments,
} from "../src/utils/customer-outstanding.js";
import { buildCustomerLedgerLines } from "../src/utils/customer-ledger.js";
import { summarizeEmployeeSalaryWithAdjustments } from "../src/utils/salary-adjustments.js";
import { buildCustomerWiseRows } from "../src/controllers/reports.controller.js";
import { PERMISSION_MODULES } from "../src/models/role-permission.model.js";
import { normalizePermissions } from "../src/controllers/roles.controller.js";
import { AdjustmentPayment } from "../src/models/adjustment-payment.model.js";
import { Journal } from "../src/models/accounting.model.js";
import { CashBankTransaction } from "../src/models/cash-bank-transaction.model.js";
import { AuditLog } from "../src/models/audit-log.model.js";
import { cancelAdjustmentPayment, listAdjustmentPayments } from "../src/controllers/adjustment.controller.js";

test("customer adjustments restore credit limit, settle bills, and calculate ledger balance accurately", () => {
  const entries = [
    {
      _id: "wash-1",
      entryNumber: "TW-2026-0001",
      entryDate: "2026-12-01T10:00:00.000Z",
      savedRate: 2000,
      totalAmount: 2000,
      status: "delivered",
      creditSnapshot: { usageTracked: true },
    },
  ];
  const payments = [
    {
      _id: "pay-1",
      receiptNumber: "RCT-2026-0001",
      paymentDate: "2026-12-02T10:00:00.000Z",
      paymentMethod: "cash",
      amount: 1500,
      allocations: [{ washEntryId: "wash-1", amount: 1500 }],
      unallocatedAmount: 0,
      status: "active",
    },
  ];
  const adjustments = [
    {
      _id: "adj-1",
      adjustmentNumber: "ADJP-2026-0001",
      category: "customer",
      direction: "credit",
      settlementMode: "account",
      adjustmentDate: "2026-12-03T10:00:00.000Z",
      amount: 500,
      allocations: [{ washEntryId: "wash-1", amount: 500 }],
      unallocatedAmount: 0,
      reason: "Discount settlement",
      status: "active",
    },
    {
      _id: "adj-2",
      adjustmentNumber: "ADJP-2026-0002",
      category: "customer",
      direction: "debit",
      settlementMode: "account",
      adjustmentDate: "2026-12-04T10:00:00.000Z",
      amount: 300,
      reason: "Late fee charge",
      status: "active",
    },
    {
      _id: "adj-cancelled",
      adjustmentNumber: "ADJP-2026-0003",
      category: "customer",
      direction: "credit",
      settlementMode: "account",
      adjustmentDate: "2026-12-05T10:00:00.000Z",
      cancelledAt: "2026-12-05T12:00:00.000Z",
      amount: 999,
      reason: "Cancelled discount",
      status: "cancelled",
    },
  ];

  // Credit usage on wash-1 (2000) is fully settled by 1500 payment + 500 credit adjustment
  assert.equal(calculateTrackedCreditUsage(entries, payments, 0, adjustments), 0);
  const resolved = resolveCreditEntriesWithPayments({
    openingBalance: 0,
    entries,
    payments,
    adjustments,
  });
  assert.equal(resolved.get("wash-1").outstanding, 0);

  const summary = summarizeCustomerAdjustments(adjustments);
  assert.equal(summary.creditTotal, 500);
  assert.equal(summary.debitTotal, 300);
  assert.equal(summary.netDebit, -200);

  // Ledger balance: 2000 wash - 1500 cash - 500 discount + 300 debit + (cancelled 999 net 0) = 300
  const ledger = buildCustomerLedgerLines({
    openingBalance: 0,
    openingDate: "2026-12-01T00:00:00.000Z",
    creditEntries: entries,
    immediateEntries: [],
    payments,
    adjustments,
  });
  assert.equal(ledger.balance, 300);
  assert.ok(ledger.lines.some((line) => line.type.startsWith("Adjustment Reversal")));
});

test("employee salary adjustments compute monthly payable additions, deductions, and advance recoveries", () => {
  const tx = [
    { type: "advance", amount: 3000 },
    { type: "salary", amount: 5000, settledAdvanceAmount: 2000 },
  ];
  const adjustments = [
    { category: "employee", direction: "addition", settlementMode: "account", amount: 1500, status: "active" },
    { category: "employee", direction: "addition", settlementMode: "cash", amount: 800, status: "active" },
    { category: "employee", direction: "deduction", settlementMode: "account", amount: 500, status: "active" },
    { category: "employee", direction: "deduction", settlementMode: "cash", amount: 1000, status: "active" },
    { category: "employee", direction: "deduction", settlementMode: "account", amount: 9999, status: "cancelled" },
  ];

  const result = summarizeEmployeeSalaryWithAdjustments(15000, tx, adjustments);
  // Gross advances 3000 - cash recovery 1000 = netAdvances 2000
  assert.equal(result.advances, 2000);
  // Additions (account): 1500; instant cash bonus: 800
  assert.equal(result.additions, 1500);
  assert.equal(result.instantAdditions, 800);
  // Deductions (account): 500
  assert.equal(result.deductions, 500);
  // Remaining: 15000 + 1500 - 500 - 2000 - 5000 = 9000
  assert.equal(result.remaining, 9000);
});

test("customer-wise report and permission policy include adjustments cleanly", () => {
  const rows = buildCustomerWiseRows(
    [{ _id: "c1", name: "Acme Tankers", openingBalance: 1000 }],
    [{ customerId: "c1", savedRate: 2500, totalAmount: 2500 }],
    [{ customerId: "c1", amount: 500 }],
    [{ customerId: "c1", savedRate: 2500, totalAmount: 2500 }],
    [{ customerId: "c1", amount: 500 }],
    [
      { customerId: "c1", category: "customer", direction: "credit", amount: 250, status: "active" },
      { customerId: "c1", category: "customer", direction: "debit", amount: 100, status: "active" },
      { customerId: "c1", category: "customer", direction: "credit", amount: 999, status: "cancelled" },
    ],
  );
  // 1000 + 2500 - 500 - 250 + 100 = 2850
  assert.equal(rows[0].outstanding, 2850);
  assert.equal(PERMISSION_MODULES.includes("adjustmentPayments"), true);
  assert.deepEqual(
    normalizePermissions({ adjustmentPayments: ["read", "create", "delete"] }),
    { adjustmentPayments: ["view_global", "create", "delete"] },
  );
});

test("listAdjustmentPayments populates query chain and returns summary without TypeError", async () => {
  const originalFind = AdjustmentPayment.find;
  const rows = [
    { category: "customer", direction: "credit", amount: 200, status: "active" },
    { category: "employee", direction: "addition", amount: 500, status: "active" },
    { category: "cash_bank", direction: "decrease", amount: 100, status: "cancelled" },
  ];
  const fakeQuery = {
    sort() { return this; },
    populate() { return this; },
    async lean() { return rows; },
  };
  AdjustmentPayment.find = () => fakeQuery;

  try {
    let payload = null;
    let nextErr = null;
    await listAdjustmentPayments(
      { query: {} },
      { json(body) { payload = body; return this; } },
      (err) => { nextErr = err; },
    );
    assert.equal(nextErr, null);
    assert.equal(payload.items.length, 3);
    assert.equal(payload.summary.totalActiveCount, 2);
    assert.equal(payload.summary.totalCancelledCount, 1);
    assert.equal(payload.summary.customerCreditTotal, 200);
    assert.equal(payload.summary.employeeAdditionTotal, 500);
  } finally {
    AdjustmentPayment.find = originalFind;
  }
});

test("cancelAdjustmentPayment deletes adjustment and all linked Journal, CashBankTransaction, and AuditLog records", async () => {
  const originalFindById = AdjustmentPayment.findById;
  const originalJournalDeleteMany = Journal.deleteMany;
  const originalCashDeleteMany = CashBankTransaction.deleteMany;
  const originalAuditDeleteMany = AuditLog.deleteMany;

  let adjDeleted = false;
  let journalDeletedFilter = null;
  let cashDeletedFilter = null;
  let auditDeletedFilter = null;

  AdjustmentPayment.findById = async () => ({
    _id: "507f1f77bcf86cd799439055",
    adjustmentNumber: "ADJP-2026-000001",
    journalId: "507f1f77bcf86cd799439066",
    cashBankTransactionId: "507f1f77bcf86cd799439077",
    status: "cancelled",
    async deleteOne() {
      adjDeleted = true;
    },
  });
  Journal.deleteMany = async (filter) => { journalDeletedFilter = filter; return { deletedCount: 2 }; };
  CashBankTransaction.deleteMany = async (filter) => { cashDeletedFilter = filter; return { deletedCount: 2 }; };
  AuditLog.deleteMany = async (filter) => { auditDeletedFilter = filter; return { deletedCount: 2 }; };

  try {
    let statusCode = 0;
    let ended = false;
    let nextErr = null;
    await cancelAdjustmentPayment(
      { params: { id: "507f1f77bcf86cd799439055" } },
      { status(code) { statusCode = code; return this; }, end() { ended = true; } },
      (err) => { nextErr = err; },
    );
    assert.equal(nextErr, null);
    assert.equal(statusCode, 204);
    assert.equal(ended, true);
    assert.equal(adjDeleted, true);
    assert.ok(journalDeletedFilter.$or);
    assert.ok(cashDeletedFilter.$or);
    assert.equal(auditDeletedFilter.entityType, "AdjustmentPayment");
  } finally {
    AdjustmentPayment.findById = originalFindById;
    Journal.deleteMany = originalJournalDeleteMany;
    CashBankTransaction.deleteMany = originalCashDeleteMany;
    AuditLog.deleteMany = originalAuditDeleteMany;
  }
});
