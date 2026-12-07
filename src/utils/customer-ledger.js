import { washEntryTotal } from "./wash-billing.js";

export function findDuplicatePaymentAllocationId(allocations) {
  const seen = new Set();
  for (const allocation of allocations) {
    const entryId = String(allocation?.washEntryId ?? "");
    if (seen.has(entryId)) return entryId;
    seen.add(entryId);
  }
  return null;
}

export function buildCustomerLedgerLines({
  openingBalance = 0,
  openingDate,
  creditEntries = [],
  immediateEntries = [],
  payments = [],
}) {
  const events = [
    ...creditEntries.map((entry) => ({
      date: entry.entryDate,
      type: "Wash Charge",
      reference: entry.entryNumber,
      debit: washEntryTotal(entry),
      credit: 0,
      ...(entry._id ? { washEntryId: String(entry._id) } : {}),
    })),
    ...payments.flatMap((payment) => {
      const method = String(payment.paymentMethod || "").toLowerCase();
      const bankAccount = payment.bankAccountId && typeof payment.bankAccountId === "object"
        ? payment.bankAccountId
        : undefined;
      const bankLabel = [bankAccount?.bankName, bankAccount?.accountName]
        .filter(Boolean)
        .join(" - ");
      const methodLabel = method === "cash"
        ? "Cash"
        : method === "upi"
          ? `UPI${bankLabel ? ` - ${bankLabel}` : ""}`
          : method === "bank"
            ? `Bank${bankLabel ? ` - ${bankLabel}` : ""}`
            : "Payment";
      const paymentEvent = {
        date: payment.paymentDate,
        type: `Payment (${methodLabel})`,
        reference: payment.receiptNumber,
        debit: 0,
        credit: Number(payment.amount) || 0,
      };
      if (payment.status !== "cancelled") {
        return [{ ...paymentEvent, paymentId: String(payment._id) }];
      }
      return [
        paymentEvent,
        {
          date: payment.updatedAt || payment.paymentDate,
          type: `Payment Reversal (${methodLabel})`,
          reference: `${payment.receiptNumber} - Cancelled`,
          debit: Number(payment.amount) || 0,
          credit: 0,
        },
      ];
    }),
    ...immediateEntries.map((entry) => ({
      date: entry.entryDate,
      type: "Immediate Wash (Paid at Counter)",
      reference: entry.entryNumber,
      debit: washEntryTotal(entry),
      credit: washEntryTotal(entry),
      ...(entry._id ? { washEntryId: String(entry._id) } : {}),
    })),
  ];
  const opening = Number(openingBalance);
  const timeline = [
    {
      date: openingDate,
      type: "Opening Balance",
      reference: "Opening",
      debit: Number.isFinite(opening) ? Math.max(opening, 0) : 0,
      credit: Number.isFinite(opening) ? Math.max(-opening, 0) : 0,
      balanceChange: Number.isFinite(opening) ? opening : 0,
    },
    ...events.map((event) => ({
      ...event,
      balanceChange: event.debit - event.credit,
    })),
  ].map((event, index) => {
    const time = new Date(event.date).getTime();
    return { ...event, time: Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY, index };
  }).sort((a, b) => a.time - b.time || a.index - b.index);

  let balance = 0;
  const lines = [];
  for (const { balanceChange, time, index, ...event } of timeline) {
    balance += balanceChange;
    lines.push({ ...event, balance });
  }

  return { lines, balance };
}
