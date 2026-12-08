import { Account, Journal } from "../models/accounting.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { ensureDefaultAccounts } from "../config/seed-defaults.js";
import { syncMissingBankOpeningJournals } from "./bank-account.controller.js";
import { nextSequentialCode } from "../utils/sequence.js";

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

export function buildReversalLines(lines = []) {
  return lines.map((line) => ({
    accountId: line.accountId,
    debit: line.credit,
    credit: line.debit,
    description: `Reversal: ${line.description || ""}`.trim(),
  }));
}

const VOUCHER_PREFIX = { receipt: "RCV", payment: "PAY", contra: "CON", journal: "JV", expense: "EXP", adjustment: "ADJ" };

export async function listAccounts(req, res, next) {
  try {
    await ensureDefaultAccounts();
    await syncMissingBankOpeningJournals();
    const filter = {};
    if (req.query.type) filter.type = req.query.type;
    if (req.query.active !== undefined) filter.active = req.query.active === "true";
    const accounts = await Account.find(filter).sort({ code: 1 }).lean();
    res.json({ items: accounts });
  } catch (error) { next(error); }
}

export async function createAccount(req, res, next) {
  try {
    const body = req.body ?? {};
    if (!body.code || !body.name || !body.type) throw httpError(400, "Account code, name and type are required.");
    if (!["asset", "liability", "equity", "income", "expense"].includes(body.type)) {
      throw httpError(400, "Account type must be asset, liability, equity, income or expense.");
    }
    const account = await Account.create({
      code: String(body.code).trim(),
      name: String(body.name).trim(),
      type: body.type,
      openingBalance: Number(body.openingBalance) || 0,
      active: body.active !== false,
    });
    await AuditLog.create({ userId: req.auth?._id, action: "create", entityType: "Account", entityId: account._id, changes: account.toObject(), ipAddress: req.ip });
    res.status(201).json({ item: account });
  } catch (error) {
    if (error?.code === 11000) return next(httpError(409, "An account with this code already exists."));
    next(error);
  }
}

export async function updateAccount(req, res, next) {
  try {
    const account = await Account.findById(req.params.id);
    if (!account) throw httpError(404, "Account not found.");
    const body = req.body ?? {};

    if (body.openingBalance !== undefined && Number(body.openingBalance) !== account.openingBalance) {
      const postedCount = await Journal.countDocuments({ "lines.accountId": account._id, status: "posted" });
      if (postedCount > 0) {
        throw httpError(400, "Opening balance cannot be changed once this account has posted entries.");
      }
      account.openingBalance = Number(body.openingBalance);
    }
    if (body.name !== undefined) account.name = String(body.name).trim();
    if (body.active !== undefined) account.active = body.active !== false;

    await account.save();
    await AuditLog.create({ userId: req.auth?._id, action: "update", entityType: "Account", entityId: account._id, changes: account.toObject(), ipAddress: req.ip });
    res.json({ item: account });
  } catch (error) { next(error); }
}

export async function removeAccount(req, res, next) {
  try {
    const account = await Account.findById(req.params.id);
    if (!account) throw httpError(404, "Account not found.");
    const postedCount = await Journal.countDocuments({ "lines.accountId": account._id });
    if (postedCount > 0) throw httpError(409, `Cannot delete this account; ${postedCount} journal entries reference it.`);
    await account.deleteOne();
    await AuditLog.create({ userId: req.auth?._id, action: "delete", entityType: "Account", entityId: account._id, changes: account.toObject(), ipAddress: req.ip });
    res.status(204).end();
  } catch (error) { next(error); }
}

export async function listJournals(req, res, next) {
  try {
    const filter = {};
    if (req.query.voucherType) filter.voucherType = req.query.voucherType;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.from || req.query.to) {
      filter.date = {};
      if (req.query.from) filter.date.$gte = new Date(`${req.query.from}T00:00:00.000Z`);
      if (req.query.to) filter.date.$lte = new Date(`${req.query.to}T23:59:59.999Z`);
    }
    const items = await Journal.find(filter)
      .populate("lines.accountId", "code name type")
      .populate("createdBy", "displayName")
      .sort({ date: -1 })
      .lean();
    res.json({
      items,
      totals: {
        count: items.length,
        debit: items.reduce((sum, j) => sum + j.lines.reduce((s, l) => s + (l.debit || 0), 0), 0),
        credit: items.reduce((sum, j) => sum + j.lines.reduce((s, l) => s + (l.credit || 0), 0), 0),
      },
    });
  } catch (error) { next(error); }
}

/** Manual voucher entry: Receipt, Payment, Contra, Journal, Expense or Adjustment. */
export async function createJournalVoucher(req, res, next) {
  try {
    await ensureDefaultAccounts();
    const body = req.body ?? {};
    const voucherType = body.voucherType;
    if (!VOUCHER_PREFIX[voucherType]) throw httpError(400, "A valid voucher type is required.");
    if (!Array.isArray(body.lines) || body.lines.length < 2) {
      throw httpError(400, "A voucher needs at least two lines.");
    }

    const lines = [];
    for (const line of body.lines) {
      const debit = Number(line.debit || 0);
      const credit = Number(line.credit || 0);
      if (debit < 0 || credit < 0) throw httpError(400, "Debit and credit amounts cannot be negative.");
      if (debit > 0 && credit > 0) throw httpError(400, "A single line cannot carry both a debit and a credit.");
      if (debit === 0 && credit === 0) throw httpError(400, "Every line needs a debit or a credit amount.");
      const account = await Account.findById(line.accountId);
      if (!account) throw httpError(400, "One or more selected accounts do not exist.");
      if (!account.active) throw httpError(400, `Account ${account.code} is inactive.`);
      lines.push({ accountId: account._id, debit, credit, description: line.description });
    }

    const totalDebit = lines.reduce((sum, l) => sum + l.debit, 0);
    const totalCredit = lines.reduce((sum, l) => sum + l.credit, 0);
    if (Math.abs(totalDebit - totalCredit) > 0.001) {
      throw httpError(400, `Voucher does not balance: debit ₹${totalDebit} vs credit ₹${totalCredit}.`);
    }

    const journal = await Journal.create({
      voucherNumber: await nextSequentialCode(Journal, "voucherNumber", `${VOUCHER_PREFIX[voucherType]}-${new Date().getFullYear()}`, 6),
      voucherType,
      date: body.date ? new Date(body.date) : new Date(),
      lines,
      narration: body.narration,
      referenceType: "Manual",
      status: "posted",
      createdBy: req.auth?._id,
    });
    await AuditLog.create({ userId: req.auth?._id, action: "create", entityType: "Journal", entityId: journal._id, changes: journal.toObject(), ipAddress: req.ip });
    res.status(201).json({ item: journal });
  } catch (error) { next(error); }
}

/** Posted vouchers are never edited or deleted - they are reversed. */
export async function reverseJournalVoucher(req, res, next) {
  try {
    const original = await Journal.findById(req.params.id);
    if (!original) throw httpError(404, "Voucher not found.");
    const existingReversal = await Journal.findOne({ reversalOf: original._id }).lean();
    if (original.status === "cancelled" || existingReversal) {
      throw httpError(409, "This voucher has already been reversed.");
    }
    if (original.reversalOf) {
      throw httpError(409, "A reversal voucher cannot be reversed again.");
    }

    const reversal = await Journal.create({
      voucherNumber: await nextSequentialCode(Journal, "voucherNumber", `ADJ-${new Date().getFullYear()}`, 6),
      voucherType: "adjustment",
      date: new Date(),
      lines: buildReversalLines(original.lines),
      narration: `Reversal of ${original.voucherNumber}${req.body?.reason ? ` - ${req.body.reason}` : ""}`,
      referenceType: original.referenceType,
      referenceId: original.referenceId,
      reversalOf: original._id,
      status: "posted",
      createdBy: req.auth?._id,
    });

    // Keep original status as "posted" so both entries stay in the books and net to zero.
    await AuditLog.create({ userId: req.auth?._id, action: "update", entityType: "Journal", entityId: original._id, changes: { reversedBy: reversal.voucherNumber, reason: req.body?.reason }, ipAddress: req.ip });

    res.status(201).json({ item: reversal });
  } catch (error) { next(error); }
}
