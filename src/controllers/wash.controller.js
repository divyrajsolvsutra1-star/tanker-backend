import mongoose from "mongoose";
import { Customer } from "../models/customer.model.js";
import { Vehicle } from "../models/vehicle.model.js";
import { WashType } from "../models/wash-type.model.js";
import { WashArea } from "../models/wash-area.model.js";
import { Cargo } from "../models/cargo.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { Account, Journal } from "../models/accounting.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { Employee } from "../models/employee.model.js";
import { Settings } from "../models/settings.model.js";
import { ensureDefaultAccounts } from "../config/seed-defaults.js";
import { nextSequentialCode } from "../utils/sequence.js";
import { hasPermission, ownershipFilter } from "../middleware/auth.js";
import {
  calculateCustomerCreditPosition,
  getCustomerCreditUsed,
  getCustomerOutstanding,
} from "../utils/customer-outstanding.js";
import { calculateWashBilling, resolveWashEntryBillingMode } from "../utils/wash-billing.js";

const CREDIT_PERIOD_DAYS_BY_TERM = { immediate: 0, "15_days": 15, "30_days": 30, other: 0 };
const CERTIFICATE_CHECKLIST_LENGTH = 11;
const CERTIFICATE_ANSWER_VALUES = new Set(["", "yes", "no", "na"]);
const CERTIFICATE_VERIFIER_ROLES = new Set([
  "owner_admin",
  "admin",
  "manager",
  "washer",
  "washer_employee",
]);

function resolveDueDate(entryDate, customer) {
  const days = Number(customer.creditPeriod) > 0
    ? Number(customer.creditPeriod)
    : (CREDIT_PERIOD_DAYS_BY_TERM[customer.paymentTerms] ?? 0);
  if (!days) return null;
  const due = new Date(entryDate);
  due.setDate(due.getDate() + days);
  return due;
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

export function validateCertificateVerification(answers, verify) {
  if (!Array.isArray(answers) || answers.length !== CERTIFICATE_CHECKLIST_LENGTH) {
    throw httpError(400, "The certificate checklist must contain all 11 steps.");
  }
  if (answers.some((answer) => typeof answer !== "string" || !CERTIFICATE_ANSWER_VALUES.has(answer))) {
    throw httpError(400, "Each checklist step must be Yes, No, N/A, or unanswered.");
  }
  if (typeof verify !== "boolean") {
    throw httpError(400, "Choose whether to save progress or mark the certificate verified.");
  }
  if (verify && answers.some((answer) => !answer)) {
    throw httpError(400, "Answer every checklist step before verifying the certificate.");
  }
  return answers;
}

export function validateCertificateVerificationStatus(status, verify) {
  if (verify && !["completed", "delivered"].includes(status)) {
    throw httpError(409, "Complete the wash before verifying its cleaning certificate.");
  }
  if (!verify && !["washing", "completed", "delivered"].includes(status)) {
    throw httpError(409, "Start the wash before saving its certificate checklist.");
  }
}

export function validateDeliveryVerification(status, certificateVerification) {
  if (status === "delivered" && !certificateVerification?.verifiedAt) {
    throw httpError(
      409,
      "Verify the cleaning certificate before delivering this vehicle.",
    );
  }
}

export function planPaymentAdjustmentAfterWashEntryDelete(payment, washEntryId) {
  const removedAmount = payment.allocations
    .filter((allocation) => String(allocation.washEntryId) === String(washEntryId))
    .reduce((sum, allocation) => sum + allocation.amount, 0);
  const remainingAllocations = payment.allocations.filter(
    (allocation) => String(allocation.washEntryId) !== String(washEntryId),
  );
  const remainingAmount = Number((payment.amount - removedAmount).toFixed(2));
  const remainingAllocated = remainingAllocations.reduce(
    (sum, allocation) => sum + allocation.amount,
    0,
  );

  if (
    remainingAmount < 0 ||
    Math.abs(remainingAmount - remainingAllocated - Number(payment.unallocatedAmount || 0)) > 0.01
  ) {
    throw httpError(409, `Receipt ${payment.receiptNumber} has inconsistent allocations.`);
  }

  return {
    remainingAllocations,
    remainingAmount,
  };
}

/**
 * Minutes of work already queued in each bay, keyed by area id. Only booked
 * and washing entries count - everything else has left the bay.
 */
export function washAreaLoadMinutes(pendingEntries) {
  const load = new Map();
  for (const entry of pendingEntries) {
    const key = washAreaKey(entry);
    const minutes = Number(entry.washTypeId?.durationMinutes);
    const duration = Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
    load.set(key, (load.get(key) ?? 0) + duration);
  }
  return load;
}

/**
 * Of the bays that run this service, the one that frees up soonest. Ties go
 * to the first bay in the list, so the choice is stable.
 */
export function pickLeastBusyArea(areas, loadMinutes) {
  if (areas.length === 0) return null;
  return areas.reduce((best, area) => {
    const areaLoad = loadMinutes.get(String(area._id)) ?? 0;
    const bestLoad = loadMinutes.get(String(best._id)) ?? 0;
    return areaLoad < bestLoad ? area : best;
  }, areas[0]);
}

/**
 * Decides which bay runs this booking and what token it gets there today.
 * The operator's choice wins when they made one; otherwise the bay with the
 * least work queued is picked. A service mapped to no bay keeps using the
 * shared queue.
 */
async function resolveWashAreaAndToken(washTypeId, entryDate, requestedAreaId) {
  const areas = await WashArea.find({ washTypeIds: washTypeId, status: "active" })
    .select("_id name")
    .lean();

  let area = null;
  if (requestedAreaId) {
    area = areas.find((candidate) => String(candidate._id) === String(requestedAreaId)) ?? null;
    if (!area) {
      throw httpError(400, "The selected wash area does not run this wash service.");
    }
  } else if (areas.length === 1) {
    area = areas[0];
  } else if (areas.length > 1) {
    const pending = await WashEntry.find({
      status: { $in: ["booked", "washing"] },
      washAreaId: { $in: areas.map((candidate) => candidate._id) },
    })
      .select("washAreaId washTypeId")
      .populate("washTypeId", "durationMinutes")
      .lean();
    area = pickLeastBusyArea(areas, washAreaLoadMinutes(pending));
  }

  const dayStart = new Date(entryDate);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(entryDate);
  dayEnd.setHours(23, 59, 59, 999);

  // `washAreaId: null` also matches entries saved before areas existed.
  const bookedToday = await WashEntry.countDocuments({
    washAreaId: area?._id ?? null,
    entryDate: { $gte: dayStart, $lte: dayEnd },
  });

  return { washAreaId: area?._id ?? undefined, areaTokenNumber: bookedToday + 1 };
}

export async function nextEntryNumber() {
  const date = new Date();
  const datePrefix = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  const business = await Settings.findOne({ key: "business" }).select("value.invoiceNumberPrefix value.invoiceNumberStart").lean();
  const prefix = String(business?.value?.invoiceNumberPrefix || "TW").trim().toUpperCase();
  const startAt = Number(business?.value?.invoiceNumberStart) || 1;
  return nextSequentialCode(WashEntry, "entryNumber", `${prefix}-${datePrefix}`, 5, startAt);
}

function validateEntryNumber(value) {
  const entryNumber = String(value ?? "").trim().toUpperCase();
  if (!entryNumber || entryNumber.length > 40 || !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(entryNumber)) {
    throw httpError(400, "Invoice number must use letters, numbers, and hyphens only (maximum 40 characters).");
  }
  return entryNumber;
}

/** Id of the wash area an entry belongs to, populated or not. Entries booked
 *  before areas existed share one "unassigned" queue. */
export function washAreaKey(entry) {
  const area = entry?.washAreaId;
  if (!area) return "unassigned";
  return String(area._id ?? area);
}

/**
 * Estimates when each waiting tanker starts and is ready. Every wash area runs
 * its own bay, so a tanker queues only behind earlier tankers in the SAME
 * area - a normal wash never waits for a urea wash in another bay.
 */
export function estimateWashQueueEtas(entries, now = Date.now()) {
  const pending = entries
    .filter((entry) => entry.status === "booked" || entry.status === "washing")
    .sort((a, b) => new Date(a.entryDate).getTime() - new Date(b.entryDate).getTime());
  const estimates = {};
  // Per area: when its bay frees up, and how many tankers are queued so far.
  const bayFreeAt = new Map();
  const queued = new Map();

  for (const entry of pending) {
    const areaKey = washAreaKey(entry);
    const duration = Number(entry.washTypeId?.durationMinutes);
    const durationMinutes = Number.isFinite(duration) && duration > 0 ? duration : 30;
    const start = bayFreeAt.get(areaKey) ?? now;
    const ready = start + durationMinutes * 60_000;
    const position = (queued.get(areaKey) ?? 0) + 1;
    estimates[String(entry._id)] = { start, ready, position, areaKey };
    bayFreeAt.set(areaKey, ready);
    queued.set(areaKey, position);
  }

  return estimates;
}

export async function listWashEntries(req, res, next) {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const filter = { ...ownershipFilter(req.viewScope, req.auth) };
    for (const key of ["customerId", "vehicleId", "washTypeId", "status", "paymentType", "paymentMethod"]) {
      if (req.query[key]) filter[key] = req.query[key];
    }
    if (req.query.search) {
      filter.$or = [
        { entryNumber: { $regex: req.query.search, $options: "i" } },
        { driverName: { $regex: req.query.search, $options: "i" } },
        { driverMobileNumber: { $regex: req.query.search, $options: "i" } }
      ];
    }
    if (req.query.from || req.query.to) {
      filter.entryDate = {};
      if (req.query.from) filter.entryDate.$gte = new Date(`${req.query.from}T00:00:00.000Z`);
      if (req.query.to) filter.entryDate.$lte = new Date(`${req.query.to}T23:59:59.999Z`);
    }
    if (req.auth?.employeeId) {
      filter.employeeIds = req.auth.employeeId;
    } else if (req.query.employeeId) {
      filter.employeeIds = req.query.employeeId;
    }

    const washQuery = WashEntry.find(filter);
    if (req.auth?.employeeId) {
      washQuery
        .select("_id entryNumber customerId vehicleId washTypeId washAreaId areaTokenNumber employeeIds driverName cargoName certificateVerification status statusHistory entryDate")
        .populate("customerId", "name")
        .populate({
          path: "vehicleId",
          select: "vehicleNumber driverName driverMobileNumber make customerId",
          populate: { path: "customerId", select: "name customerType" },
        })
        .populate("washTypeId", "name durationMinutes")
        .populate("washAreaId", "name code")
        .populate("employeeIds", "name")
        .populate("certificateVerification.verifiedBy", "displayName");
    } else {
      washQuery
        .populate("customerId")
        .populate({
          path: "vehicleId",
          populate: { path: "customerId", select: "name customerType" },
        })
        .populate("washTypeId washAreaId employeeIds")
        .populate("certificateVerification.verifiedBy", "displayName");
    }

    const [items, total] = await Promise.all([
      washQuery.sort({ entryDate: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      WashEntry.countDocuments(filter)
    ]);
    let responseItems = items;
    if (req.auth?.employeeId) {
      const queueEntries = await WashEntry.find({
        status: { $in: ["booked", "washing"] },
      })
        .select("_id washTypeId washAreaId status entryDate")
        .populate("washTypeId", "durationMinutes")
        .sort({ entryDate: 1 })
        .lean();
      const queueEtas = estimateWashQueueEtas(queueEntries);
      responseItems = items.map((item) => ({
        ...item,
        queueEta: queueEtas[String(item._id)] ?? null,
      }));
    }
    res.json({ items: responseItems, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) { next(error); }
}

export async function createWashEntry(req, res, next) {
  try {
    await ensureDefaultAccounts();
    const body = req.body ?? {};
    if (!body.customerId || !body.washTypeId) throw httpError(400, "Customer and wash type are required.");
    if (body.cargoName !== undefined && typeof body.cargoName !== "string") {
      throw httpError(400, "Previous cargo must be text.");
    }
    const cargoName = String(body.cargoName ?? "").trim();
    if (cargoName.length > 150) {
      throw httpError(400, "Previous cargo cannot exceed 150 characters.");
    }
    if (body.cargoId && !mongoose.isValidObjectId(body.cargoId)) {
      throw httpError(400, "Selected previous cargo is invalid.");
    }
    const [customer, vehicle, washType, cargo] = await Promise.all([
      Customer.findById(body.customerId),
      Vehicle.findById(body.vehicleId),
      WashType.findById(body.washTypeId),
      body.cargoId ? Cargo.findById(body.cargoId) : null,
    ]);
    if (!customer) throw httpError(404, "Customer not found.");
    if (!vehicle) throw httpError(404, "Vehicle not found.");
    if (!washType || !washType.active) throw httpError(404, "Active wash type not found.");
    if (body.cargoId && (!cargo || cargo.status !== "active")) {
      throw httpError(400, "Selected previous cargo is not active.");
    }
    if (String(vehicle.customerId) !== String(customer._id)) throw httpError(400, "Vehicle does not belong to this customer.");
    const hasActiveWash = await WashEntry.exists({
      vehicleId: vehicle._id,
      status: { $in: ["booked", "washing", "completed"] },
    });
    if (hasActiveWash) {
      throw httpError(
        409,
        "This vehicle already has a wash entry in progress. It can be checked in again after delivery or cancellation.",
      );
    }

    const employeeIds = req.auth?.employeeId
      ? [String(req.auth.employeeId)]
      : Array.isArray(body.employeeIds)
        ? body.employeeIds
        : [];
    if (!employeeIds.length) {
      throw httpError(400, "Assign at least one washer before registering this wash entry.");
    }
    if (
      req.auth?.employeeId &&
      Array.isArray(body.employeeIds) &&
      body.employeeIds.some((id) => String(id) !== String(req.auth.employeeId))
    ) {
      throw httpError(403, "Employee accounts can only assign washes to themselves.");
    }
    if (employeeIds.length) {
      const employeeCount = await Employee.countDocuments({ _id: { $in: employeeIds }, status: "active" });
      if (employeeCount !== new Set(employeeIds.map(String)).size) {
        throw httpError(400, "One or more assigned employees are invalid or inactive.");
      }
    }

    const companyRate = washType.rates?.find((rate) => String(rate.customerId) === String(customer._id));
    // A rate is only "configured" when a company rate or a base rate exists.
    const rawConfiguredRate = companyRate?.amount ?? (washType.baseRate > 0 ? washType.baseRate : undefined);
    const configuredRate = rawConfiguredRate === undefined
      ? undefined
      : Math.round((Number(rawConfiguredRate) + Number.EPSILON) * 100) / 100;
    const hasConfiguredRate = configuredRate !== undefined;
    const requestedRate = body.savedRate !== undefined ? Number(body.savedRate) : Number(configuredRate ?? 0);
    if (!Number.isFinite(requestedRate) || requestedRate < 0) throw httpError(400, "A valid wash rate is required.");
    const savedRate = Math.round((requestedRate + Number.EPSILON) * 100) / 100;
    const billingMode = resolveWashEntryBillingMode(customer, body.billingMode);
    const businessSetting = billingMode === "gst"
      ? await Settings.findOne({ key: "business" }).select("value").lean()
      : null;
    const billing = calculateWashBilling({
      amount: savedRate,
      billingMode,
      gstRate: body.gstRate,
      customerGstNumber: customer.gstNumber,
      sellerGstNumber: businessSetting?.value?.gstNumber,
    });

    // Typing a price when none is configured is not an override - there is no
    // agreed rate to deviate from. An override is deviating from a rate that
    // the business has actually set up.
    const isOverride = hasConfiguredRate && Math.abs(savedRate - Number(configuredRate)) > 0.001;
    if (isOverride) {
      if (!(await hasPermission(req.auth, "washEntries", "approve"))) {
        throw httpError(403, "Only a Manager or Owner/Admin may override the configured wash rate.");
      }
      if (!body.rateModificationReason || !String(body.rateModificationReason).trim()) {
        throw httpError(400, "A reason is required when overriding the configured wash rate.");
      }
    }

    const paymentType = body.paymentType || "credit";
    let creditApprovalStatus = "not_required";
    let creditSnapshot;
    if (paymentType === "credit") {
      if (customer.paymentTerms === "immediate") {
        throw httpError(
          409,
          "Credit is disabled because this customer's payment terms are set to Immediate. Choose immediate payment or update Payment Terms.",
        );
      }
      const [outstandingBefore, creditUsedBefore] = await Promise.all([
        getCustomerOutstanding(customer._id, customer.openingBalance),
        getCustomerCreditUsed(customer._id, customer.openingBalance),
      ]);
      const position = calculateCustomerCreditPosition(
        customer.creditLimit,
        creditUsedBefore,
        billing.totalAmount,
      );
      if (position.creditLimit <= 0) {
        throw httpError(
          409,
          "A positive credit limit must be set for this customer before using credit. Choose immediate payment or set the limit in the customer credit panel.",
        );
      }
      if (position.exceedsLimit) {
        throw httpError(
          409,
          `Credit limit exceeded. ₹${position.remaining.toLocaleString("en-IN")} remains; use immediate payment or update the customer limit.`,
        );
      }
      creditSnapshot = {
        limit: position.creditLimit,
        outstandingAfter: outstandingBefore + billing.totalAmount,
        usedAfter: position.usedAfter,
        remainingAfter: position.remainingAfter,
        usageTracked: true,
      };
    }
    if (paymentType === "immediate" && !["cash", "upi", "bank", "cheque"].includes(body.paymentMethod)) throw httpError(400, "Immediate payment requires a payment method.");
    if (paymentType === "immediate" && ["bank", "upi", "cheque"].includes(body.paymentMethod) && !body.bankAccountId) {
      throw httpError(400, "A bank account is required for bank, UPI, or cheque payments.");
    }

    const entryNumber = body.entryNumber !== undefined && String(body.entryNumber).trim()
      ? validateEntryNumber(body.entryNumber)
      : await nextEntryNumber();
    if (await WashEntry.exists({ entryNumber })) {
      throw httpError(409, `Invoice number ${entryNumber} is already in use.`);
    }
    const entryDate = body.entryDate ? new Date(body.entryDate) : new Date();
    const { washAreaId, areaTokenNumber } = await resolveWashAreaAndToken(
      washType._id,
      entryDate,
      body.washAreaId,
    );
    const item = await WashEntry.create({
      entryNumber,
      customerId: customer._id,
      vehicleId: vehicle._id,
      washTypeId: washType._id,
      washAreaId,
      areaTokenNumber,
      cargoId: cargo?._id,
      cargoName: cargoName || cargo?.name || "",
      employeeIds,
      driverName: body.driverName ?? vehicle.driverName,
      driverMobileNumber: body.driverMobileNumber ?? vehicle.driverMobileNumber,
      savedRate,
      ...billing,
      rateModified: isOverride,
      rateModificationHistory: isOverride ? [{ amount: savedRate, modifiedBy: req.auth?._id, reason: body.rateModificationReason }] : [],
      paymentType,
      paymentMethod: paymentType === "immediate" ? body.paymentMethod : undefined,
      bankAccountId: body.bankAccountId,
      dueDate: paymentType === "credit" ? resolveDueDate(entryDate, customer) : null,
      creditApprovalStatus,
      creditSnapshot,
      status: "booked",
      statusHistory: [{ status: "booked", changedBy: req.auth?._id, changedAt: new Date(), note: "Entry created" }],
      entryDate,
      createdBy: req.auth?._id
    });

    await AuditLog.create({ userId: req.auth?._id, action: "create", entityType: "WashEntry", entityId: item._id, changes: item.toObject(), ipAddress: req.ip });

    const debitCode = paymentType === "immediate"
      ? (body.paymentMethod === "cash" ? "1001" : "1201")
      : "1101";
    const [debitAccount, creditAccount, gstPayableAccount] = await Promise.all([
      Account.findOne({ code: debitCode }),
      Account.findOne({ code: "4001" }),
      billing.gstAmount > 0 ? Account.findOne({ code: "2101" }) : null,
    ]);
    if (!debitAccount || !creditAccount) throw httpError(500, "Required accounting accounts are unavailable.");
    if (billing.gstAmount > 0 && !gstPayableAccount) {
      throw httpError(500, "GST payable account is unavailable.");
    }
    const voucherNumber = await nextSequentialCode(
      Journal,
      "voucherNumber",
      `JV-${new Date().getFullYear()}`,
      6,
    );
    await Journal.create({
      voucherNumber,
      voucherType: "journal",
      date: item.entryDate,
      lines: [
        { accountId: debitAccount._id, debit: billing.totalAmount, description: `Wash bill ${item.entryNumber}` },
        { accountId: creditAccount._id, credit: savedRate, description: `Wash income ${item.entryNumber}` },
        ...(billing.gstAmount > 0
          ? [{ accountId: gstPayableAccount._id, credit: billing.gstAmount, description: `GST payable ${item.entryNumber}` }]
          : []),
      ],
      narration: `Tanker wash ${item.entryNumber}`,
      referenceType: "WashEntry",
      referenceId: item._id,
      status: "posted",
      createdBy: req.auth?._id
    });
    if (paymentType === "immediate") {
      await CashBankTransaction.create({
        type: body.paymentMethod === "upi" ? "upi_in" : body.paymentMethod === "cash" ? "cash_in" : "bank_in",
        amount: billing.totalAmount,
        transactionDate: item.entryDate,
        description: `Immediate wash ${body.paymentMethod === "cheque" ? "cheque " : ""}receipt ${item.entryNumber}`,
        toAccountId: body.bankAccountId,
        referenceType: "WashEntry",
        referenceId: item._id,
        createdBy: req.auth?._id
      });
    }

    res.status(201).json({ item });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.entryNumber) {
      return next(httpError(409, `Invoice number ${error.keyValue?.entryNumber || ""} is already in use.`));
    }
    next(error);
  }
}

/**
 * Edits the operational details of a wash entry. Money and accounting are
 * deliberately NOT editable here: changing the rate, bill type or payment
 * type after a journal has been posted would desynchronise the books. Those
 * need a cancellation (which reverses the journal) and a fresh entry.
 */
export async function updateWashEntry(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw httpError(400, "Wash entry ID is invalid.");
    const item = await WashEntry.findOne({
      _id: req.params.id,
      ...(req.auth?.employeeId ? { employeeIds: req.auth.employeeId } : {}),
    });
    if (!item) throw httpError(404, "Wash entry not found.");
    if (item.status === "cancelled") throw httpError(409, "Cancelled wash entries cannot be edited.");

    const body = req.body ?? {};
    const locked = ["savedRate", "paymentType", "paymentMethod", "bankAccountId", "customerId", "washTypeId", "cargoId", "cargoName", "billingMode", "gstRate", "totalAmount"];
    const changedLockedField = locked.find(
      (field) => body[field] !== undefined && String(body[field]) !== String(item[field] ?? ""),
    );
    if (changedLockedField) {
      throw httpError(
        400,
        "Charge, billing, cargo, payment and customer details cannot be edited once the entry is posted. Cancel this entry and create a new one instead.",
      );
    }

    const before = item.toObject();

    if (body.entryNumber !== undefined) {
      const entryNumber = validateEntryNumber(body.entryNumber);
      if (await WashEntry.exists({ entryNumber, _id: { $ne: item._id } })) {
        throw httpError(409, `Invoice number ${entryNumber} is already in use.`);
      }
      item.entryNumber = entryNumber;
    }

    if (body.vehicleId !== undefined && String(body.vehicleId) !== String(item.vehicleId)) {
      const vehicle = await Vehicle.findById(body.vehicleId);
      if (!vehicle) throw httpError(404, "Vehicle not found.");
      if (String(vehicle.customerId) !== String(item.customerId)) {
        throw httpError(400, "Vehicle does not belong to this entry's customer.");
      }
      item.vehicleId = vehicle._id;
    }

    const assignedEmployeeIds = Array.isArray(body.employeeIds)
      ? [...new Set(body.employeeIds.map(String))]
      : (item.employeeIds || []).map(String);
    if (!assignedEmployeeIds.length) {
      throw httpError(400, "Assign at least one washer before saving this wash entry.");
    }
    if (Array.isArray(body.employeeIds)) {
      if (
        req.auth?.employeeId &&
        assignedEmployeeIds.some((employeeId) => employeeId !== String(req.auth.employeeId))
      ) {
        throw httpError(403, "Employee accounts can only assign washes to themselves.");
      }
      const employeeCount = await Employee.countDocuments({
        _id: { $in: assignedEmployeeIds },
        status: "active",
      });
      if (employeeCount !== assignedEmployeeIds.length) {
        throw httpError(400, "One or more assigned employees are invalid or inactive.");
      }
      item.employeeIds = assignedEmployeeIds;
    }

    if (body.driverName !== undefined) item.driverName = body.driverName;
    if (body.driverMobileNumber !== undefined) item.driverMobileNumber = body.driverMobileNumber;

    await item.save();
    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "WashEntry",
      entityId: item._id,
      changes: { before, after: item.toObject() },
      ipAddress: req.ip,
    });

    const populatedQuery = WashEntry.findById(item._id);
    if (req.auth?.employeeId) {
      populatedQuery
        .select("_id entryNumber customerId vehicleId washTypeId employeeIds driverName cargoName status statusHistory entryDate")
        .populate("customerId", "name")
        .populate("vehicleId", "vehicleNumber driverName")
        .populate("washTypeId", "name durationMinutes")
        .populate("employeeIds", "name");
    } else {
      populatedQuery.populate("customerId vehicleId washTypeId employeeIds");
    }
    const populated = await populatedQuery.lean();
    res.json({ item: populated });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.entryNumber) {
      return next(httpError(409, `Invoice number ${error.keyValue?.entryNumber || ""} is already in use.`));
    }
    next(error);
  }
}

export async function updateWashEntryCertificateVerification(req, res, next) {
  try {
    if (!CERTIFICATE_VERIFIER_ROLES.has(req.auth?.role)) {
      throw httpError(403, "Only Admin, Manager, or Washer accounts can verify cleaning certificates.");
    }

    const { answers, verify } = req.body ?? {};
    validateCertificateVerification(answers, verify);

    const item = await WashEntry.findOne({
      _id: req.params.id,
      ...(req.auth?.employeeId ? { employeeIds: req.auth.employeeId } : {}),
    });
    if (!item) throw httpError(404, "Wash entry not found.");
    if (item.status === "cancelled") {
      throw httpError(400, "A cancelled wash entry cannot have a verified cleaning certificate.");
    }
    validateCertificateVerificationStatus(item.status, verify);

    const previous = item.certificateVerification?.toObject?.() ?? item.certificateVerification ?? {};
    const previousAnswers = Array.isArray(previous.answers) ? previous.answers : [];
    const answersChanged =
      previousAnswers.length !== answers.length ||
      answers.some((answer, index) => answer !== previousAnswers[index]);
    const verifiedAt = verify
      ? new Date()
      : answersChanged
        ? undefined
        : previous.verifiedAt;
    const verifiedBy = verify
      ? req.auth?._id
      : answersChanged
        ? undefined
        : previous.verifiedBy;

    item.certificateVerification = { answers, verifiedAt, verifiedBy };
    await item.save();

    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "WashEntry",
      entityId: item._id,
      changes: {
        certificateVerification: {
          before: previous,
          after: item.certificateVerification.toObject(),
        },
      },
      ipAddress: req.ip,
    });

    const updatedItem = await WashEntry.findById(item._id)
      .populate("certificateVerification.verifiedBy", "displayName")
      .lean();
    res.json({ item: updatedItem });
  } catch (error) {
    next(error);
  }
}

export async function updateWashStatus(req, res, next) {
  try {
    const allowed = ["booked", "washing", "completed", "delivered", "cancelled"];
    const status = req.body?.status;
    if (!allowed.includes(status)) throw httpError(400, "Invalid wash status.");
    const item = await WashEntry.findOne({
      _id: req.params.id,
      ...(req.auth?.employeeId ? { employeeIds: req.auth.employeeId } : {}),
    });
    if (!item) throw httpError(404, "Wash entry not found.");
    if (status === "washing" && (!item.employeeIds || item.employeeIds.length === 0)) {
      throw httpError(409, "Assign at least one washer before starting this wash.");
    }
    if (
      req.auth?.employeeId &&
      !(
        (item.status === "booked" && status === "washing") ||
        (item.status === "washing" && status === "completed")
      )
    ) {
      throw httpError(403, "Washer accounts may only start or complete assigned washes.");
    }
    if (item.status === "cancelled") {
      throw httpError(409, "Cancelled wash entries cannot be updated.");
    }
    if (item.status === "delivered" && status !== "cancelled") {
      throw httpError(409, "Delivered wash entries cannot change status further.");
    }
    validateDeliveryVerification(status, item.certificateVerification);
    if (status === "cancelled") {
      const allocated = await LedgerPayment.aggregate([
        { $match: { status: { $ne: "cancelled" }, "allocations.washEntryId": item._id } },
        { $unwind: "$allocations" },
        { $match: { "allocations.washEntryId": item._id } },
        { $group: { _id: null, total: { $sum: "$allocations.amount" } } },
      ]);
      if ((allocated[0]?.total || 0) > 0) {
        throw httpError(409, "Cannot cancel a wash entry that already has payments allocated to it. Reverse the payment allocation first.");
      }
      const journals = await Journal.find({ referenceType: "WashEntry", referenceId: item._id });
      for (const journal of journals) {
        await Journal.create({
          voucherNumber: await nextSequentialCode(Journal, "voucherNumber", `JV-${new Date().getFullYear()}`, 6),
          voucherType: "journal",
          date: new Date(),
          lines: journal.lines.map((line) => ({ accountId: line.accountId, debit: line.credit, credit: line.debit, description: `Reversal: ${line.description}` })),
          narration: `Cancellation reversal for ${item.entryNumber}`,
          referenceType: "WashEntry",
          referenceId: item._id,
          status: "posted",
          createdBy: req.auth?._id,
        });
      }
      const transactions = await CashBankTransaction.find({ referenceType: "WashEntry", referenceId: item._id });
      const reverseType = { cash_in: "cash_out", bank_in: "bank_out", upi_in: "upi_out" };
      for (const tx of transactions) {
        await CashBankTransaction.create({
          type: reverseType[tx.type] || "cash_out",
          amount: tx.amount,
          transactionDate: new Date(),
          description: `Cancellation reversal for ${item.entryNumber}`,
          fromAccountId: tx.toAccountId,
          toAccountId: tx.fromAccountId,
          referenceType: "WashEntry",
          referenceId: item._id,
          reversalOf: tx._id,
          createdBy: req.auth?._id,
        });
      }
    }
    const previousStatus = item.status;
    item.status = status;
    if (status === "washing" && previousStatus !== "washing" && item.certificateVerification) {
      item.certificateVerification.verifiedAt = undefined;
      item.certificateVerification.verifiedBy = undefined;
    }
    item.statusHistory.push({ status, changedBy: req.auth?._id, changedAt: new Date(), note: req.body?.note });
    await item.save();
    await AuditLog.create({ userId: req.auth?._id, action: "status_update", entityType: "WashEntry", entityId: item._id, changes: { status, note: req.body?.note }, ipAddress: req.ip });
    if (req.auth?.employeeId) {
      const operationalItem = await WashEntry.findById(item._id)
        .select("_id entryNumber customerId vehicleId washTypeId employeeIds driverName cargoName status entryDate")
        .populate("customerId", "name")
        .populate("vehicleId", "vehicleNumber driverName")
        .populate("washTypeId", "name durationMinutes")
        .populate("employeeIds", "name")
        .lean();
      return res.json({ item: operationalItem });
    }
    res.json({ item });
  } catch (error) { next(error); }
}

export async function deleteWashEntry(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw httpError(400, "Wash entry ID is invalid.");
    }

    const item = await WashEntry.findOne({
      _id: req.params.id,
      ...(req.auth?.employeeId ? { employeeIds: req.auth.employeeId } : {}),
    });
    if (!item) throw httpError(404, "Wash entry not found.");

    const linkedPayments = await LedgerPayment.find({
      status: { $ne: "cancelled" },
      "allocations.washEntryId": item._id,
    });
    const paymentUpdates = linkedPayments.map((payment) => ({
      payment,
      ...planPaymentAdjustmentAfterWashEntryDelete(payment, item._id),
    }));

    const paymentIds = linkedPayments.map((payment) => payment._id);
    const [washJournals, washTransactions, paymentJournals, paymentTransactions] = await Promise.all([
      Journal.find({ referenceType: "WashEntry", referenceId: item._id }),
      CashBankTransaction.find({ referenceType: "WashEntry", referenceId: item._id }),
      Journal.find({ referenceType: "LedgerPayment", referenceId: { $in: paymentIds } }),
      CashBankTransaction.find({ referenceType: "LedgerPayment", referenceId: { $in: paymentIds } }),
    ]);
    await AuditLog.deleteMany({
      $or: [
        { entityType: "WashEntry", entityId: item._id },
        { entityType: "LedgerPayment", entityId: { $in: paymentIds } },
        { entityType: "Journal", entityId: { $in: [...washJournals, ...paymentJournals].map((record) => record._id) } },
        { entityType: "CashBankTransaction", entityId: { $in: [...washTransactions, ...paymentTransactions].map((record) => record._id) } },
      ],
    });

    for (const { payment, remainingAmount, remainingAllocations } of paymentUpdates) {
      if (remainingAmount <= 0) {
        await Journal.deleteMany({
          referenceType: "LedgerPayment",
          referenceId: payment._id,
        });
        await CashBankTransaction.deleteMany({
          referenceType: "LedgerPayment",
          referenceId: payment._id,
        });
        await payment.deleteOne();
      } else {
        const linkedJournals = paymentJournals.filter(
          (journal) => String(journal.referenceId) === String(payment._id),
        );
        for (const journal of linkedJournals) {
          const debitTotal = journal.lines.reduce((sum, line) => sum + line.debit, 0);
          const creditTotal = journal.lines.reduce((sum, line) => sum + line.credit, 0);
          journal.lines = journal.lines.map((line) => ({
            accountId: line.accountId,
            debit: debitTotal > 0
              ? Number((line.debit / debitTotal * remainingAmount).toFixed(2))
              : 0,
            credit: creditTotal > 0
              ? Number((line.credit / creditTotal * remainingAmount).toFixed(2))
              : 0,
            description: line.description,
          }));
          await journal.save();
        }
        await CashBankTransaction.updateMany(
          { referenceType: "LedgerPayment", referenceId: payment._id },
          { $set: { amount: remainingAmount } },
        );
        payment.amount = remainingAmount;
        payment.allocations = remainingAllocations;
        await payment.save();
      }
    }

    await Journal.deleteMany({ referenceType: "WashEntry", referenceId: item._id });
    await CashBankTransaction.deleteMany({ referenceType: "WashEntry", referenceId: item._id });
    await WashEntry.deleteOne({ _id: item._id });

    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
}
