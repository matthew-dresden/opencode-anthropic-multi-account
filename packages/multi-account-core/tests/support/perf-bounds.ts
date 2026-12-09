/**
 * One place for the scrub timing bounds (generous: a 240 KB scrub took tens of
 * milliseconds or less when probed on the fixed code, while the quadratic JWT
 * pattern took seconds).
 */
/** Adversarial input size the scrub paths are probed with, in characters. */
export const ADVERSARIAL_INPUT_CHARS = 240_000;
/** Upper bound for scrubbing ADVERSARIAL_INPUT_CHARS characters, in milliseconds. */
export const SCRUB_TIME_BOUND_MS = 1_500;
/**
 * Coarse growth ceiling: the run on the doubled input may cost at most this
 * many times the run on the smaller input. Doubling the input costs about 2x
 * for a scan whose cost grows in proportion to the input and about 4x for a
 * quadratic one, so this ceiling does not tell them apart; the absolute
 * SCRUB_TIME_BOUND_MS is the guard that bites on a quadratic scan at 240 KB
 * (a probe of the quadratic JWT pattern took about 3.5 s at 120 KB and 11 to 13.5 s at 240 KB on the development machine; machine-dependent)...
 */
export const GROWTH_CEILING_FACTOR = 8;
/** ...once the smaller run exceeds this floor (milliseconds); below it timer jitter dominates. */
export const SCALING_FLOOR_MS = 50;
