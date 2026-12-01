import assert from "node:assert/strict";
import { test } from "node:test";
import { countCurrentWashStatuses } from "../src/controllers/dashboard.controller.js";

test("dashboard counts each wash only in its current status", () => {
  const counts = countCurrentWashStatuses([
    {
      status: "delivered",
      statusHistory: [
        { status: "booked" },
        { status: "washing" },
        { status: "completed" },
        { status: "delivered" },
      ],
    },
    {
      status: "cancelled",
      statusHistory: [{ status: "booked" }, { status: "cancelled" }],
    },
  ]);

  assert.deepEqual(counts, {
    delivered: 1,
    cancelled: 1,
  });
});

test("dashboard current-status counts use the same period entries", () => {
  assert.deepEqual(
    countCurrentWashStatuses([{ status: "completed" }, { status: "booked" }]),
    { completed: 1, booked: 1 },
  );
});
