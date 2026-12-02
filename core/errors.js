// Error classes of the core package (the one file allowed several classes).

/** A contour computation exceeded its work or memory budget. */
export class ContourBudgetError extends Error {}

/** A contour pass exceeded its budget; earlier passes remain valid. */
export class ContourPassBudgetError extends ContourBudgetError {}

/** Contour extraction met a topology it cannot resolve. */
export class ContourTopologyError extends Error {}
