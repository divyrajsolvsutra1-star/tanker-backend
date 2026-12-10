import { washEntryTotal } from "./wash-billing.js";

function relationLabel(relation, field) {
  return relation && typeof relation === "object"
    ? String(relation[field] || "")
    : "";
}

export function findDuplicatePaymentAllocationId(allocations) {
  const seen = new Set();
  for (const allocation of allocations) {
    const entryId = String(allocation?.washEntryId ?? "");
    if (seen.has(entryId)) return entryId;
    seen.add(entryId);
  }
  return null;
}

function roundCurrency(amount) {
  return Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
}

function buildWashTaxFields(entry) {
  const totalAmount = washEntryTotal(entry);
  const rawSaved = Number(entry?.savedRate);
  const rawGst = Number(entry?.gstAmount);
  const washAmount = Number.isFinite(rawSaved) && rawSaved >= 0
    ? roundCurrency(rawSaved)
    : roundCurrency(Math.max(0, totalAmount - (Number.isFinite(rawGst) && rawGst > 0 ? rawGst : 0)));
  const inferredGst = entry?.billingMode === "gst" || (totalAmount > washAmount)
    ? roundCurrency(Math.max(0, totalAmount - washAmount))
    : 0;
  const gstAmount = Number.isFinite(rawGst) && rawGst > 0
    ? roundCurrency(rawGst)
    : inferredGst;
  const isGst = entry?.billingMode === "gst" || gstAmount > 0;
  return {
    billingMode: isGst ? "gst" : "non_gst",
    washAmount,
    gstRate: Number(entry?.gstRate) || 0,
    gstAmount,
    cgstAmount: Number(entry?.cgstAmount) || 0,
    sgstAmount: Number(entry?.sgstAmount) || 0,
    igstAmount: Number(entry?.igstAmount) || 0,
    totalAmount,
  };
}

export function buildCustomerLedgerLines({
  openingBalance = 0,
  openingDate,
  creditEntries = [],
  immediateEntries = [],
  payments = [],
  adjustments = [],
}) {
  const creditEntriesById = new Map(
    creditEntries.filter((entry) => entry._id).map((entry) => [String(entry._id), entry]),
  );
  const events = [
    ...creditEntries.map((entry) => {
      const tax = buildWashTaxFields(entry);
      return {
        date: entry.entryDate,
        type: "Wash Charge",
        reference: entry.entryNumber,
        debit: tax.totalAmount,
        credit: 0,
        ...tax,
        vehicleNumber: relationLabel(entry.vehicleId, "vehicleNumber"),
        washTypeName: relationLabel(entry.washTypeId, "name"),
        ...(entry._id ? { washEntryId: String(entry._id) } : {}),
      };
    }),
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
        allocationDetails: payment.status === "cancelled"
          ? []
          : (payment.allocations || []).map((allocation) => {
            const entry = creditEntriesById.get(String(allocation.washEntryId));
            return {
              entryNumber: entry?.entryNumber || "",
              vehicleNumber: relationLabel(entry?.vehicleId, "vehicleNumber"),
              amount: Number(allocation.amount) || 0,
            };
          }),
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
    ...(adjustments || []).flatMap((adj) => {
      if (adj.category !== "customer") return [];
      const amount = Number(adj.amount) || 0;
      const isCredit = adj.direction === "credit";
      const modeLabel =
        adj.settlementMode && adj.settlementMode !== "account"
          ? adj.settlementMode.toUpperCase()
          : "Account";
      const label = isCredit
        ? `Adjustment Credit (${modeLabel})`
        : `Adjustment Debit (${modeLabel})`;
      const baseEvent = {
        date: adj.adjustmentDate,
        type: label,
        reference: adj.adjustmentNumber,
        debit: isCredit ? 0 : amount,
        credit: isCredit ? amount : 0,
        reason: adj.reason,
        allocationDetails:
          adj.status === "cancelled" || !isCredit
            ? []
            : (adj.allocations || []).map((allocation) => {
              const entry = creditEntriesById.get(String(allocation.washEntryId));
              return {
                entryNumber: entry?.entryNumber || "",
                vehicleNumber: relationLabel(entry?.vehicleId, "vehicleNumber"),
                amount: Number(allocation.amount) || 0,
              };
            }),
      };
      if (adj.status !== "cancelled") {
        return [{ ...baseEvent, adjustmentId: String(adj._id) }];
      }
      return [
        baseEvent,
        {
          date: adj.cancelledAt || adj.updatedAt || adj.adjustmentDate,
          type: `Adjustment Reversal (${modeLabel})`,
          reference: `${adj.adjustmentNumber} - Cancelled`,
          debit: baseEvent.credit,
          credit: baseEvent.debit,
          reason: adj.cancelReason || adj.reason,
        },
      ];
    }),
    ...immediateEntries.map((entry) => {
      const tax = buildWashTaxFields(entry);
      return {
        date: entry.entryDate,
        type: "Immediate Wash (Paid at Counter)",
        reference: entry.entryNumber,
        debit: 0,
        credit: 0,
        settled: tax.totalAmount,
        ...tax,
        vehicleNumber: relationLabel(entry.vehicleId, "vehicleNumber"),
        washTypeName: relationLabel(entry.washTypeId, "name"),
        ...(entry._id ? { washEntryId: String(entry._id) } : {}),
      };
    }),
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
