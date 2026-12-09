/**
 * One place for the scrub timing bounds (generous: a 240 KB scrub took tens of
 * milliseconds or less when probed on the fixed code, while the quadratic JWT
 * pattern took seconds).
 */
/** Adversarial input size the scrub paths are probed with, in characters. */
export const ADVERSARIAL_INPUT_CHARS = 240_000;
/** Upper bound for scrubbing ADVERSARIAL_INPUT_CHARS characters, in milliseconds. */
export const SCRUB_TIME_BOUND_MS = 1_500;
/** Doubling the input may cost at most this many times the smaller run... */
export const LINEAR_SCALING_FACTOR = 8;
/** ...once the smaller run exceeds this floor (milliseconds); below it timer jitter dominates. */
export const SCALING_FLOOR_MS = 50;
