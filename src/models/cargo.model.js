import mongoose from "mongoose";

const cargoSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 150 },
  category: { type: String, required: true, trim: true, maxlength: 100 },
  description: { type: String, trim: true, maxlength: 500 },
  status: { type: String, enum: ["active", "inactive"], default: "active" },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

cargoSchema.index({ name: 1 }, { unique: true });

export const Cargo = mongoose.models.Cargo ?? mongoose.model("Cargo", cargoSchema);
