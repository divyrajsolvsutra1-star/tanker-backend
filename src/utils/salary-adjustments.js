/**
 * Summarizes active employee salary adjustments for a given month so the Salary
 * Register, Employee Salary Ledger, Salary Report, and Salary Payment validation
 * all share identical payable math.
 *
 * Rules:
 * - `addition` + `settlementMode === "account"`: bonus/allowance added to monthly payable (+remaining).
 * - `addition` + `settlementMode !== "account"`: instant cash/bank bonus paid outside base salary (doesn't reduce remaining base salary).
 * - `deduction` + `settlementMode === "account"`: fine/cut deducted from monthly payable (-remaining).
 * - `deduction` + `settlementMode !== "account"`: advance recovery paid back by employee via cash/bank (-net advances, +remaining).
 */
export function summarizeEmployeeSalaryWithAdjustments(
  monthlySalary,
  salaryTransactions = [],
  adjustments = [],
) {
  const baseSalary = Math.max(0, Number(monthlySalary) || 0);
  const grossAdvances = salaryTransactions
    .filter((t) => t.type === "advance")
    .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  const paid = salaryTransactions
    .filter((t) => t.type === "salary")
    .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  const alreadySettled = salaryTransactions
    .filter((t) => t.type === "salary")
    .reduce((sum, t) => sum + (Number(t.settledAdvanceAmount) || 0), 0);

  let payableAdditions = 0;
  let instantAdditions = 0;
  let deductions = 0;
  let advanceRecoveries = 0;

  for (const adj of adjustments || []) {
    if (adj.status === "cancelled" || adj.category !== "employee") continue;
    const amt = Number(adj.amount) || 0;
    if (amt <= 0) continue;
    const isNonCash = !adj.settlementMode || adj.settlementMode === "account";
    if (adj.direction === "addition") {
      if (isNonCash) payableAdditions += amt;
      else instantAdditions += amt;
    } else if (adj.direction === "deduction") {
      if (isNonCash) deductions += amt;
      else advanceRecoveries += amt;
    }
  }

  const netAdvances = Math.max(0, grossAdvances - advanceRecoveries);
  const netAdjustment = payableAdditions - deductions;
  const remaining = Math.max(
    0,
    baseSalary + payableAdditions - deductions - netAdvances - paid,
  );
  const unsettledAdvances = Math.max(0, netAdvances - alreadySettled);

  return {
    monthlySalary: baseSalary,
    advances: netAdvances,
    grossAdvances,
    advanceRecoveries,
    paid,
    additions: payableAdditions,
    instantAdditions,
    deductions,
    netAdjustment,
    remaining,
    unsettledAdvances,
  };
}
