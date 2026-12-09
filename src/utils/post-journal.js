import { Account, Journal } from "../models/accounting.model.js";
import { nextSequentialCode } from "./sequence.js";

const VOUCHER_PREFIX = {
  receipt: "RCV",
  payment: "PAY",
  contra: "CON",
  journal: "JV",
  expense: "EXP",
  adjustment: "ADJ",
};

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Posts a balanced double-entry journal from lines of
 * { accountCode, debit, credit, description }. Reused wherever an operation
 * needs to record itself in the books.
 */
export async function postJournal({
  voucherType = "journal",
  lines,
  narration,
  referenceType,
  referenceId,
  date,
  userId,
}) {
  const uniqueCodes = [...new Set(lines.map((line) => line.accountCode))];
  const accounts = await Account.find({ code: { $in: uniqueCodes } }).select("code _id").lean();
  const accountByCode = new Map(accounts.map((acc) => [acc.code, acc]));

  const populated = [];
  for (const line of lines) {
    const account = accountByCode.get(line.accountCode);
    if (!account) throw httpError(400, `Accounting account ${line.accountCode} is missing.`);
    populated.push({
      accountId: account._id,
      debit: Number(line.debit || 0),
      credit: Number(line.credit || 0),
      description: line.description,
    });
  }
  const debit = populated.reduce((sum, l) => sum + l.debit, 0);
  const credit = populated.reduce((sum, l) => sum + l.credit, 0);
  if (Math.abs(debit - credit) > 0.001) throw httpError(500, "Journal voucher must balance.");

  return Journal.create({
    voucherNumber: await nextSequentialCode(
      Journal,
      "voucherNumber",
      `${VOUCHER_PREFIX[voucherType] || "JV"}-${new Date().getFullYear()}`,
      6,
    ),
    voucherType,
    date: date || new Date(),
    lines: populated,
    narration,
    referenceType,
    referenceId,
    status: "posted",
    createdBy: userId,
  });
}
