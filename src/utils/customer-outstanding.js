import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { washEntryTotal } from "./wash-billing.js";

export function calculateCustomerCreditPosition(creditLimit, outstanding, additionalCharge = 0) {
  const limit = Number(creditLimit) || 0;
  const balance = Number(outstanding) || 0;
  const projectedBalance = balance + (Number(additionalCharge) || 0);
  const used = Math.max(0, balance);
  const usedAfter = Math.max(0, projectedBalance);
  return {
    creditLimit: limit,
    outstanding: balance,
    used,
    remaining: limit > 0 ? Math.max(0, limit - used) : null,
    projectedBalance,
    usedAfter,
    remainingAfter: limit > 0 ? Math.max(0, limit - usedAfter) : null,
    exceedsLimit: limit <= 0 || projectedBalance > limit,
  };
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
