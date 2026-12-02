import mongoose from "mongoose";

/**
 * A physical washing bay. Each area runs its own queue, so a tanker booked for
 * a service handled in one area never waits behind a tanker in another area.
 * A wash type belongs to at most one area - that is what makes the area of a
 * booking unambiguous.
 */
const washAreaSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 100 },
  // Short label printed on the slip, e.g. "A1".
  code: { type: String, trim: true, uppercase: true, maxlength: 10 },
  description: { type: String, trim: true, maxlength: 300 },
  washTypeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "WashType" }],
  status: { type: String, enum: ["active", "inactive"], default: "active" },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

washAreaSchema.index({ name: 1 }, { unique: true });
washAreaSchema.index({ washTypeIds: 1 });

export const WashArea = mongoose.models.WashArea ?? mongoose.model("WashArea", washAreaSchema);
