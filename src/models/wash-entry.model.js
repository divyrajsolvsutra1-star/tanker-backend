import mongoose from "mongoose";
import { isValidMobile } from "../utils/validators.js";

const statusHistorySchema = new mongoose.Schema({
  status: { type: String, enum: ["booked","washing","completed","delivered","cancelled"], required: true },
  changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  changedAt: { type: Date, default: Date.now },
  note: { type: String, trim: true, maxlength: 500 }
}, { _id: true });

const certificateVerificationSchema = new mongoose.Schema({
  answers: {
    type: [{ type: String, enum: ["", "yes", "no", "na"] }],
    default: [],
  },
  verifiedAt: { type: Date },
  verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { _id: false });

const washEntrySchema = new mongoose.Schema({
  entryNumber: { type: String, required: true, unique: true, index: true },
  customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true },
  vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: "Vehicle", required: true },
  washTypeId: { type: mongoose.Schema.Types.ObjectId, ref: "WashType", required: true },
  cargoId: { type: mongoose.Schema.Types.ObjectId, ref: "Cargo" },
  cargoName: { type: String, trim: true, maxlength: 150, default: "" },
  // The bay that runs this wash, copied from the wash type at booking time so
  // the queue stays stable even if the area mapping is changed later.
  washAreaId: { type: mongoose.Schema.Types.ObjectId, ref: "WashArea" },
  // Token printed on the slip: the n-th tanker booked into that area today.
  areaTokenNumber: { type: Number, min: 1 },
  employeeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Employee" }],
  driverName: { type: String, trim: true, maxlength: 200 },
  driverMobileNumber: {
    type: String,
    trim: true,
    maxlength: 10,
    validate: { validator: isValidMobile, message: "Driver mobile number must be exactly 10 digits (starting 6-9)." },
  },
  savedRate: { type: Number, required: true, min: 0 },
  billingMode: { type: String, enum: ["gst", "non_gst"], default: "non_gst" },
  gstRate: { type: Number, min: 0, max: 100, default: 0 },
  cgstAmount: { type: Number, min: 0, default: 0 },
  sgstAmount: { type: Number, min: 0, default: 0 },
  igstAmount: { type: Number, min: 0, default: 0 },
  gstAmount: { type: Number, min: 0, default: 0 },
  totalAmount: { type: Number, min: 0 },
  customerGstNumber: { type: String, trim: true, uppercase: true, maxlength: 15, default: "" },
  sellerGstNumber: { type: String, trim: true, uppercase: true, maxlength: 15, default: "" },
  certificateVerification: { type: certificateVerificationSchema },
  rateModified: { type: Boolean, default: false },
  rateModificationHistory: [{ amount: Number, modifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, modifiedAt: { type: Date, default: Date.now }, reason: String }],
  paymentType: { type: String, enum: ["immediate","credit"], required: true },
  paymentMethod: { type: String, enum: ["cash","upi","bank","cheque"] },
  bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "BankAccount" },
  dueDate: { type: Date },
  status: { type: String, enum: ["booked","washing","completed","delivered","cancelled"], default: "booked" },
  statusHistory: [statusHistorySchema],
  creditApprovalStatus: { type: String, enum: ["not_required","pending","approved","rejected"], default: "not_required" },
  creditApprovedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  // Snapshot of the customer's credit position as of this entry, so a reprinted
  // slip always shows the limit and remaining credit that applied at the time.
  creditSnapshot: {
    limit: { type: Number },
    outstandingAfter: { type: Number },
    usedAfter: { type: Number },
    remainingAfter: { type: Number },
    usageTracked: { type: Boolean, default: false },
  },
  entryDate: { type: Date, default: Date.now },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }
}, { timestamps: true });
washEntrySchema.index({ customerId: 1, entryDate: -1 });
washEntrySchema.index({ vehicleId: 1, entryDate: -1 });
washEntrySchema.index({ status: 1, entryDate: -1 });
washEntrySchema.index({ washAreaId: 1, entryDate: -1 });
export const WashEntry = mongoose.models.WashEntry ?? mongoose.model("WashEntry", washEntrySchema);
