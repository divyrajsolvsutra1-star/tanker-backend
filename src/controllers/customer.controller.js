import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { WashType } from "../models/wash-type.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { Journal } from "../models/accounting.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { ensureDefaultAccounts } from "../config/seed-defaults.js";
import { postJournal } from "../utils/post-journal.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Records a customer's pre-system opening balance in the books so the Trial
 * Balance reflects it: a positive balance is money the customer owes, so it
 * debits Receivable (1101) and credits Opening Balance Equity (3001); a
 * negative balance (advance held) is the reverse. `amount` for an edit is the
 * delta between the old and new opening balance.
 */
async function postCustomerOpening(customer, amount, userId, isAdjustment = false) {
  if (!amount) return;
  await ensureDefaultAccounts();
  const abs = Math.abs(amount);
  const lines =
    amount > 0
      ? [{ accountCode: "1101", debit: abs }, { accountCode: "3001", credit: abs }]
      : [{ accountCode: "3001", debit: abs }, { accountCode: "1101", credit: abs }];
  await postJournal({
    voucherType: isAdjustment ? "adjustment" : "journal",
    lines,
    narration: `${isAdjustment ? "Opening balance adjustment" : "Opening balance"} for ${customer.name}`,
    referenceType: "CustomerOpening",
    referenceId: customer._id,
    userId,
  });
}

function normalizeCustomerCreditTerms(data, fallbackPaymentTerms) {
  const paymentTerms = data.paymentTerms ?? fallbackPaymentTerms ?? "immediate";
  if (paymentTerms === "immediate") {
    return { ...data, paymentTerms, creditLimit: 0, creditPeriod: 0 };
  }
  if (paymentTerms === "15_days" || paymentTerms === "30_days") {
    return { ...data, paymentTerms, creditPeriod: 0 };
  }
  return { ...data, paymentTerms };
}

export async function createCustomer(req, res, next) {
  try {
    const rawData = { ...(req.body ?? {}) };
    delete rawData.billingMode;
    const customerData = normalizeCustomerCreditTerms(rawData);
    const gstNumber = String(customerData.gstNumber || "").trim().toUpperCase();
    const item = await Customer.create({
      ...customerData,
      gstNumber,
      createdBy: req.auth?._id,
    });
    await AuditLog.create({
      userId: req.auth?._id,
      action: "create",
      entityType: "Customer",
      entityId: item._id,
      changes: item.toObject(),
      ipAddress: req.ip,
    });
    await postCustomerOpening(item, Number(item.openingBalance) || 0, req.auth?._id);
    res.status(201).json({ item });
  } catch (error) {
    if (error?.code === 11000) return next(httpError(409, "A duplicate record already exists."));
    next(error);
  }
}

export async function updateCustomer(req, res, next) {
  try {
    const before = await Customer.findById(req.params.id).lean();
    if (!before) throw httpError(404, "Customer not found.");
    const rawData = { ...(req.body ?? {}) };
    delete rawData.billingMode;
    const effectiveTerms = rawData.paymentTerms ?? before.paymentTerms ?? "immediate";
    if (effectiveTerms === "immediate" && Number(rawData.creditLimit) > 0 && rawData.paymentTerms === undefined) {
      throw httpError(409, "Cannot set a credit limit while payment terms are Immediate. Change Payment Terms to credit days first.");
    }
    const customerData = normalizeCustomerCreditTerms(rawData, before.paymentTerms);
    const gstNumber = String(customerData.gstNumber ?? before.gstNumber ?? "").trim().toUpperCase();
    const item = await Customer.findByIdAndUpdate(req.params.id, {
      ...customerData,
      gstNumber,
    }, {
      new: true,
      runValidators: true,
    });
    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "Customer",
      entityId: item._id,
      changes: { before, after: item.toObject() },
      ipAddress: req.ip,
    });
    // Only the change in opening balance is posted, as a balancing adjustment.
    const delta = (Number(item.openingBalance) || 0) - (Number(before.openingBalance) || 0);
    if (delta !== 0) await postCustomerOpening(item, delta, req.auth?._id, true);
    res.json({ item });
  } catch (error) {
    next(error);
  }
}

/**
 * Deletes a customer and the opening-balance journal(s) that reference it, so
 * no orphan receivable is left in the books. Transactional customers are still
 * blocked by the generic reference checks before this runs.
 */
export async function removeCustomer(req, res, next) {
  try {
    const item = await Customer.findById(req.params.id);
    if (!item) throw httpError(404, "Customer not found.");

    // Block deletion while transactional records still reference the customer.
    const [vehicles, rates, washEntries, payments, adjustments] = await Promise.all([
      Vehicle.countDocuments({ customerId: item._id }),
      WashType.countDocuments({ "rates.customerId": item._id }),
      WashEntry.countDocuments({ customerId: item._id }),
      LedgerPayment.countDocuments({ customerId: item._id }),
      AdjustmentPayment.countDocuments({ customerId: item._id }),
    ]);
    const blocking = [
      vehicles && `vehicles (${vehicles})`,
      rates && `wash-type rates (${rates})`,
      washEntries && `wash entries (${washEntries})`,
      payments && `ledger payments (${payments})`,
      adjustments && `adjustment payments (${adjustments})`,
    ].filter(Boolean);
    if (blocking.length > 0) {
      throw httpError(409, `Cannot delete this Customer; it is referenced by ${blocking.join(", ")}. Remove those records first.`);
    }

    // No transactions remain, so remove its opening-balance journal too.
    await Journal.deleteMany({ referenceType: "CustomerOpening", referenceId: item._id });
    await Customer.deleteOne({ _id: item._id });
    await AuditLog.create({
      userId: req.auth?._id,
      action: "delete",
      entityType: "Customer",
      entityId: item._id,
      changes: item.toObject(),
      ipAddress: req.ip,
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}
