import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateWashQueueEtas,
  planPaymentAdjustmentAfterWashEntryDelete,
} from "../src/controllers/wash.controller.js";

test("wash queue ETA uses queue order and each wash type duration", () => {
  const estimates = estimateWashQueueEtas(
    [
      {
        _id: "later",
        status: "booked",
        entryDate: "2026-01-02T00:00:00.000Z",
        washTypeId: { durationMinutes: 20 },
      },
      {
        _id: "first",
        status: "washing",
        entryDate: "2026-01-01T00:00:00.000Z",
        washTypeId: { durationMinutes: 10 },
      },
      {
        _id: "completed",
        status: "completed",
        entryDate: "2025-12-31T00:00:00.000Z",
        washTypeId: { durationMinutes: 5 },
      },
    ],
    1000,
  );

  assert.deepEqual(estimates, {
    first: { start: 1000, ready: 601000 },
    later: { start: 601000, ready: 1801000 },
  });
});

test("deleting an entry removes only its portion from a shared receipt", () => {
  const plan = planPaymentAdjustmentAfterWashEntryDelete(
    {
      receiptNumber: "RCT-1",
      amount: 500,
      unallocatedAmount: 50,
      allocations: [
        { washEntryId: "entry-1", amount: 200 },
        { washEntryId: "entry-2", amount: 250 },
      ],
    },
    "entry-1",
  );

  assert.equal(plan.remainingAmount, 300);
  assert.deepEqual(plan.remainingAllocations, [
    { washEntryId: "entry-2", amount: 250 },
  ]);
});

test("deleting the only entry allocation removes the full receipt amount", () => {
  const plan = planPaymentAdjustmentAfterWashEntryDelete(
    {
      receiptNumber: "RCT-2",
      amount: 250,
      unallocatedAmount: 0,
      allocations: [{ washEntryId: "entry-1", amount: 250 }],
    },
    "entry-1",
  );

  assert.equal(plan.remainingAmount, 0);
  assert.deepEqual(plan.remainingAllocations, []);
});

test("rejects deletion when a receipt has inconsistent allocations", () => {
  assert.throws(
    () =>
      planPaymentAdjustmentAfterWashEntryDelete(
        {
          receiptNumber: "RCT-3",
          amount: 100,
          unallocatedAmount: 0,
          allocations: [{ washEntryId: "entry-1", amount: 200 }],
        },
        "entry-1",
      ),
    { status: 409 },
  );
});
