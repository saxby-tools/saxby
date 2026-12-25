//  =====================================================================
//  Counts a probe did not write
//  =====================================================================
//  The Linux probes read numbers from a program's output and from
//  kernel files. A number that is wrong on the high side is the worst
//  thing a probe can report: the broker would admit jobs against
//  memory that is not there, and nothing would say so. The config can
//  lower a measured ceiling, but only for someone who already knows
//  the number is wrong. An unknown asks for a line of config out loud
//  instead. So a count is taken only when all of this holds, and is
//  unknown otherwise:
//
//    digits only       no sign, no unit, no exponent, nothing a probe
//                      did not ask for.
//    a safe integer    after its unit is applied. A driver that prints
//                      -1 as an unsigned 64-bit number gives
//                      18446744073709551615, which JavaScript rounds;
//                      400 digits give Infinity, and an infinite
//                      ceiling admits everything.
//    under a bound     that a real machine could reach. A safe integer
//                      can still be nonsense: 4294967295 MiB is 4 PiB.
//                      Each probe applies the bound that fits what it
//                      read; the one for a GPU card is below.

const WHOLE_NUMBER_PATTERN = /^\d+$/;

//  Enough of a line to recognise it in a log, and no more.
const QUOTE_MAX_LENGTH = 80;

/**
 * The most memory one GPU card is taken to hold: 1 TiB. Saxby runs on
 * owned hardware, where a card holds tens of GiB, and the largest
 * accelerator cards hold a few hundred. A total past a tebibyte is
 * far more likely a driver's mistake than a card, so a probe reports
 * it as unknown, and memory.ceiling_gib fills the gap. Raise this
 * when cards reach it: the cost of being late is one line of config,
 * and the cost of trusting a bad total is an overfilled GPU.
 */
export const MAX_CARD_BYTES = 2 ** 40;

/**
 * A count from text a probe read, in bytes, or null when it is not
 * one to trust: anything but digits, or a value JavaScript cannot
 * hold exactly once its unit is applied.
 * @param {string} text - Already trimmed.
 * @param {number} [bytesPerUnit] - 1 for a count that is in bytes.
 * @returns {number | null}
 */
export function parseCount(text, bytesPerUnit = 1) {
    if (!WHOLE_NUMBER_PATTERN.test(text)) {
        return null;
    }

    const bytes = Number(text) * bytesPerUnit;

    if (!Number.isSafeInteger(bytes)) {
        return null;
    }

    return bytes;
}

/**
 * Text a probe read, in quotes, for a reason. Cut short, so a value
 * 400 digits long does not fill the log.
 * @param {string} text
 * @returns {string}
 */
export function quote(text) {
    if (text.length <= QUOTE_MAX_LENGTH) {
        return `"${text}"`;
    }

    return `"${text.slice(0, QUOTE_MAX_LENGTH)}…"`;
}
