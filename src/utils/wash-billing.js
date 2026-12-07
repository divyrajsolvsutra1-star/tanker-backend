import { isValidGst } from "./validators.js";

export const WASH_GST_RATE = 18;

function roundCurrency(amount) {
  return Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function resolveCustomerBillingMode(customer = {}) {
  const billingMode = customer.billingMode || "non_gst";
  if (!["gst", "non_gst"].includes(billingMode)) {
    throw httpError(400, "Billing mode must be GST or Non-GST.");
  }
  const customerGst = String(customer.gstNumber || "").trim().toUpperCase();
  if (billingMode === "gst" && (!customerGst || !isValidGst(customerGst))) {
    throw httpError(400, "A valid customer GSTIN is required for GST billing. Update the customer record first.");
  }
  return billingMode;
}

export function resolveWashEntryBillingMode(customer = {}, requestedBillingMode) {
  return resolveCustomerBillingMode({
    billingMode: requestedBillingMode ?? "non_gst",
    gstNumber: customer.gstNumber,
  });
}

export function calculateWashBilling({
  amount,
  billingMode,
  gstRate,
  customerGstNumber,
  sellerGstNumber,
}) {
  const taxableAmount = roundCurrency(amount);
  if (!Number.isFinite(taxableAmount) || taxableAmount < 0) {
    throw httpError(400, "A valid taxable wash amount is required.");
  }

  const resolvedBillingMode = resolveCustomerBillingMode({
    billingMode,
    gstNumber: customerGstNumber,
  });
  if (resolvedBillingMode === "non_gst") {
    return {
      billingMode: "non_gst",
      gstRate: 0,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: 0,
      gstAmount: 0,
      totalAmount: taxableAmount,
      customerGstNumber: "",
      sellerGstNumber: "",
    };
  }
  const customerGst = String(customerGstNumber || "").trim().toUpperCase();
  const sellerGst = String(sellerGstNumber || "").trim().toUpperCase();
  if (!customerGst || !isValidGst(customerGst)) {
    throw httpError(400, "A valid customer GSTIN is required for GST billing. Update the customer record first.");
  }
  if (!sellerGst || !isValidGst(sellerGst)) {
    throw httpError(400, "A valid business GSTIN is required for GST billing. Add it under Settings first.");
  }

  const resolvedGstRate = gstRate === undefined ? WASH_GST_RATE : Number(gstRate);
  if (
    (gstRate !== undefined && String(gstRate).trim() === "") ||
    !Number.isFinite(resolvedGstRate) ||
    resolvedGstRate < 0 ||
    resolvedGstRate > 100
  ) {
    throw httpError(400, "GST rate must be a number between 0 and 100.");
  }

  const gstAmount = roundCurrency((taxableAmount * resolvedGstRate) / 100);
  const isInterState = customerGst.slice(0, 2) !== sellerGst.slice(0, 2);
  const cgstAmount = isInterState ? 0 : roundCurrency(gstAmount / 2);
  const sgstAmount = isInterState ? 0 : roundCurrency(gstAmount - cgstAmount);
  const igstAmount = isInterState ? gstAmount : 0;

  return {
    billingMode: "gst",
    gstRate: resolvedGstRate,
    cgstAmount,
    sgstAmount,
    igstAmount,
    gstAmount,
    totalAmount: roundCurrency(taxableAmount + gstAmount),
    customerGstNumber: customerGst,
    sellerGstNumber: sellerGst,
  };
}

export function washEntryTotal(entry) {
  const total = Number(entry?.totalAmount);
  return entry?.totalAmount !== null && entry?.totalAmount !== undefined && Number.isFinite(total)
    ? total
    : Number(entry?.savedRate) || 0;
}
