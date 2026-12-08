import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCustomerLedgerLines,
  findDuplicatePaymentAllocationId,
} from "../src/utils/customer-ledger.js";

test("payment allocation rejects assigning the same wash more than once", () => {
  assert.equal(findDuplicatePaymentAllocationId([
    { washEntryId: "wash-1", amount: 100 },
    { washEntryId: "wash-1", amount: 50 },
  ]), "wash-1");
  assert.equal(findDuplicatePaymentAllocationId([
    { washEntryId: "wash-1", amount: 100 },
    { washEntryId: "wash-2", amount: 50 },
  ]), null);
});

test("immediate wash displays once as counter-paid without changing the due balance", () => {
  const result = buildCustomerLedgerLines({
    openingBalance: 0,
    openingDate: new Date("2026-04-12T08:00:00.000Z"),
    immediateEntries: [{
      _id: "wash-1",
      entryDate: new Date("2026-04-12T09:00:00.000Z"),
      entryNumber: "TW-1",
      savedRate: 350,
      totalAmount: 413,
    }],
  });

  assert.equal(result.lines[1].debit, 0);
  assert.equal(result.lines[1].credit, 0);
  assert.equal(result.lines[1].settled, 413);
  assert.equal(result.lines[1].balance, 0);
  assert.equal(result.lines[1].washEntryId, "wash-1");
});

test("ledger rows follow transaction timestamps and calculate running dues", () => {
  const result = buildCustomerLedgerLines({
    openingBalance: 100,
    openingDate: new Date("2026-04-12T08:00:00.000Z"),
    creditEntries: [
      { entryDate: new Date("2026-04-12T11:00:00.000Z"), entryNumber: "TW-2", savedRate: 200 },
      { entryDate: new Date("2026-04-12T09:00:00.000Z"), entryNumber: "TW-1", savedRate: 300, totalAmount: 354 },
    ],
    payments: [{
      _id: "payment-1",
      paymentDate: new Date("2026-04-12T10:00:00.000Z"),
      receiptNumber: "RCT-1",
      amount: 150,
    }],
  });

  assert.deepEqual(result.lines.map((line) => [line.reference, line.balance]), [
    ["Opening", 100],
    ["TW-1", 454],
    ["RCT-1", 304],
    ["TW-2", 504],
  ]);
  assert.equal(result.balance, 504);
});

test("negative opening balances display as credits and enter at their transaction date", () => {
  const result = buildCustomerLedgerLines({
    openingBalance: -75,
    openingDate: new Date("2026-04-12T10:00:00.000Z"),
    creditEntries: [{
      entryDate: new Date("2026-04-12T09:00:00.000Z"),
      entryNumber: "TW-1",
      totalAmount: 100,
    }],
  });

  assert.deepEqual(result.lines.map((line) => ({
    reference: line.reference,
    debit: line.debit,
    credit: line.credit,
    balance: line.balance,
  })), [
    { reference: "TW-1", debit: 100, credit: 0, balance: 100 },
    { reference: "Opening", debit: 0, credit: 75, balance: 25 },
  ]);
});

test("payment ledger rows identify cash, UPI and the receiving bank account", () => {
  const result = buildCustomerLedgerLines({
    payments: [
      { _id: "cash-1", paymentDate: new Date("2026-04-12T08:00:00.000Z"), receiptNumber: "RCT-1", amount: 100, paymentMethod: "cash" },
      { _id: "upi-1", paymentDate: new Date("2026-04-12T09:00:00.000Z"), receiptNumber: "RCT-2", amount: 200, paymentMethod: "upi", bankAccountId: { bankName: "HDFC", accountName: "Current" } },
      { _id: "bank-1", paymentDate: new Date("2026-04-12T10:00:00.000Z"), receiptNumber: "RCT-3", amount: 300, paymentMethod: "bank", bankAccountId: { bankName: "ICICI", accountName: "Tanker Ops" } },
    ],
  });

  assert.deepEqual(result.lines.slice(1).map((line) => line.type), [
    "Payment (Cash)",
    "Payment (UPI - HDFC - Current)",
    "Payment (Bank - ICICI - Tanker Ops)",
  ]);
});

test("ledger wash and payment rows identify vehicles and allocated bills", () => {
  const result = buildCustomerLedgerLines({
    creditEntries: [{
      _id: "wash-1",
      entryDate: new Date("2026-04-12T08:00:00.000Z"),
      entryNumber: "TW-1",
      totalAmount: 500,
      vehicleId: { vehicleNumber: "GJ01AB1234" },
      washTypeId: { name: "Full Wash" },
    }],
    payments: [{
      _id: "payment-1",
      paymentDate: new Date("2026-04-12T09:00:00.000Z"),
      receiptNumber: "RCT-1",
      amount: 200,
      paymentMethod: "cash",
      allocations: [{ washEntryId: "wash-1", amount: 200 }],
    }],
  });

  assert.equal(result.lines[1].vehicleNumber, "GJ01AB1234");
  assert.equal(result.lines[1].washTypeName, "Full Wash");
  assert.deepEqual(result.lines[2].allocationDetails, [{
    entryNumber: "TW-1",
    vehicleNumber: "GJ01AB1234",
    amount: 200,
  }]);
});

test("cancelled payments remain in the statement with a dated debit reversal", () => {
  const result = buildCustomerLedgerLines({
    creditEntries: [{
      entryDate: new Date("2026-04-12T08:00:00.000Z"),
      entryNumber: "TW-1",
      totalAmount: 500,
    }],
    payments: [{
      _id: "payment-1",
      receiptNumber: "RCT-1",
      paymentDate: new Date("2026-04-12T09:00:00.000Z"),
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      amount: 200,
      paymentMethod: "cash",
      status: "cancelled",
    }],
  });

  assert.deepEqual(result.lines.map((line) => [line.type, line.debit, line.credit, line.balance]), [
    ["Opening Balance", 0, 0, 0],
    ["Wash Charge", 500, 0, 500],
    ["Payment (Cash)", 0, 200, 300],
    ["Payment Reversal (Cash)", 200, 0, 500],
  ]);
  assert.equal(result.lines[2].paymentId, undefined);
});
