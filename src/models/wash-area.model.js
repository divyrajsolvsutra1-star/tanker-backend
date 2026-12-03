import mongoose from "mongoose";

/**
 * A physical washing bay with its own queue. A service may run in multiple
 * areas; each booking is assigned to one specific area's queue.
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
