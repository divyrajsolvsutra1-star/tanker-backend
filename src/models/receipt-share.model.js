import mongoose from "mongoose";

/**
 * A receipt PDF parked just long enough for the WhatsApp gateway to fetch it.
 *
 * The gateway prefers pulling the file from a public URL over an inline
 * base64 payload, so a share stores the PDF here, hands the gateway a link
 * carrying an unguessable token, and MongoDB's TTL monitor removes the row
 * once `expiresAt` passes. Nothing here is a system of record - the slip can
 * always be regenerated from the wash entry.
 */
const receiptShareSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true, index: true },
    washEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "WashEntry", required: true },
    filename: { type: String, required: true, maxlength: 200 },
    mimetype: { type: String, default: "application/pdf" },
    data: { type: Buffer, required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

receiptShareSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ReceiptShare =
  mongoose.models.ReceiptShare ?? mongoose.model("ReceiptShare", receiptShareSchema);
