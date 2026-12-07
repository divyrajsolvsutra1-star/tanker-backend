import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { WashEntry } from "../src/models/wash-entry.model.js";
import {
  calculateWashBilling,
  resolveCustomerBillingMode,
  resolveWashEntryBillingMode,
  washEntryTotal,
} from "../src/utils/wash-billing.js";

const sellerGstNumber = "27AAACB2894G1Z0";
const customerGstNumber = "27AABCU9603R1Z0";

test("wash entries accept direct previous-cargo text and enforce its length", async () => {
  const entry = new WashEntry({
    entryNumber: "TW-TEST-CARGO",
    customerId: new mongoose.Types.ObjectId(),
    vehicleId: new mongoose.Types.ObjectId(),
    washTypeId: new mongoose.Types.ObjectId(),
    savedRate: 0,
    paymentType: "immediate",
    cargoName: "  Caustic Soda  ",
  });
  await entry.validate();
  assert.equal(entry.cargoName, "Caustic Soda");

  const invalidEntry = new WashEntry({
    entryNumber: "TW-TEST-CARGO-LONG",
    customerId: new mongoose.Types.ObjectId(),
    vehicleId: new mongoose.Types.ObjectId(),
    washTypeId: new mongoose.Types.ObjectId(),
    savedRate: 0,
    paymentType: "immediate",
    cargoName: "x".repeat(151),
  });
  await assert.rejects(invalidEntry.validate());
});

test("GST billing adds 18% and splits same-state tax equally", () => {
  const bill = calculateWashBilling({
    amount: 1000,
    billingMode: "gst",
    customerGstNumber,
    sellerGstNumber,
  });

  assert.deepEqual(
    {
      gstRate: bill.gstRate,
      cgstAmount: bill.cgstAmount,
      sgstAmount: bill.sgstAmount,
      igstAmount: bill.igstAmount,
      gstAmount: bill.gstAmount,
      totalAmount: bill.totalAmount,
    },
    { gstRate: 18, cgstAmount: 90, sgstAmount: 90, igstAmount: 0, gstAmount: 180, totalAmount: 1180 },
  );
});

test("GST billing uses IGST when seller/customer state GSTIN prefixes differ", () => {
  const bill = calculateWashBilling({
    amount: 200,
    billingMode: "gst",
    customerGstNumber: `24${customerGstNumber.slice(2)}`,
    sellerGstNumber,
  });

  assert.equal(bill.igstAmount, 36);
  assert.equal(bill.cgstAmount, 0);
  assert.equal(bill.sgstAmount, 0);
  assert.equal(bill.totalAmount, 236);
});

test("GST rate defaults to 18% and supports a per-bill manual rate", () => {
  const defaultBill = calculateWashBilling({
    amount: 1000,
    billingMode: "gst",
    customerGstNumber,
    sellerGstNumber,
  });
  assert.equal(defaultBill.gstRate, 18);
  assert.equal(defaultBill.gstAmount, 180);

  const manualBill = calculateWashBilling({
    amount: 1000,
    billingMode: "gst",
    gstRate: 5,
    customerGstNumber,
    sellerGstNumber,
  });
  assert.equal(manualBill.gstRate, 5);
  assert.equal(manualBill.cgstAmount, 25);
  assert.equal(manualBill.sgstAmount, 25);
  assert.equal(manualBill.totalAmount, 1050);
});

test("GST rate rejects blank, negative and over-100 values", () => {
  for (const gstRate of ["", -1, 100.01]) {
    assert.throws(
      () => calculateWashBilling({
        amount: 100,
        billingMode: "gst",
        gstRate,
        customerGstNumber,
        sellerGstNumber,
      }),
      (error) => error.status === 400 && /GST rate/i.test(error.message),
    );
  }
});

test("Non-GST billing has no tax breakup and legacy entries retain their saved rate", () => {
  const bill = calculateWashBilling({
    amount: 99.99,
    billingMode: "non_gst",
    customerGstNumber: "",
    sellerGstNumber: "",
  });

  assert.equal(bill.gstAmount, 0);
  assert.equal(bill.totalAmount, 99.99);
  assert.equal(washEntryTotal({ savedRate: 99.99 }), 99.99);
  assert.equal(resolveCustomerBillingMode({ gstNumber: customerGstNumber }), "non_gst");
});

test("GST mode must be explicitly configured and requires a customer GSTIN", () => {
  assert.equal(
    resolveCustomerBillingMode({ billingMode: "gst", gstNumber: customerGstNumber }),
    "gst",
  );
  assert.throws(
    () => resolveCustomerBillingMode({ billingMode: "gst" }),
    (error) => error.status === 400 && /customer GSTIN/i.test(error.message),
  );
});

test("wash-entry bill mode can override the customer's saved GST preference", () => {
  const nonGstMode = resolveWashEntryBillingMode(
    { billingMode: "gst", gstNumber: customerGstNumber },
    "non_gst",
  );
  const nonGstBill = calculateWashBilling({
    amount: 1000,
    billingMode: nonGstMode,
    customerGstNumber,
    sellerGstNumber,
  });
  assert.equal(nonGstBill.billingMode, "non_gst");
  assert.equal(nonGstBill.gstAmount, 0);
  assert.equal(nonGstBill.totalAmount, 1000);

  assert.equal(
    resolveWashEntryBillingMode(
      { billingMode: "non_gst", gstNumber: customerGstNumber },
      "gst",
    ),
    "gst",
  );
});

test("GST selection belongs to each wash entry and does not inherit the customer's saved mode", () => {
  assert.equal(
    resolveWashEntryBillingMode(
      { billingMode: "gst", gstNumber: customerGstNumber },
      undefined,
    ),
    "non_gst",
  );
  assert.equal(
    resolveWashEntryBillingMode(
      { billingMode: "non_gst", gstNumber: customerGstNumber },
      "gst",
    ),
    "gst",
  );
});

test("GST billing rejects missing supplier or customer registrations", () => {
  assert.throws(
    () => calculateWashBilling({
      amount: 100,
      billingMode: "gst",
      customerGstNumber,
      sellerGstNumber: "",
    }),
    (error) => error.status === 400 && /business GSTIN/i.test(error.message),
  );
  assert.throws(
    () => calculateWashBilling({
      amount: 100,
      billingMode: "gst",
      customerGstNumber: "",
      sellerGstNumber,
    }),
    (error) => error.status === 400 && /customer GSTIN/i.test(error.message),
  );
});
