import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calculateCustomerCreditPosition,
  calculateTrackedCreditUsage,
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
