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

  /**
   * Computes active tracked credit limit usage after subtracting repayments
   * (allocated directly to tracked credit washes, plus any unallocated receipts
   * remaining after settling pre-system opening balance and untracked legacy dues).
   * Calling with just `(entries)` returns gross tracked credit usage.
   */
  export function calculateTrackedCreditUsage(entries, payments = [], openingBalance = 0) {
    const nonCancelled = entries.filter((entry) => entry.status !== "cancelled");
    const trackedEntries = nonCancelled.filter((entry) => entry.creditSnapshot?.usageTracked === true);
    const grossTracked = trackedEntries.reduce((sum, entry) => sum + washEntryTotal(entry), 0);

    const activePayments = (payments || []).filter((p) => p.status !== "cancelled");
    if (activePayments.length === 0) return grossTracked;

    const trackedIds = new Set(trackedEntries.map((e) => String(e._id || "")).filter(Boolean));
    const legacyEntries = nonCancelled.filter((entry) => entry.creditSnapshot?.usageTracked !== true);
    const legacyIds = new Set(legacyEntries.map((e) => String(e._id || "")).filter(Boolean));
    const legacyDue = legacyEntries.reduce((sum, entry) => sum + washEntryTotal(entry), 0);
    const openingDue = Math.max(0, Number(openingBalance) || 0);

    let allocatedToTracked = 0;
    let allocatedToLegacy = 0;
    let unallocatedTotal = 0;

    for (const payment of activePayments) {
      const allocations = payment.allocations || [];
      let paymentAllocatedSum = 0;
      for (const allocation of allocations) {
        const amt = Number(allocation.amount) || 0;
        paymentAllocatedSum += amt;
        const entryId = String(allocation.washEntryId || "");
        if (trackedIds.has(entryId)) allocatedToTracked += amt;
        else if (legacyIds.has(entryId)) allocatedToLegacy += amt;
      }
      const unalloc = payment.unallocatedAmount !== undefined
        ? Number(payment.unallocatedAmount) || 0
        : Math.max(0, (Number(payment.amount) || 0) - paymentAllocatedSum);
      unallocatedTotal += unalloc;
    }

    const untrackedRemaining = Math.max(0, openingDue + Math.max(0, legacyDue - allocatedToLegacy));
    const unallocatedAppliedToTracked = Math.max(0, unallocatedTotal - untrackedRemaining);
    return Math.max(0, grossTracked - allocatedToTracked - unallocatedAppliedToTracked);
  }

  /**
   * Unpaid tracked credit washes consuming the customer's credit limit.
   * Payments received in Customer Ledger automatically restore available limit.
   */
    export async function getCustomerCreditUsed(customerId, openingBalance = 0) {
      const [entries, payments] = await Promise.all([
        WashEntry.find({
          customerId,
          paymentType: "credit",
          status: { $ne: "cancelled" },
        })
          .select("_id savedRate totalAmount status creditSnapshot.usageTracked")
          .lean(),
        LedgerPayment.find({ customerId, status: { $ne: "cancelled" } })
          .select("amount allocations unallocatedAmount status")
          .lean(),
      ]);
      return calculateTrackedCreditUsage(entries, payments, openingBalance);
    }

    /**
     * Resolves exact paid vs outstanding amounts for each credit wash entry:
     * applies explicit bill allocations first, then consumes any unallocated
     * payment receipts against pre-system opening dues first and remaining
     * credit wash entries in chronological (FIFO) order.
     */
    export function resolveCreditEntriesWithPayments({ openingBalance = 0, entries = [], payments = [] }) {
      const nonCancelledEntries = entries.filter((entry) => entry.status !== "cancelled");
      const activePayments = (payments || []).filter((p) => p.status !== "cancelled");

      const directAllocatedByEntry = new Map();
      let unallocatedPool = 0;

      for (const payment of activePayments) {
        const allocations = payment.allocations || [];
        let allocatedSum = 0;
        for (const allocation of allocations) {
          const amt = Number(allocation.amount) || 0;
          if (amt <= 0) continue;
          allocatedSum += amt;
          const entryId = String(allocation.washEntryId || "");
          if (entryId) {
            directAllocatedByEntry.set(entryId, (directAllocatedByEntry.get(entryId) || 0) + amt);
          }
        }
        const unalloc = payment.unallocatedAmount !== undefined
          ? Math.max(0, Number(payment.unallocatedAmount) || 0)
          : Math.max(0, (Number(payment.amount) || 0) - allocatedSum);
        unallocatedPool += unalloc;
      }

      const openingDue = Math.max(0, Number(openingBalance) || 0);
      let fifoRemaining = Math.max(0, unallocatedPool - openingDue);

      const orderedEntries = nonCancelledEntries
        .map((entry, index) => ({
          entry,
          index,
          time: entry.entryDate ? new Date(entry.entryDate).getTime() : 0,
        }))
        .sort((a, b) => (a.time - b.time) || (a.index - b.index));

      const statusByEntryId = new Map();
      for (const { entry } of orderedEntries) {
        const id = String(entry._id || "");
        const totalAmount = washEntryTotal(entry);
        const directAllocated = Math.min(totalAmount, directAllocatedByEntry.get(id) || 0);
        const afterDirect = Math.max(0, totalAmount - directAllocated);
        const fifoAllocated = fifoRemaining > 0 && afterDirect > 0
          ? Math.min(afterDirect, fifoRemaining)
          : 0;
        fifoRemaining = Math.max(0, fifoRemaining - fifoAllocated);
        const allocatedAmount = Math.min(totalAmount, directAllocated + fifoAllocated);
        const outstanding = Math.max(0, totalAmount - allocatedAmount);
        statusByEntryId.set(id, {
          totalAmount,
          directAllocated,
          fifoAllocated,
          allocatedAmount,
          outstanding,
        });
      }

      return statusByEntryId;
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
