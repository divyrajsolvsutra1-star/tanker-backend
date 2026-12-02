import mongoose from "mongoose";
import { WashArea } from "../models/wash-area.model.js";
import { WashType } from "../models/wash-type.model.js";
import { AuditLog } from "../models/audit-log.model.js";

function httpError(status, message, field) {
  const error = new Error(message);
  error.status = status;
  if (field) error.field = field;
  return error;
}

/**
 * Validates the wash types being attached to an area: they must exist, and
 * none may already belong to another bay. One service in two bays would
 * make a booking's queue ambiguous.
 */
async function resolveWashTypeIds(rawIds, excludeAreaId) {
  if (rawIds === undefined) return undefined;
  if (!Array.isArray(rawIds)) {
    throw httpError(400, "Wash services must be sent as a list.", "washTypeIds");
  }

  const ids = [...new Set(rawIds.map((id) => String(id)))];
  if (ids.some((id) => !mongoose.isValidObjectId(id))) {
    throw httpError(400, "One or more selected wash services are invalid.", "washTypeIds");
  }
  if (ids.length === 0) return [];

  const found = await WashType.find({ _id: { $in: ids } }).select("_id name").lean();
  if (found.length !== ids.length) {
    throw httpError(400, "One or more selected wash services no longer exist.", "washTypeIds");
  }

  const clash = await WashArea.findOne({
    washTypeIds: { $in: ids },
    ...(excludeAreaId ? { _id: { $ne: excludeAreaId } } : {}),
  })
    .select("name washTypeIds")
    .lean();

  if (clash) {
    const takenId = clash.washTypeIds.map(String).find((id) => ids.includes(id));
    const takenName = found.find((type) => String(type._id) === takenId)?.name || "A wash service";
    throw httpError(
      409,
      `'${takenName}' is already handled by wash area '${clash.name}'. Remove it there first.`,
      "washTypeIds",
    );
  }

  return ids;
}

export async function listWashAreas(req, res, next) {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.search) {
      const escaped = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: escaped, $options: "i" } },
        { code: { $regex: escaped, $options: "i" } },
        { description: { $regex: escaped, $options: "i" } },
      ];
    }

    const [items, total] = await Promise.all([
      WashArea.find(filter)
        .populate("washTypeIds", "name durationMinutes baseRate active")
        .sort({ name: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      WashArea.countDocuments(filter),
    ]);

    res.json({ items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    next(error);
  }
}

export async function getWashArea(req, res, next) {
  try {
    const item = await WashArea.findById(req.params.id)
      .populate("washTypeIds", "name durationMinutes baseRate active")
      .lean();
    if (!item) throw httpError(404, "Wash area not found.");
    res.json({ item });
  } catch (error) {
    next(error);
  }
}

export async function createWashArea(req, res, next) {
  try {
    const body = req.body ?? {};
    const name = String(body.name || "").trim();
    if (!name) throw httpError(400, "Wash area name is required.", "name");

    const washTypeIds = (await resolveWashTypeIds(body.washTypeIds)) ?? [];

    const item = await WashArea.create({
      name,
      code: body.code ? String(body.code).trim().toUpperCase() : undefined,
      description: body.description ? String(body.description).trim() : undefined,
      washTypeIds,
      status: body.status === "inactive" ? "inactive" : "active",
      createdBy: req.auth?._id,
    });

    await AuditLog.create({
      userId: req.auth?._id,
      action: "create",
      entityType: "WashArea",
      entityId: item._id,
      changes: item.toObject(),
      ipAddress: req.ip,
    });

    await item.populate("washTypeIds", "name durationMinutes baseRate active");
    res.status(201).json({ item });
  } catch (error) {
    if (error?.code === 11000) {
      return next(httpError(409, "A wash area with this name already exists.", "name"));
    }
    next(error);
  }
}

export async function updateWashArea(req, res, next) {
  try {
    const before = await WashArea.findById(req.params.id).lean();
    if (!before) throw httpError(404, "Wash area not found.");

    const body = req.body ?? {};
    const update = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) throw httpError(400, "Wash area name is required.", "name");
      update.name = name;
    }
    if (body.code !== undefined) update.code = String(body.code).trim().toUpperCase();
    if (body.description !== undefined) update.description = String(body.description).trim();
    if (body.status !== undefined) update.status = body.status === "inactive" ? "inactive" : "active";

    const washTypeIds = await resolveWashTypeIds(body.washTypeIds, before._id);
    if (washTypeIds !== undefined) update.washTypeIds = washTypeIds;

    const item = await WashArea.findByIdAndUpdate(before._id, update, {
      new: true,
      runValidators: true,
    }).populate("washTypeIds", "name durationMinutes baseRate active");

    await AuditLog.create({
      userId: req.auth?._id,
      action: "update",
      entityType: "WashArea",
      entityId: item._id,
      changes: { before, after: item.toObject() },
      ipAddress: req.ip,
    });

    res.json({ item });
  } catch (error) {
    if (error?.code === 11000) {
      return next(httpError(409, "A wash area with this name already exists.", "name"));
    }
    next(error);
  }
}
