import mongoose from "mongoose";
import { AdjustmentPayment } from "../models/adjustment-payment.model.js";
import { Customer } from "../models/customer.model.js";
import { Employee } from "../models/employee.model.js";
import { BankAccount } from "../models/bank-account.model.js";
import { Account, Journal } from "../models/accounting.model.js";
import { CashBankTransaction } from "../models/cash-bank-transaction.model.js";
import { SalaryTransaction } from "../models/salary.model.js";
import { AuditLog } from "../models/audit-log.model.js";
import { ensureDefaultAccounts } from "../config/seed-defaults.js";
import { hasPermission } from "../middleware/auth.js";
import { nextSequentialCode } from "../utils/sequence.js";
import { postJournal } from "../utils/post-journal.js";
import { validateCustomerBillAllocations } from "../utils/customer-outstanding.js";
import { summarizeEmployeeSalaryWithAdjustments } from "../utils/salary-adjustments.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function roundCurrency(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseDateBound(raw, endOfDay = false) {
  const value = String(raw || "").trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(
    isDateOnly
      ? `${value}${endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"}`
      : value,
  );
  if (Number.isNaN(date.getTime())) throw httpError(400, "Invalid date filter.");
  return date;
}

async function resolveAccountByIdOrCode(accountId, fallbackCode) {
  if (accountId) {
    if (!mongoose.isValidObjectId(accountId)) {
      throw httpError(400, "Selected accounting account ID is invalid.");
    }
    const acc = await Account.findById(accountId).lean();
    if (!acc) throw httpError(404, "Selected accounting account not found.");
    if (acc.active === false) {
      throw httpError(400, `Account ${acc.code} (${acc.name}) is inactive.`);
    }
    return acc;
  }
  const acc = await Account.findOne({ code: fallbackCode }).lean();
  if (!acc) throw httpError(400, `Accounting account ${fallbackCode} is missing.`);
  return acc;
}

async function validateBankAccountIfNeeded(settlementMode, bankAccountId) {
  if (settlementMode === "cash" || settlementMode === "account") return null;
  if (!bankAccountId || !mongoose.isValidObjectId(bankAccountId)) {
    throw httpError(400, "Valid bank account is required for bank or UPI adjustments.");
  }
  const bank = await BankAccount.findById(bankAccountId).lean();
  if (!bank) throw httpError(404, "Selected bank account not found.");
  return bank;
}

function cashBankTxType(settlementMode, isInflow) {
  if (settlementMode === "cash") return isInflow ? "cash_in" : "cash_out";
  if (settlementMode === "upi") return isInflow ? "upi_in" : "upi_out";
  return isInflow ? "bank_in" : "bank_out";
}

function populateAdjustmentQuery(query) {
  return query
    .populate("customerId", "name mobileNumber")
    .populate("employeeId", "name mobileNumber monthlySalary")
    .populate("bankAccountId", "bankName accountName")
    .populate("counterAccountId", "code name type")
    .populate("debitAccountId", "code name type")
    .populate("creditAccountId", "code name type")
    .populate("journalId", "voucherNumber voucherType date")
    .populate("allocations.washEntryId", "entryNumber")
    .populate("createdBy", "displayName")
    .populate("cancelledBy", "displayName");
}

export async function listAdjustmentPayments(req, res, next) {
  try {
    const filter = {};
    if (req.query.category && req.query.category !== "all") {
      filter.category = req.query.category;
    }
    if (req.query.direction && req.query.direction !== "all") {
      filter.direction = req.query.direction;
    }
    if (req.query.status && req.query.status !== "all") {
      filter.status = req.query.status;
    }
    if (req.query.customerId) filter.customerId = req.query.customerId;
    if (req.query.employeeId) filter.employeeId = req.query.employeeId;
    if (req.query.from || req.query.to) {
      filter.adjustmentDate = {};
      if (req.query.from) filter.adjustmentDate.$gte = parseDateBound(req.query.from, false);
      if (req.query.to) filter.adjustmentDate.$lte = parseDateBound(req.query.to, true);
    }

    const items = await populateAdjustmentQuery(
      AdjustmentPayment.find(filter).sort({ adjustmentDate: -1, createdAt: -1 }),
    ).lean();

    const active = items.filter((item) => item.status !== "cancelled");
    const sumFor = (cat, dir) =>
      active
        .filter((i) => i.category === cat && (!dir || i.direction === dir))
        .reduce((sum, i) => sum + (Number(i.amount) || 0), 0);

    res.json({
      items,
      summary: {
        totalActiveCount: active.length,
        totalCancelledCount: items.length - active.length,
        customerCreditTotal: sumFor("customer", "credit"),
        customerDebitTotal: sumFor("customer", "debit"),
        employeeAdditionTotal: sumFor("employee", "addition"),
        employeeDeductionTotal: sumFor("employee", "deduction"),
        cashBankIncreaseTotal: sumFor("cash_bank", "increase"),
        cashBankDecreaseTotal: sumFor("cash_bank", "decrease"),
        generalTotal: sumFor("general"),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getAdjustmentPayment(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw httpError(400, "Adjustment ID is invalid.");
    }
    const item = await populateAdjustmentQuery(
      AdjustmentPayment.findById(req.params.id),
    ).lean();
    if (!item) throw httpError(404, "Adjustment payment not found.");
    res.json({ item });
  } catch (error) {
    next(error);
  }
}

export async function createAdjustmentPayment(req, res, next) {
  try {
    await ensureDefaultAccounts();
    const body = req.body ?? {};
    const category = String(body.category || "").trim();
    const direction = String(body.direction || "").trim();
    const settlementMode = String(body.settlementMode || "account").trim();
    const amount = roundCurrency(body.amount);
    const reason = String(body.reason || "").trim();

    if (!["customer", "employee", "cash_bank", "general"].includes(category)) {
      throw httpError(400, "Valid adjustment category is required (customer, employee, cash_bank, general).");
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw httpError(400, "Adjustment amount must be greater than zero.");
    }
    if (!reason || reason.length < 2) {
      throw httpError(400, "Reason / narration is required.");
    }
    const adjustmentDate = body.adjustmentDate ? new Date(body.adjustmentDate) : new Date();
    if (Number.isNaN(adjustmentDate.getTime())) {
      throw httpError(400, "Adjustment date is invalid.");
    }

    if (body.idempotencyKey) {
      const existing = await populateAdjustmentQuery(
        AdjustmentPayment.findOne({ idempotencyKey: String(body.idempotencyKey) }),
      ).lean();
      if (existing?.status === "cancelled") {
        throw httpError(409, "This adjustment was cancelled; submit it as a new adjustment.");
      }
      if (existing) {
        return res.json({ item: existing });
      }
    }

    const adjustmentNumber = await nextSequentialCode(
      AdjustmentPayment,
      "adjustmentNumber",
      `ADJP-${new Date().getFullYear()}`,
      6,
    );

    const recordData = {
      adjustmentNumber,
      category,
      direction,
      amount,
      adjustmentDate,
      settlementMode,
      reason,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey).trim() : undefined,
      createdBy: req.auth?._id,
    };

    let journalSpec = null;
    let cashBankSpec = null;

    if (category === "customer") {
      if (!["credit", "debit"].includes(direction)) {
        throw httpError(400, "Customer adjustment direction must be credit or debit.");
      }
      if (!["account", "cash", "upi", "bank"].includes(settlementMode)) {
        throw httpError(400, "Customer adjustment settlement mode is invalid.");
      }
      if (!body.customerId || !mongoose.isValidObjectId(body.customerId)) {
        throw httpError(400, "Customer is required.");
      }
      const customer = await Customer.findById(body.customerId).lean();
      if (!customer || customer.status === "inactive") {
        throw httpError(404, "Active customer not found.");
      }
      recordData.customerId = customer._id;

      const allocations = direction === "credit" ? (body.allocations ?? []) : [];
      if (direction === "debit" && Array.isArray(body.allocations) && body.allocations.length > 0) {
        throw httpError(400, "Bill allocations are only supported for customer credit adjustments.");
      }
      if (direction === "credit") {
        const { unallocatedAmount } = await validateCustomerBillAllocations({
          customerId: customer._id,
          amount,
          allocations,
        });
        recordData.allocations = allocations;
        recordData.unallocatedAmount = unallocatedAmount;
      }

      const receivableAcc = await resolveAccountByIdOrCode(null, "1101");
      if (settlementMode === "account") {
        const defaultCounter = direction === "credit" ? "5001" : "4001";
        const counterAcc = await resolveAccountByIdOrCode(body.counterAccountId, defaultCounter);
        if (String(counterAcc._id) === String(receivableAcc._id)) {
          throw httpError(400, "Counter account cannot be Receivable (1101).");
        }
        recordData.counterAccountId = counterAcc._id;
        if (direction === "credit") {
          recordData.debitAccountId = counterAcc._id;
          recordData.creditAccountId = receivableAcc._id;
        } else {
          recordData.debitAccountId = receivableAcc._id;
          recordData.creditAccountId = counterAcc._id;
        }
        journalSpec = {
          referenceType: "AdjustmentPayment",
          lines: [
            {
              accountCode: direction === "credit" ? counterAcc.code : receivableAcc.code,
              debit: amount,
              description: `${adjustmentNumber} - ${customer.name}`,
            },
            {
              accountCode: direction === "credit" ? receivableAcc.code : counterAcc.code,
              credit: amount,
              description: `${adjustmentNumber} - ${customer.name}`,
            },
          ],
          narration: `Customer ${direction} adjustment ${adjustmentNumber} (${customer.name}): ${reason}`,
        };
      } else {
        if (!(await hasPermission(req.auth, "cashBank", "create"))) {
          throw httpError(403, "Cash & Bank create permission is required for cash/UPI/bank settlements.");
        }
        const bank = await validateBankAccountIfNeeded(settlementMode, body.bankAccountId);
        if (bank) recordData.bankAccountId = bank._id;
        const cashCode = settlementMode === "cash" ? "1001" : "1201";
        const cashAcc = await resolveAccountByIdOrCode(null, cashCode);
        if (direction === "credit") {
          recordData.debitAccountId = cashAcc._id;
          recordData.creditAccountId = receivableAcc._id;
        } else {
          recordData.debitAccountId = receivableAcc._id;
          recordData.creditAccountId = cashAcc._id;
        }
        journalSpec = {
          referenceType: "AdjustmentPayment",
          lines: [
            {
              accountCode: direction === "credit" ? cashAcc.code : receivableAcc.code,
              debit: amount,
              description: `${adjustmentNumber} - ${customer.name}`,
            },
            {
              accountCode: direction === "credit" ? receivableAcc.code : cashAcc.code,
              credit: amount,
              description: `${adjustmentNumber} - ${customer.name}`,
            },
          ],
          narration: `Customer ${direction} settlement ${adjustmentNumber} (${customer.name}): ${reason}`,
        };
        const isInflow = direction === "credit";
        cashBankSpec = {
          type: cashBankTxType(settlementMode, isInflow),
          amount,
          transactionDate: adjustmentDate,
          description: `Customer adjustment ${adjustmentNumber} (${customer.name}): ${reason}`,
          ...(isInflow ? { toAccountId: bank?._id } : { fromAccountId: bank?._id }),
        };
      }
    } else if (category === "employee") {
      if (!["addition", "deduction"].includes(direction)) {
        throw httpError(400, "Employee adjustment direction must be addition or deduction.");
      }
      if (!["account", "cash", "upi", "bank"].includes(settlementMode)) {
        throw httpError(400, "Employee adjustment settlement mode is invalid.");
      }
      if (!body.employeeId || !mongoose.isValidObjectId(body.employeeId)) {
        throw httpError(400, "Employee is required.");
      }
      const month = String(body.month || "").trim();
      if (!/^\d{4}-\d{2}$/.test(month)) {
        throw httpError(400, "Valid salary month (YYYY-MM) is required.");
      }
      const employee = await Employee.findById(body.employeeId).lean();
      if (!employee) throw httpError(404, "Employee not found.");

      recordData.employeeId = employee._id;
      recordData.month = month;

      const [monthTx, monthAdjs] = await Promise.all([
        SalaryTransaction.find({ employeeId: employee._id, month }).lean(),
        AdjustmentPayment.find({
          employeeId: employee._id,
          category: "employee",
          month,
          status: { $ne: "cancelled" },
        }).lean(),
      ]);
      const summary = summarizeEmployeeSalaryWithAdjustments(
        employee.monthlySalary,
        monthTx,
        monthAdjs,
      );

      if (settlementMode === "account") {
        if (direction === "deduction" && amount - summary.remaining > 0.01) {
          throw httpError(
            400,
            `Deduction exceeds remaining salary payable (₹${summary.remaining}) for ${month}.`,
          );
        }
        // Non-cash addition/deduction updates monthly salary register payable;
        // actual Salary Expense (5101) posts when salary is paid out so it is never double-counted.
      } else {
        if (!(await hasPermission(req.auth, "cashBank", "create"))) {
          throw httpError(403, "Cash & Bank create permission is required for cash/UPI/bank employee settlements.");
        }
        if (direction === "deduction" && amount - summary.advances > 0.01) {
          throw httpError(
            400,
            `Advance recovery exceeds outstanding advances (₹${summary.advances}) for ${month}.`,
          );
        }
        const bank = await validateBankAccountIfNeeded(settlementMode, body.bankAccountId);
        if (bank) recordData.bankAccountId = bank._id;
        const cashCode = settlementMode === "cash" ? "1001" : "1201";
        const cashAcc = await resolveAccountByIdOrCode(null, cashCode);
        const defaultCounter = direction === "addition" ? "5101" : "6101";
        const counterAcc = await resolveAccountByIdOrCode(body.counterAccountId, defaultCounter);
        if (String(counterAcc._id) === String(cashAcc._id)) {
          throw httpError(400, "Counter account cannot match the Cash/Bank settlement account.");
        }
        recordData.counterAccountId = counterAcc._id;

        const isCashInflow = direction === "deduction";
        if (isCashInflow) {
          recordData.debitAccountId = cashAcc._id;
          recordData.creditAccountId = counterAcc._id;
        } else {
          recordData.debitAccountId = counterAcc._id;
          recordData.creditAccountId = cashAcc._id;
        }
        journalSpec = {
          referenceType: "AdjustmentPayment",
          lines: [
            {
              accountCode: isCashInflow ? cashAcc.code : counterAcc.code,
              debit: amount,
              description: `${adjustmentNumber} - ${employee.name}`,
            },
            {
              accountCode: isCashInflow ? counterAcc.code : cashAcc.code,
              credit: amount,
              description: `${adjustmentNumber} - ${employee.name}`,
            },
          ],
          narration: `Employee ${direction} adjustment ${adjustmentNumber} (${employee.name}, ${month}): ${reason}`,
        };
        cashBankSpec = {
          type: cashBankTxType(settlementMode, isCashInflow),
          amount,
          transactionDate: adjustmentDate,
          description: `Employee adjustment ${adjustmentNumber} (${employee.name}): ${reason}`,
          ...(isCashInflow ? { toAccountId: bank?._id } : { fromAccountId: bank?._id }),
        };
      }
    } else if (category === "cash_bank") {
      if (!["increase", "decrease"].includes(direction)) {
        throw httpError(400, "Cash/Bank adjustment direction must be increase or decrease.");
      }
      if (!["cash", "upi", "bank"].includes(settlementMode)) {
        throw httpError(400, "Cash/Bank adjustment requires cash, upi, or bank mode.");
      }
      if (!(await hasPermission(req.auth, "cashBank", "create"))) {
        throw httpError(403, "Cash & Bank create permission is required for Cash/Bank adjustments.");
      }
      const bank = await validateBankAccountIfNeeded(settlementMode, body.bankAccountId);
      if (bank) recordData.bankAccountId = bank._id;

      const cashCode = settlementMode === "cash" ? "1001" : "1201";
      const cashAcc = await resolveAccountByIdOrCode(null, cashCode);
      const defaultCounter = direction === "increase" ? "4001" : "5001";
      const counterAcc = await resolveAccountByIdOrCode(body.counterAccountId, defaultCounter);
      if (String(counterAcc._id) === String(cashAcc._id)) {
        throw httpError(400, "Counter account must be different from the Cash/Bank control account.");
      }
      recordData.counterAccountId = counterAcc._id;

      const isInflow = direction === "increase";
      if (isInflow) {
        recordData.debitAccountId = cashAcc._id;
        recordData.creditAccountId = counterAcc._id;
      } else {
        recordData.debitAccountId = counterAcc._id;
        recordData.creditAccountId = cashAcc._id;
      }
      const targetLabel = bank
        ? `${bank.bankName} - ${bank.accountName}`
        : "Cash in Hand";
      journalSpec = {
        referenceType: "AdjustmentPayment",
        lines: [
          {
            accountCode: isInflow ? cashAcc.code : counterAcc.code,
            debit: amount,
            description: `${adjustmentNumber} - ${targetLabel}`,
          },
          {
            accountCode: isInflow ? counterAcc.code : cashAcc.code,
            credit: amount,
            description: `${adjustmentNumber} - ${targetLabel}`,
          },
        ],
        narration: `Cash/Bank ${direction} adjustment ${adjustmentNumber} (${targetLabel}): ${reason}`,
      };
      cashBankSpec = {
        type: cashBankTxType(settlementMode, isInflow),
        amount,
        transactionDate: adjustmentDate,
        description: `Balance adjustment ${adjustmentNumber} (${targetLabel}): ${reason}`,
        ...(isInflow ? { toAccountId: bank?._id } : { fromAccountId: bank?._id }),
      };
    } else if (category === "general") {
      if (direction !== "debit_credit") {
        throw httpError(400, "General adjustment direction must be debit_credit.");
      }
      recordData.settlementMode = "account";
      if (!body.debitAccountId || !body.creditAccountId) {
        throw httpError(400, "Both Debit Account and Credit Account are required.");
      }
      const [debitAcc, creditAcc] = await Promise.all([
        resolveAccountByIdOrCode(body.debitAccountId),
        resolveAccountByIdOrCode(body.creditAccountId),
      ]);
      if (String(debitAcc._id) === String(creditAcc._id)) {
        throw httpError(400, "Debit Account and Credit Account must be different.");
      }
      recordData.debitAccountId = debitAcc._id;
      recordData.creditAccountId = creditAcc._id;
      journalSpec = {
        // Distinct referenceType so Dashboard Cash in Hand includes general
        // Cash (1001) adjustments without double-counting CashBankTransaction rows.
        referenceType: "AdjustmentJournal",
        lines: [
          { accountCode: debitAcc.code, debit: amount, description: `${adjustmentNumber} - ${reason}` },
          { accountCode: creditAcc.code, credit: amount, description: `${adjustmentNumber} - ${reason}` },
        ],
        narration: `Account adjustment ${adjustmentNumber} (${debitAcc.name} / ${creditAcc.name}): ${reason}`,
      };
    }

    const adjustment = await AdjustmentPayment.create(recordData);

    let createdJournal = null;
    let createdCashTx = null;

    if (journalSpec) {
      createdJournal = await postJournal({
        voucherType: "adjustment",
        lines: journalSpec.lines,
        narration: journalSpec.narration,
        referenceType: journalSpec.referenceType,
        referenceId: adjustment._id,
        date: adjustmentDate,
        userId: req.auth?._id,
      });
      adjustment.journalId = createdJournal._id;
    }

    if (cashBankSpec) {
      createdCashTx = await CashBankTransaction.create({
        ...cashBankSpec,
        referenceType: "AdjustmentPayment",
        referenceId: adjustment._id,
        createdBy: req.auth?._id,
      });
      adjustment.cashBankTransactionId = createdCashTx._id;
    }

    if (createdJournal || createdCashTx) {
      await adjustment.save();
    }

    await AuditLog.create({
      userId: req.auth?._id,
      action: "create",
      entityType: "AdjustmentPayment",
      entityId: adjustment._id,
      changes: adjustment.toObject(),
      ipAddress: req.ip,
    });

    const populated = await populateAdjustmentQuery(
      AdjustmentPayment.findById(adjustment._id),
    ).lean();
    res.status(201).json({ item: populated });
  } catch (error) {
    next(error);
  }
}

export async function cancelAdjustmentPayment(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw httpError(400, "Adjustment ID is invalid.");
    }
    const adjustment = await AdjustmentPayment.findById(req.params.id);
    if (!adjustment) throw httpError(404, "Adjustment payment not found.");

            const journalFilter = adjustment.journalId
              ? {
                $or: [
                  { _id: adjustment.journalId },
                  { reversalOf: adjustment.journalId },
                  {
                    referenceType: { $in: ["AdjustmentPayment", "AdjustmentJournal"] },
                    referenceId: adjustment._id,
      },
          ],
    }
        : {
    referenceType: { $in: ["AdjustmentPayment", "AdjustmentJournal"] },
    referenceId: adjustment._id,
        };

      const cashTxFilter = adjustment.cashBankTransactionId
        ? {
          $or: [
            { _id: adjustment.cashBankTransactionId },
            { reversalOf: adjustment.cashBankTransactionId },
            { referenceType: "AdjustmentPayment", referenceId: adjustment._id },
          ],
        }
        : {
      referenceType: "AdjustmentPayment",
        referenceId: adjustment._id,
        };

    await Promise.all([
      Journal.deleteMany(journalFilter),
      CashBankTransaction.deleteMany(cashTxFilter),
      AuditLog.deleteMany({
        entityType: "AdjustmentPayment",
        entityId: adjustment._id,
      }),
    ]);

    await adjustment.deleteOne();
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}
