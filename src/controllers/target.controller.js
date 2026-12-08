import { MonthlyTarget } from "../models/monthly-target.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { Expense } from "../models/expense.model.js";
import { AuditLog } from "../models/audit-log.model.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function monthWindow(month) {
  const [year, m] = month.split("-").map(Number);
  return {
    start: new Date(year, m - 1, 1, 0, 0, 0, 0),
    end: new Date(year, m, 0, 23, 59, 59, 999),
  };
}

function resolveMonth(value) {
  if (!value) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  }
  if (!MONTH_PATTERN.test(value)) throw httpError(400, "Month must be in YYYY-MM format.");
  return value;
}

/**
 * Target vs achievement for one month. Revenue counts every non-cancelled wash
 * billed in the month (cash and credit); collection counts money actually
 * received, which is why the two differ.
 */
export async function getMonthlyTarget(req, res, next) {
  try {
    const month = resolveMonth(req.query.month);
    const { start, end } = monthWindow(month);
    const window = { $gte: start, $lte: end };

    const [target, washAgg, washCount, collectionAgg, expenseAgg] = await Promise.all([
      MonthlyTarget.findOne({ month }).lean(),
      WashEntry.aggregate([
        { $match: { entryDate: window, status: { $ne: "cancelled" } } },
        { $group: { _id: null, total: { $sum: "$savedRate" } } },
      ]),
      WashEntry.countDocuments({ entryDate: window, status: { $ne: "cancelled" } }),
      LedgerPayment.aggregate([
        { $match: { status: { $ne: "cancelled" }, paymentDate: window } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      Expense.aggregate([
        { $match: { status: "active", expenseDate: window } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
    ]);

    // Immediate washes are collected at the counter, so they count as collection.
    const immediateAgg = await WashEntry.aggregate([
      { $match: { entryDate: window, status: { $ne: "cancelled" }, paymentType: "immediate" } },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$totalAmount", "$savedRate"] } } } },
    ]);

    const revenueAchieved = washAgg[0]?.total || 0;
    const collectionAchieved = (collectionAgg[0]?.total || 0) + (immediateAgg[0]?.total || 0);
    const expenses = expenseAgg[0]?.total || 0;

    const pct = (achieved, goal) => (goal > 0 ? Math.round((achieved / goal) * 1000) / 10 : null);

    res.json({
      month,
      hasTarget: Boolean(target),
      targets: {
        revenue: target?.revenueTarget || 0,
        washes: target?.washesTarget || 0,
        collection: target?.collectionTarget || 0,
      },
      note: target?.note || "",
      achieved: {
        revenue: revenueAchieved,
        washes: washCount,
        collection: collectionAchieved,
      },
      percent: {
        revenue: pct(revenueAchieved, target?.revenueTarget || 0),
        washes: pct(washCount, target?.washesTarget || 0),
        collection: pct(collectionAchieved, target?.collectionTarget || 0),
      },
      expenses,
      netProfit: revenueAchieved - expenses,
    });
  } catch (error) {
    next(error);
  }
}

/** Creates or replaces the target for a month. */
export async function saveMonthlyTarget(req, res, next) {
  try {
    const body = req.body ?? {};
    const month = resolveMonth(body.month);

    const numbers = {
      revenueTarget: Number(body.revenueTarget) || 0,
      washesTarget: Number(body.washesTarget) || 0,
      collectionTarget: Number(body.collectionTarget) || 0,
    };
    for (const [key, value] of Object.entries(numbers)) {
      if (!Number.isFinite(value) || value < 0) {
        throw httpError(400, `${key} must be zero or a positive number.`);
      }
    }
    if (numbers.revenueTarget === 0 && numbers.washesTarget === 0 && numbers.collectionTarget === 0) {
      throw httpError(400, "Set at least one target above zero.");
    }

    const item = await MonthlyTarget.findOneAndUpdate(
      { month },
      {
        $set: { ...numbers, note: body.note?.trim() || "", updatedBy: req.auth?._id },
        $setOnInsert: { month, createdBy: req.auth?._id },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, runValidators: true },
    );

    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "MonthlyTarget",
      entityId: item._id,
      changes: item.toObject(),
      ipAddress: req.ip,
    });

    res.status(201).json({ item });
  } catch (error) {
    next(error);
  }
}

export async function deleteMonthlyTarget(req, res, next) {
  try {
    const month = resolveMonth(req.params.month);
    const removed = await MonthlyTarget.findOneAndDelete({ month });
    if (!removed) throw httpError(404, "No target set for this month.");
    await AuditLog.create({
      userId: req.auth?._id,
      action: "delete",
      entityType: "MonthlyTarget",
      entityId: removed._id,
      changes: removed.toObject(),
      ipAddress: req.ip,
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}
