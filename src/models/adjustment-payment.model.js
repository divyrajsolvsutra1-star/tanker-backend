import mongoose from "mongoose";

const allocationSchema = new mongoose.Schema(
  {
    washEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WashEntry",
      required: true,
    },
    amount: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const adjustmentPaymentSchema = new mongoose.Schema(
  {
    recordKind: {
      type: String,
      default: "adjustment_payment",
      required: true,
      index: true,
    },
    key: { type: String, required: true, unique: true },
    adjustmentNumber: { type: String, required: true, index: true },
    category: {
      type: String,
      enum: ["customer", "employee", "cash_bank", "general"],
      required: true,
      index: true,
    },
    direction: {
      type: String,
      enum: [
        "credit",
        "debit",
        "addition",
        "deduction",
        "increase",
        "decrease",
        "debit_credit",
      ],
      required: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    adjustmentDate: { type: Date, required: true, default: Date.now, index: true },
    settlementMode: {
      type: String,
      enum: ["account", "cash", "upi", "bank"],
      default: "account",
      required: true,
    },
    reason: { type: String, required: true, trim: true, maxlength: 500 },

    // Customer target
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", index: true },
    allocations: [allocationSchema],
    unallocatedAmount: { type: Number, default: 0, min: 0 },

    // Employee / Salary target
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    month: { type: String, trim: true, match: /^\d{4}-\d{2}$/ },

    // Cash / Bank target (or refund/payout settlement account)
    bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "BankAccount" },

    // Accounting double-entry links
    counterAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    debitAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    creditAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    journalId: { type: mongoose.Schema.Types.ObjectId, ref: "Journal" },
    cashBankTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: "CashBankTransaction" },

    status: {
      type: String,
      enum: ["active", "cancelled"],
      default: "active",
      index: true,
    },
    idempotencyKey: { type: String, trim: true, index: true },
    cancelReason: { type: String, trim: true, maxlength: 500 },
    cancelledAt: { type: Date },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  // Stored inside the existing `settings` collection so Atlas free-tier
  // clusters near their collection quota never block adjustment saves.
  { timestamps: true, collection: "settings" },
);

adjustmentPaymentSchema.pre("validate", function syncAdjustmentKey() {
  if (this.adjustmentNumber) {
    this.key = this.adjustmentNumber;
  }
  this.recordKind = "adjustment_payment";
});

for (const op of ["find", "findOne", "countDocuments"]) {
  adjustmentPaymentSchema.pre(op, function scopeAdjustmentQueries() {
    this.where({ recordKind: "adjustment_payment" });
  });
}

adjustmentPaymentSchema.pre("aggregate", function scopeAdjustmentAgg() {
  this.pipeline().unshift({ $match: { recordKind: "adjustment_payment" } });
});

adjustmentPaymentSchema.index({ category: 1, status: 1, adjustmentDate: -1 });
adjustmentPaymentSchema.index({ employeeId: 1, month: 1, status: 1 });

export const AdjustmentPayment =
  mongoose.models.AdjustmentPayment ??
  mongoose.model("AdjustmentPayment", adjustmentPaymentSchema);
