import type { CodepunkRuntime } from "codepunk-core";
import type { BudgetExceededEvent } from "codepunk-protocol";

export interface BudgetSnapshot {
  maxTokens: number | null;
  maxCostUsd: number | null;
  usedTokens: number;
  usedCostUsd: number;
  stopped: boolean;
}

/**
 * The active budget is the one bound into the Pi host at session start.
 * `reloadConfig()` deliberately leaves `config.budget` unchanged because a new
 * limit only applies to the next session; the last exceeded event is the
 * authoritative record once the guard has fired.
 */
export function budgetSnapshot(runtime: CodepunkRuntime): BudgetSnapshot {
  let exceeded: BudgetExceededEvent | null = null;
  for (const event of runtime.session.allEvents) {
    if (event.kind === "budget/exceeded") {
      exceeded = event;
    }
  }
  const totals = runtime.usage();
  return {
    maxTokens: runtime.config.budget.max_tokens,
    maxCostUsd: runtime.config.budget.max_cost_usd,
    usedTokens: totals.total_tokens,
    usedCostUsd: totals.cost_total,
    stopped: exceeded !== null,
  };
}

export function formatBudgetCost(value: number): string {
  const fixed = value.toFixed(6).replace(/0+$/u, "").replace(/\.$/u, "");
  return `$${fixed.length === 0 ? "0" : fixed}`;
}

export function formatBudgetUsage(budget: BudgetSnapshot): string {
  const parts: string[] = [];
  if (budget.maxTokens !== null) {
    parts.push(`${budget.usedTokens}/${budget.maxTokens} tokens`);
  }
  if (budget.maxCostUsd !== null) {
    parts.push(
      `${formatBudgetCost(budget.usedCostUsd)}/${formatBudgetCost(
        budget.maxCostUsd,
      )}`,
    );
  }
  return parts.join(" \u00b7 ");
}

export function formatBudgetSummary(budget: BudgetSnapshot): string {
  if (budget.maxTokens === null && budget.maxCostUsd === null) {
    return "off";
  }
  return budget.stopped
    ? `stopped at ${formatBudgetUsage(budget)}; start a new session with /new`
    : `within ${formatBudgetUsage(budget)}`;
}

export function formatBudgetStatus(budget: BudgetSnapshot): string {
  if (budget.maxTokens === null && budget.maxCostUsd === null) {
    return "budget off";
  }
  return budget.stopped
    ? `budget stopped at ${formatBudgetUsage(budget)}`
    : `budget ${formatBudgetUsage(budget)}`;
}
