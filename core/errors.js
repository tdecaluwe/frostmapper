// Error classes of the core package (the one file allowed several classes).

/** A fixed-capacity structure is full. */
export class CapacityError extends Error {}

/** A structure met a topology it cannot represent. */
export class TopologyError extends Error {}
