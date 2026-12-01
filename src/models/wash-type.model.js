import mongoose from "mongoose";

const washTypeSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 100 },
  description: { type: String, trim: true, maxlength: 300 },
  active: { type: Boolean, default: true },
  baseRate: { type: Number, default: 0, min: 0 },
  // How long one wash of this type takes, used to estimate the bay queue.
  durationMinutes: { type: Number, default: 30, min: 1, max: 600 },
  rates: [{ customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer" }, amount: { type: Number, required: true, min: 0 }, updatedAt: { type: Date, default: Date.now }, updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" } }],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }
}, { timestamps: true });
washTypeSchema.index({ name: 1 }, { unique: true });
export const WashType = mongoose.models.WashType ?? mongoose.model("WashType", washTypeSchema);
