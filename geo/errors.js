// Error classes of the geo package (the one file allowed several classes).

/** A contour computation exceeded its work budget. */
export class ContourBudgetError extends Error {}

/** A contour pass exceeded its budget; earlier passes remain valid. */
export class ContourPassBudgetError extends ContourBudgetError {}
