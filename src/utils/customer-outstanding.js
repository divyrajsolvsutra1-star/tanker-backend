import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { washEntryTotal } from "./wash-billing.js";

export function calculateCustomerCreditPosition(creditLimit, creditUsed, additionalCharge = 0) {
  const limit = Number(creditLimit) || 0;
  const used = Math.max(0, Number(creditUsed) || 0);
  const charge = Math.max(0, Number(additionalCharge) || 0);
  const usedAfter = used + charge;
  return {
    creditLimit: limit,
    used,
    remaining: limit > 0 ? Math.max(0, limit - used) : null,
    projectedUsed: usedAfter,
    usedAfter,
    remainingAfter: limit > 0 ? Math.max(0, limit - usedAfter) : null,
    exceedsLimit: limit <= 0 || usedAfter > limit,
  };
}

export function calculateTrackedCreditUsage(entries) {
  return entries
    .filter((entry) => entry.status !== "cancelled" && entry.creditSnapshot?.usageTracked === true)
    .reduce((sum, entry) => sum + washEntryTotal(entry), 0);
}

/**
 * New credit washes consume the configured limit independently of prior
 * receivables. Customer payments do not replenish this usage automatically.
 */
export async function getCustomerCreditUsed(customerId) {
  const entries = await WashEntry.find({
    customerId,
    paymentType: "credit",
    status: { $ne: "cancelled" },
    "creditSnapshot.usageTracked": true,
  })
    .select("savedRate totalAmount status creditSnapshot.usageTracked")
    .lean();
  return calculateTrackedCreditUsage(entries);
}

/**
 * Real outstanding balance for a customer: opening balance + unpaid CREDIT wash
 * entries - payments received (allocated + unallocated/advance). Immediate
 * (cash/UPI/bank) entries are settled at the counter and never create a
 * receivable, so they are intentionally excluded.
 */
export async function getCustomerOutstanding(customerId, openingBalance = 0) {
  const [creditEntries, payments] = await Promise.all([
    WashEntry.find({ customerId, paymentType: "credit", status: { $ne: "cancelled" } })
      .select("savedRate totalAmount")
      .lean(),
    LedgerPayment.find({ customerId, status: { $ne: "cancelled" } }).select("amount").lean(),
  ]);
  const totalCreditWash = creditEntries.reduce((sum, entry) => sum + washEntryTotal(entry), 0);
  const totalPaid = payments.reduce((sum, payment) => sum + payment.amount, 0);
  return Number(openingBalance || 0) + totalCreditWash - totalPaid;
}
