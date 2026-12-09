import { BankAccount } from "../models/bank-account.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { LedgerPayment } from "../models/ledger-payment.model.js";
import { SalaryTransaction } from "../models/salary.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import { Expense } from "../models/expense.model.js";
import { Account, Journal } from "../models/accounting.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { ensureDefaultAccounts } from "../config/seed-defaults.js";
import { postJournal } from "../utils/post-journal.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Records a bank account's opening balance in the books so the Bank control
 * account (1201), Trial Balance, Balance Sheet, and Bank Book reflect it:
 * positive opening debits Bank (1201) and credits Owner Equity (3001);
 * negative (overdraft) does the reverse. `amount` for an edit is the delta.
 */
async function postBankOpening(bankAccount, amount, userId, isAdjustment = false, date = undefined) {
  if (!amount) return;
  await ensureDefaultAccounts();
  const abs = Math.abs(amount);
  const lines =
    amount > 0
      ? [{ accountCode: "1201", debit: abs }, { accountCode: "3001", credit: abs }]
      : [{ accountCode: "3001", debit: abs }, { accountCode: "1201", credit: abs }];
  await postJournal({
    voucherType: isAdjustment ? "adjustment" : "journal",
    lines,
    narration: `${isAdjustment ? "Opening balance adjustment" : "Opening balance"} for ${bankAccount.bankName} - ${bankAccount.accountName}`,
    referenceType: "BankOpening",
    referenceId: bankAccount._id,
    date,
    userId,
  });
}

let syncInFlight = null;
let lastSyncedAt = 0;

export function invalidateBankOpeningSync() {
  lastSyncedAt = 0;
}

/**
 * Idempotent reconciliation helper for pre-existing bank accounts created before
 * BankOpening journals existed: posts missing opening-balance journals so COA
 * 1201 Bank matches BankAccount opening balances when 1201 has no manual opening.
 */
export async function syncMissingBankOpeningJournals() {
  if (Date.now() - lastSyncedAt < 60_000) return;
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    await ensureDefaultAccounts();
    const bankControl = await Account.findOne({ code: "1201" }).lean();
    if (!bankControl || Number(bankControl.openingBalance || 0) !== 0) {
      lastSyncedAt = Date.now();
      return;
    }

    const [accounts, openingJournals] = await Promise.all([
      BankAccount.find({ openingBalance: { $ne: 0 } }).lean(),
      Journal.find({ referenceType: "BankOpening", status: "posted" }).select("referenceId").lean(),
    ]);
    const existingIds = new Set(openingJournals.map((j) => String(j.referenceId)));

    for (const account of accounts) {
      if (existingIds.has(String(account._id))) continue;
      const opening = Number(account.openingBalance) || 0;
      if (!opening) continue;
      await postBankOpening(account, opening, account.createdBy, false, account.createdAt || new Date());
    }
    lastSyncedAt = Date.now();
  })().finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

export async function createBankAccount(req, res, next) {
  try {
    const body = { ...(req.body ?? {}) };
    const openingBalance = Number(body.openingBalance ?? 0);
    if (!Number.isFinite(openingBalance)) {
      throw httpError(400, "Opening balance must be a valid number.");
    }
    const item = await BankAccount.create({
      ...body,
      openingBalance,
      createdBy: req.auth?._id,
    });
    await Promise.all([
      AuditLog.create({
        userId: req.auth?._id,
        action: "create",
        entityType: "BankAccount",
        entityId: item._id,
        changes: item.toObject(),
        ipAddress: req.ip,
      }),
      postBankOpening(item, openingBalance, req.auth?._id),
    ]);
    invalidateBankOpeningSync();
    res.status(201).json({ item });
  } catch (error) {
    if (error?.code === 11000) return next(httpError(409, "A duplicate record already exists."));
    next(error);
  }
}

export async function updateBankAccount(req, res, next) {
  try {
    const before = await BankAccount.findById(req.params.id).lean();
    if (!before) throw httpError(404, "BankAccount not found.");
    const body = { ...(req.body ?? {}) };
    if (body.openingBalance !== undefined && !Number.isFinite(Number(body.openingBalance))) {
      throw httpError(400, "Opening balance must be a valid number.");
    }
    const item = await BankAccount.findByIdAndUpdate(
      req.params.id,
      body,
      { new: true, runValidators: true },
    );
    const delta = (Number(item.openingBalance) || 0) - (Number(before.openingBalance) || 0);
    await Promise.all([
      AuditLog.create({
        userId: req.auth?._id,
        action: "update",
        entityType: "BankAccount",
        entityId: item._id,
        changes: { before, after: item.toObject() },
        ipAddress: req.ip,
      }),
      delta !== 0 ? postBankOpening(item, delta, req.auth?._id, true) : Promise.resolve(),
    ]);
    if (delta !== 0) invalidateBankOpeningSync();
    res.json({ item });
  } catch (error) {
    next(error);
  }
}

export async function removeBankAccount(req, res, next) {
  try {
    const item = await BankAccount.findById(req.params.id);
    if (!item) throw httpError(404, "BankAccount not found.");

    const references = [
      { model: CashBankTransaction, field: "fromAccountId", label: "transfers from this account" },
      { model: CashBankTransaction, field: "toAccountId", label: "transfers to this account" },
      { model: LedgerPayment, field: "bankAccountId", label: "ledger payments" },
      { model: SalaryTransaction, field: "bankAccountId", label: "salary transactions" },
      { model: WashEntry, field: "bankAccountId", label: "wash entries" },
      { model: Expense, field: "accountId", label: "expenses" },
    ];
    const linked = await Promise.all(
      references.map(async ({ model, field, label }) => {
        const count = await model.countDocuments({ [field]: item._id });
        return count > 0 ? `${label} (${count})` : null;
      }),
    );
    const blocking = linked.filter(Boolean);
    if (blocking.length > 0) {
      throw httpError(
        409,
        `Cannot delete this BankAccount; it is referenced by ${blocking.join(", ")}. Remove those records first.`,
      );
    }

    await Promise.all([
      Journal.deleteMany({ referenceType: "BankOpening", referenceId: item._id }),
      BankAccount.deleteOne({ _id: item._id }),
      AuditLog.create({
        userId: req.auth?._id,
        action: "delete",
        entityType: "BankAccount",
        entityId: item._id,
        changes: item.toObject(),
        ipAddress: req.ip,
      }),
    ]);
    invalidateBankOpeningSync();
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}
