import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateWashQueueEtas,
  pickLeastBusyArea,
  planPaymentAdjustmentAfterWashEntryDelete,
  validateCertificateVerificationStatus,
  validateDeliveryVerification,
  washAreaLoadMinutes,
} from "../src/controllers/wash.controller.js";

test("certificate checklist starts with washing and verification requires completion", () => {
  assert.doesNotThrow(() => validateCertificateVerificationStatus("washing", false));
  assert.throws(
    () => validateCertificateVerificationStatus("washing", true),
    (error) => error.status === 409,
  );
  assert.doesNotThrow(() => validateCertificateVerificationStatus("completed", true));
  assert.throws(
    () => validateCertificateVerificationStatus("booked", false),
    (error) => error.status === 409,
  );
});

test("delivery requires cleaning certificate verification first", () => {
  assert.doesNotThrow(() => validateDeliveryVerification("completed", null));
  assert.throws(
    () => validateDeliveryVerification("delivered", null),
    (error) => error.status === 409,
  );
  assert.doesNotThrow(() =>
    validateDeliveryVerification("delivered", { verifiedAt: new Date().toISOString() }),
  );
});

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
    first: { start: 1000, ready: 601000, position: 1, areaKey: "unassigned" },
    later: { start: 601000, ready: 1801000, position: 2, areaKey: "unassigned" },
  });
});

test("each wash area queues on its own bay instead of one shared line", () => {
  // The urea bay is busy with a 60-minute wash. A normal wash booked after it
  // still starts immediately because it runs in a different bay, and the next
  // normal wash queues behind the first normal wash - not behind the urea one.
  const estimates = estimateWashQueueEtas(
    [
      {
        _id: "urea-1",
        status: "washing",
        entryDate: "2026-01-01T09:00:00.000Z",
        washAreaId: { _id: "urea-bay" },
        washTypeId: { durationMinutes: 60 },
      },
      {
        _id: "normal-1",
        status: "booked",
        entryDate: "2026-01-01T09:05:00.000Z",
        washAreaId: "normal-bay",
        washTypeId: { durationMinutes: 30 },
      },
      {
        _id: "normal-2",
        status: "booked",
        entryDate: "2026-01-01T09:10:00.000Z",
        washAreaId: "normal-bay",
        washTypeId: { durationMinutes: 30 },
      },
    ],
    0,
  );

  assert.deepEqual(estimates, {
    "urea-1": { start: 0, ready: 3_600_000, position: 1, areaKey: "urea-bay" },
    "normal-1": { start: 0, ready: 1_800_000, position: 1, areaKey: "normal-bay" },
    "normal-2": { start: 1_800_000, ready: 3_600_000, position: 2, areaKey: "normal-bay" },
  });
});

test("a booking goes to whichever bay that runs the service clears soonest", () => {
  // Both bays run Normal Wash. Bay A already has 90 minutes queued, bay B has
  // 20, so the next normal wash must be sent to bay B.
  const load = washAreaLoadMinutes([
    { washAreaId: "bay-a", washTypeId: { durationMinutes: 60 } },
    { washAreaId: "bay-a", washTypeId: { durationMinutes: 30 } },
    { washAreaId: "bay-b", washTypeId: { durationMinutes: 20 } },
  ]);

  assert.equal(load.get("bay-a"), 90);
  assert.equal(load.get("bay-b"), 20);

  const chosen = pickLeastBusyArea([{ _id: "bay-a" }, { _id: "bay-b" }], load);
  assert.equal(chosen._id, "bay-b");
});

test("an empty bay wins over one with work queued", () => {
  const load = washAreaLoadMinutes([{ washAreaId: "bay-a", washTypeId: { durationMinutes: 30 } }]);
  const chosen = pickLeastBusyArea([{ _id: "bay-a" }, { _id: "bay-c" }], load);
  assert.equal(chosen._id, "bay-c");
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
