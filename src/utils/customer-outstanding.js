import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { washEntryTotal } from "./wash-billing.js";

/**
 * Separates active customer adjustments into credit notes/discounts (which settle
 * dues & credit washes just like payments) and debit notes/charges (which add to dues).
 */
export function summarizeCustomerAdjustments(adjustments = []) {
  const creditAdjustments = [];
  let debitTotal = 0;
  let creditTotal = 0;
  for (const adj of adjustments || []) {
    if (adj.status === "cancelled" || adj.category !== "customer") continue;
    const amt = Number(adj.amount) || 0;
    if (amt <= 0) continue;
    if (adj.direction === "debit") {
      debitTotal += amt;
    } else if (adj.direction === "credit") {
      creditTotal += amt;
      creditAdjustments.push(adj);
    }
  }
  return {
    creditAdjustments,
    debitTotal,
    creditTotal,
    netDebit: debitTotal - creditTotal,
  };
}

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
  export function calculateTrackedCreditUsage(entries, payments = [], openingBalance = 0, adjustments = []) {
    const nonCancelled = entries.filter((entry) => entry.status !== "cancelled");
    const trackedEntries = nonCancelled.filter((entry) => entry.creditSnapshot?.usageTracked === true);
    const grossTracked = trackedEntries.reduce((sum, entry) => sum + washEntryTotal(entry), 0);

    const { creditAdjustments } = summarizeCustomerAdjustments(adjustments);
    const activePayments = [
      ...(payments || []).filter((p) => p.status !== "cancelled"),
      ...creditAdjustments,
    ];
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
      const [entries, payments, adjustments] = await Promise.all([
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
      AdjustmentPayment.find({
        customerId,
        category: "customer",
        status: { $ne: "cancelled" },
      })
        .select("category direction amount allocations unallocatedAmount status")
        .lean(),
    ]);
    return calculateTrackedCreditUsage(entries, payments, openingBalance, adjustments);
  }

  /**
   * Resolves exact paid vs outstanding amounts for each credit wash entry:
   * applies explicit bill allocations first, then consumes any unallocated
   * payment receipts against pre-system opening dues first and remaining
   * credit wash entries in chronological (FIFO) order.
   */
    export function resolveCreditEntriesWithPayments({ openingBalance = 0, entries = [], payments = [], adjustments = [] }) {
      const nonCancelledEntries = entries.filter((entry) => entry.status !== "cancelled");
      const { creditAdjustments } = summarizeCustomerAdjustments(adjustments);
      const activePayments = [
        ...(payments || []).filter((p) => p.status !== "cancelled"),
        ...creditAdjustments,
      ];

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
      const [creditEntries, payments, adjustments] = await Promise.all([
        WashEntry.find({ customerId, paymentType: "credit", status: { $ne: "cancelled" } })
          .select("savedRate totalAmount")
          .lean(),
        LedgerPayment.find({ customerId, status: { $ne: "cancelled" } }).select("amount").lean(),
        AdjustmentPayment.find({ customerId, category: "customer", status: { $ne: "cancelled" } })
          .select("category direction amount status")
          .lean(),
      ]);
      const totalCreditWash = creditEntries.reduce((sum, entry) => sum + washEntryTotal(entry), 0);
      const totalPaid = payments.reduce((sum, payment) => sum + payment.amount, 0);
      const { netDebit } = summarizeCustomerAdjustments(adjustments);
      return Number(openingBalance || 0) + totalCreditWash + netDebit - totalPaid;
    }

    /**
     * Validates explicit wash-entry bill allocations against remaining unpaid
     * balances (counting both active LedgerPayments and active customer credit
     * adjustments so bills can never be over-allocated across both modules).
     */
    export async function validateCustomerBillAllocations({ customerId, amount, allocations = [] }) {
      if (!Array.isArray(allocations)) {
        throw Object.assign(new Error("Payment allocations must be a list."), { status: 400 });
      }
      const seen = new Set();
      for (const allocation of allocations) {
        const entryId = String(allocation?.washEntryId ?? "");
        if (seen.has(entryId)) {
          throw Object.assign(new Error("Allocate to each wash entry only once per entry."), { status: 400 });
        }
        seen.add(entryId);
      }

      let allocated = 0;
      if (allocations.length > 0) {
        const allocationIds = allocations.map((a) => a.washEntryId);
        const [entries, priorPayments, priorAdjustments] = await Promise.all([
          WashEntry.find({ _id: { $in: allocationIds }, customerId }).lean(),
          LedgerPayment.aggregate([
            { $match: { customerId, status: { $ne: "cancelled" }, "allocations.washEntryId": { $in: allocationIds } } },
            { $unwind: "$allocations" },
            { $match: { "allocations.washEntryId": { $in: allocationIds } } },
            { $group: { _id: "$allocations.washEntryId", total: { $sum: "$allocations.amount" } } },
          ]),
          AdjustmentPayment.aggregate([
            { $match: { customerId, category: "customer", direction: "credit", status: { $ne: "cancelled" }, "allocations.washEntryId": { $in: allocationIds } } },
            { $unwind: "$allocations" },
            { $match: { "allocations.washEntryId": { $in: allocationIds } } },
            { $group: { _id: "$allocations.washEntryId", total: { $sum: "$allocations.amount" } } },
          ]),
        ]);

        const entryById = new Map(entries.map((entry) => [String(entry._id), entry]));
        const allocatedByEntryId = new Map();
        for (const row of [...priorPayments, ...priorAdjustments]) {
          const key = String(row._id);
          allocatedByEntryId.set(key, (allocatedByEntryId.get(key) || 0) + Number(row.total || 0));
        }

        for (const allocation of allocations) {
          const entry = entryById.get(String(allocation.washEntryId));
          if (!entry || entry.status === "cancelled") {
            throw Object.assign(new Error("Allocation wash entry is invalid."), { status: 400 });
          }
          const allocAmt = Number(allocation.amount || 0);
          if (!Number.isFinite(allocAmt) || allocAmt <= 0) {
            throw Object.assign(new Error("Allocation amounts must be positive."), { status: 400 });
          }
          allocated += allocAmt;
          const previouslyAllocated = allocatedByEntryId.get(String(entry._id)) || 0;
          if (allocAmt - (washEntryTotal(entry) - previouslyAllocated) > 0.01) {
            throw Object.assign(new Error("Allocation exceeds the outstanding wash amount."), { status: 400 });
          }
        }
      }

      if (allocated - Number(amount) > 0.01) {
        throw Object.assign(new Error("Allocated amount cannot exceed adjustment amount."), { status: 400 });
      }
      return {
        allocated,
        unallocatedAmount: Math.max(0, Math.round((Number(amount) - allocated) * 100) / 100),
      };
    }
