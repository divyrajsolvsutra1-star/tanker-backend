import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calculateCustomerCreditPosition,
  calculateTrackedCreditUsage,
  resolveCreditEntriesWithPayments,
} from "../src/utils/customer-outstanding.js";

test("credit position reports used and remaining amounts and blocks charges past the limit", () => {
  const available = calculateCustomerCreditPosition(1000, 800, 200);
  assert.equal(available.used, 800);
  assert.equal(available.remaining, 200);
  assert.equal(available.remainingAfter, 0);
  assert.equal(available.exceedsLimit, false);

  const exceeded = calculateCustomerCreditPosition(1000, 1000, 1);
  assert.equal(exceeded.remaining, 0);
  assert.equal(exceeded.exceedsLimit, true);
});

test("negative credit usage is clamped, then the new charge consumes the limit", () => {
  const position = calculateCustomerCreditPosition(1000, -300, 200);

  assert.equal(position.used, 0);
  assert.equal(position.remaining, 1000);
  assert.equal(position.remainingAfter, 800);
  assert.equal(position.exceedsLimit, false);
});

test("previous customer dues are separate from newly tracked credit-limit usage", () => {
  const position = calculateCustomerCreditPosition(5000, 0, 350);

  assert.equal(position.usedAfter, 350);
  assert.equal(position.remainingAfter, 4650);
  assert.equal(position.exceedsLimit, false);
});

test("only tracked, non-cancelled credit washes consume the limit", () => {
  const used = calculateTrackedCreditUsage([
    { savedRate: 6060, status: "booked" },
    { savedRate: 350, status: "booked", creditSnapshot: { usageTracked: true } },
    { savedRate: 100, status: "cancelled", creditSnapshot: { usageTracked: true } },
  ]);

  assert.equal(used, 350);
});

test("a customer without a positive limit cannot use credit", () => {
  const position = calculateCustomerCreditPosition(0, 5000, 1000);

  assert.equal(position.remaining, null);
  assert.equal(position.remainingAfter, null);
  assert.equal(position.exceedsLimit, true);
});

test("customer payments restore credit usage automatically while keeping opening due separate", () => {
  const entries = [
    { _id: "w1", savedRate: 2200, totalAmount: 2200, status: "delivered", creditSnapshot: { usageTracked: true } },
    { _id: "w2", savedRate: 2000, totalAmount: 2000, status: "delivered", creditSnapshot: { usageTracked: true } },
  ];

  // Opening balance 2000, washes 4200, no payments -> 4200 tracked credit used.
  assert.equal(calculateTrackedCreditUsage(entries, [], 2000), 4200);

  // Payment allocated to wash w1 restores 2200 of credit limit even before opening due is cleared.
  const partialAllocated = [
    { status: "active", amount: 2200, allocations: [{ washEntryId: "w1", amount: 2200 }], unallocatedAmount: 0 },
  ];
  assert.equal(calculateTrackedCreditUsage(entries, partialAllocated, 2000), 2000);

  // Unallocated payment settles opening due (2000) first, then restores 3000 of tracked credit.
  const unallocated = [
    { status: "active", amount: 5000, allocations: [], unallocatedAmount: 5000 },
  ];
  assert.equal(calculateTrackedCreditUsage(entries, unallocated, 2000), 1200);
});

test("unallocated customer payments clear pending bills FIFO after opening due", () => {
  const entries = [
    { _id: "w1", entryDate: new Date("2026-12-08T10:00:00Z"), savedRate: 2500, totalAmount: 2500, status: "delivered" },
    { _id: "w2", entryDate: new Date("2026-12-09T10:00:00Z"), savedRate: 2500, totalAmount: 2950, status: "delivered" },
  ];

  // Opening due 1000 + general payment of 4000 -> clears 1000 opening + full 2500 on w1 + 500 on w2 (2450 left).
  const resolved = resolveCreditEntriesWithPayments({
    openingBalance: 1000,
    entries,
    payments: [{ status: "active", amount: 4000, allocations: [], unallocatedAmount: 4000 }],
  });
  assert.equal(resolved.get("w1").outstanding, 0);
  assert.equal(resolved.get("w2").outstanding, 2450);

  // Full unallocated settlement leaves zero pending on all bills.
  const fullyPaid = resolveCreditEntriesWithPayments({
    openingBalance: 1000,
    entries,
    payments: [{ status: "active", amount: 6450, allocations: [], unallocatedAmount: 6450 }],
  });
  assert.equal(fullyPaid.get("w1").outstanding, 0);
  assert.equal(fullyPaid.get("w2").outstanding, 0);
});
