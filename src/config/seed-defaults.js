import { Account } from "../models/accounting.model.js";
import { WashType } from "../models/wash-type.model.js";
import { ExpenseCategory, DEFAULT_EXPENSE_CATEGORIES } from "../models/expense-category.model.js";

let accountsSeedCache = { key: null, seededAt: 0 };
let accountsSeedInFlight = null;

export function resetDefaultAccountsCache() {
  accountsSeedCache = { key: null, seededAt: 0 };
}

export async function ensureDefaultAccounts() {
  const connectionKey = `${Account.db?.id ?? "default"}:${Account.db?.name ?? ""}`;
  if (
    accountsSeedCache.key === connectionKey
    && Date.now() - accountsSeedCache.seededAt < 300_000
  ) {
    return;
  }
  if (accountsSeedInFlight) return accountsSeedInFlight;

  const seeds = [
    { code: "1001", name: "Cash", type: "asset" },
    { code: "1101", name: "Receivable", type: "asset" },
    { code: "1201", name: "Bank", type: "asset" },
    { code: "2001", name: "Accounts Payable", type: "liability" },
    { code: "2101", name: "GST Payable", type: "liability" },
    { code: "3001", name: "Owner Equity", type: "equity" },
    { code: "4001", name: "Wash Income", type: "income" },
    { code: "5001", name: "Operating Expenses", type: "expense" },
    { code: "5101", name: "Salary Expense", type: "expense" },
    { code: "6101", name: "Salary Advances", type: "asset" },
  ];

  accountsSeedInFlight = (async () => {
    const existing = await Account.find({
      code: { $in: seeds.map((s) => s.code) },
    })
      .select("code")
      .lean();
    const existingCodes = new Set(existing.map((doc) => doc.code));
    const missing = seeds.filter((s) => !existingCodes.has(s.code));

    if (missing.length > 0) {
      await Account.bulkWrite(
        missing.map((s) => ({
          updateOne: {
            filter: { code: s.code },
            update: { $setOnInsert: { ...s, openingBalance: 0, active: true } },
            upsert: true,
          },
        })),
        { ordered: false }
      );
    }

    accountsSeedCache = { key: connectionKey, seededAt: Date.now() };
  })().finally(() => {
    accountsSeedInFlight = null;
  });

  return accountsSeedInFlight;
}

export async function ensureDefaultWashTypes() {
  const standardTypes = [
    { name: "Normal Wash", description: "Standard exterior tanker body wash" },
    { name: "Detergent Wash", description: "Chemical detergent wash for greasy residue" },
    { name: "Uria Wash", description: "Specialized urea wash for chemical tankers" },
  ];

  for (const wt of standardTypes) {
    const existing = await WashType.findOne({ name: wt.name });
    if (!existing) {
      await WashType.create({ ...wt, active: true, rates: [] });
    }
  }
}

export async function ensureDefaultExpenseCategories() {
  for (const name of DEFAULT_EXPENSE_CATEGORIES) {
    const existing = await ExpenseCategory.findOne({ name });
    if (!existing) {
      await ExpenseCategory.create({
        name,
        description: `${name} operating expense`,
        status: "active",
      });
    }
  }
}

export async function initializeDefaults() {
  try {
    await ensureDefaultAccounts();
    await ensureDefaultWashTypes();
    await ensureDefaultExpenseCategories();
  } catch (err) {
    console.error("Warning: Could not initialize defaults:", err.message);
  }
}
