import mongoose from "mongoose";

/**
 * A business target for one calendar month. One document per month; achievement
 * is computed live from wash entries, payments and expenses rather than stored.
 */
const monthlyTargetSchema = new mongoose.Schema(
  {
    // "YYYY-MM"
    month: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    revenueTarget: { type: Number, default: 0, min: 0 },
    washesTarget: { type: Number, default: 0, min: 0 },
    collectionTarget: { type: Number, default: 0, min: 0 },
    note: { type: String, trim: true, maxlength: 300 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

monthlyTargetSchema.index({ month: 1 }, { unique: true });

export const MonthlyTarget =
  mongoose.models.MonthlyTarget ?? mongoose.model("MonthlyTarget", monthlyTargetSchema);
