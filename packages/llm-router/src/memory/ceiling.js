//  =====================================================================
//  The memory ceiling
//  =====================================================================
//  The first term of the budget (budget.js): the most the GPU may
//  hold. Two things can say what it is. The platform's memory probe
//  measures it, and memory.ceiling_gib is a number a person wrote.
//
//    neither      unknown, and nothing is admitted.
//    one          that one. The config alone is held to what was last
//                 measured, when anything was (WHAT THE CONFIG STANDS
//                 IN FOR, below).
//    both         depends on the probe:
//
//      a probe that lets the config lower it (configLowersCeiling,
//      the Linux GPU probes) counts the SMALLER of the two. The
//      config can lower a measured ceiling and can never raise one.
//
//      any other probe (macOS) counts the measured one, as it always
//      has, and the config only fills a gap.
//
//  WHY THE SMALLER. A measurement can be too high: an AMD card read as
//  a shared-memory chip, a card the desktop also uses, a driver's
//  mistake. Until the config could lower it there was no setting that
//  did. Raising is the unsafe direction, since a number typed too high
//  admits jobs into memory that is not there, so the config is never
//  let above what was measured.
//
//  WHY NOT ON macOS. There the measured number, iogpu.wired_limit_mb,
//  is also what PyTorch's cap is a ratio of (cli limiters/mps.js), and
//  `saxby reserve` is sent one ceiling. A lowered one would either put
//  the cap above the reservation or turn it off, and an uncapped
//  PyTorch job is what panicked the reference machine. On macOS the
//  number is a setting in any case: `saxby vram-guard-mac` lowers it
//  where it is read from.
//
//  WHEN THE TWO DIFFER, the source names both numbers. It is printed
//  at boot and kept on every log row, so a machine that set
//  memory.ceiling_gib before its ceiling could be measured is told
//  which number now counts, and why.
//
//  The source a probe wrote is always quoted whole, never reworded:
//  `saxby reserve` reads it to tell a shared-memory chip from a card
//  (isSharedMemoryCeiling in @saxby/core).
//
//  WHAT THE CONFIG STANDS IN FOR. When a reading gives no ceiling,
//  memory.ceiling_gib stands in, as it always has. On a probe whose
//  ceiling the config may lower, it is then held to the LAST TOTAL
//  THAT PROBE MEASURED, when there is one: the smaller of the two
//  counts. Without that, a config value above the card counted in
//  full whenever a reading failed.
//
//  A kept total can go stale: a card can be swapped while its driver
//  reloads. It is safe to keep because of how it is used. It is never
//  a ceiling by itself: with no memory.ceiling_gib, an unknown
//  reading stays unknown, whatever was measured before. In a ceiling
//  it is only ever one side of a "smaller of", and only for a reading
//  that LOOKED AND FAILED, so the result is never above what the
//  config alone would give, and that is what a look that failed
//  always got. Its one other use can only hold a load back (WHAT A
//  PINNED LOAD IS STILL HELD TO, below).
//  A stale total can hold the ceiling lower than it need be, until
//  the next reading that measures or a restart, and never higher.
//
//  A stale total that is too HIGH holds nothing down. After a card is
//  swapped for a smaller one, a look that fails counts the smaller of
//  the config and the old card's total, which can be more than the
//  new card has. It is no more than the config, which is what counted
//  before any total was kept.
//
//  A BLOCKED READING IS NEVER FILLED, kept total or not. When a stuck
//  program kept the probe from looking (ceilingBlocked), the ceiling
//  is unknown and nothing is admitted, whatever memory.ceiling_gib
//  says and whatever was measured before. Until the NVIDIA probe ran
//  one program at a time, it started a fresh one at every reading,
//  and that one might have measured a card smaller than the config's
//  number, or smaller than the card last read: a card swapped with a
//  stuck program across the swap is such a case. Not looking must
//  never admit what looking would have refused, and only a look can
//  say what is there now. So each kind of reading has one bound: one
//  that measured counts no more than it measured, one that looked
//  and failed counts no more than the config, and one that did not
//  look admits nothing.
//
//  A NUMBER THAT CANNOT BE A CEILING IS NEVER REPLACED. One that is
//  not finite, not above 0, or past 64 TiB (findCeilingFault) is a
//  fault in whatever gave it, and it goes to the formula as it came:
//  the formula's own guard turns it into an unknown and says what was
//  wrong with it (budget.js, checkCeiling). On every platform a
//  number the probe got wrong keeps memory.ceiling_gib out, lower or
//  not. "The smaller of the two" would let the config in there: 24
//  GiB is less than Infinity, and a job would run against a number no
//  reading stands behind. Such a number is not kept as the last total
//  either, and one in the config stands in for nothing.
//
//  That is about a number handed over. A probe that sees its own
//  reading is no size, as when nvidia-smi prints "[N/A]", reports no
//  ceiling at all, and the config stands in for that as above.
//
//  WHAT A PINNED LOAD IS STILL HELD TO. An unknown ceiling admits no
//  job and no other load. A pinned model's load is let through even
//  so, since its space is held already, unless the terms that are
//  known put the budget over (budget.js, findOverrun). With no ceiling
//  there is nothing to be over, so one reading that failed, or a stuck
//  program, would let go a load the last reading was holding back. So
//  on a probe whose ceiling the config may lower, the resolver also
//  hands over the last ceiling there was a number for: the smaller of
//  memory.ceiling_gib and the last total measured (lastCeiling). It is
//  read for that one question, while the ceiling is unknown. It can
//  only make a load wait, and it never admits anything. macOS has
//  none, and lets such a load through as it always has.
//
//  THREE KINDS OF UNKNOWN. All admit nothing, and all refuse at once.
//  They differ in what the operator is told, because what gets a job
//  running differs:
//
//    nobody set it     stays unknown until the config or the machine
//                      changes: "set memory.ceiling_gib".
//    a look failed     (ceilingTransient, as when nvidia-smi gives no
//                      answer in time, or exits with an error) the
//                      next job looks again: "try again". Some
//                      failures do not pass, such as a driver updated
//                      with no reboot, so the setting is named too.
//    could not look    (ceilingBlocked: a stuck program is in the
//                      way) the next job will not look either, so
//                      "try again" would not be true. It is read again
//                      once that program is gone, or after a restart.
//
//  A MARGIN AT OR ABOVE THE CEILING leaves no room for any job, so
//  every request is refused as one that can never fit. The default
//  margin is sized for a large machine and does this to a card of
//  8 GiB or less, so the refusal and the boot line name the setting.
//
//  Numbers and sentences only, and pure but for one thing a broker's
//  resolver remembers: the last ceiling measured. broker.js resolves
//  the ceiling at each decision, budget.js writes the refusals and
//  main.js prints the boot lines, all from here, so each says it the
//  same way.

import { formatGib, gibToBytes } from "@saxby/core";

//  The most the formula takes for a ceiling: 64 TiB. That is all the
//  memory Linux maps on an x86-64 machine with four-level page tables
//  ("direct mapping of all physical memory", 64 TB, in the kernel's
//  Documentation/arch/x86/x86_64/mm.rst). GPU memory, on a card or
//  shared with the CPU, is a small part of a machine's memory, so a
//  ceiling above what a whole machine of that kind can hold was not
//  measured: it is a counter that overflowed or a field read in the
//  wrong unit. The bound is no check that a smaller number is right.
const MAX_CEILING_BYTES = 2 ** 46;

//  ---------------------------------------------------------------------
//  Whether a number can be one
//  ---------------------------------------------------------------------

/**
 * Why a number cannot be the ceiling, worded to end "a ceiling of N
 * bytes ...", or null when it can be one.
 *
 * Every test the formula makes is "is the request more than what is
 * left?". Against NaN that is never true, and against Infinity or
 * 1e25 nothing is ever more, so a job of any size fits. A ceiling of
 * zero or less refuses everything on its own arithmetic; it is named
 * here all the same, so the refusal says the ceiling is the fault
 * and not the size of the job.
 *
 * Asked twice of a measured number: here, before the config may lower
 * it, and by the formula of whatever it is handed (budget.js).
 * @param {unknown} bytes
 * @returns {string | null}
 */
export function findCeilingFault(bytes) {
    if (typeof bytes !== "number") {
        return "is not a number";
    }

    if (Number.isNaN(bytes)) {
        return "is not a number";
    }

    if (!Number.isFinite(bytes)) {
        return "is not finite";
    }

    if (bytes <= 0) {
        return "is not above 0";
    }

    if (bytes > MAX_CEILING_BYTES) {
        return `is more than ${formatGib(MAX_CEILING_BYTES)}, the most ` +
            `the broker takes for one machine`;
    }

    return null;
}

//  ---------------------------------------------------------------------
//  Resolving it
//  ---------------------------------------------------------------------

function known(ceilingBytes, ceilingSource) {
    return {
        ceilingBytes,
        ceilingSource,
        ceilingTransient: false,
        ceilingBlocked: false,
    };
}

//  memory.ceiling_gib as the ceiling. Marked as the config's number,
//  so that one the formula throws out is named as something the
//  operator can put right (describeBootCeiling).
function configured(ceilingBytes, ceilingSource) {
    return { ...known(ceilingBytes, ceilingSource), ceilingFromConfig: true };
}

//  An unknown ceiling, with the reading's own account of what kind.
function unknown(reading) {
    return {
        ceilingBytes: null,
        ceilingSource: reading.ceilingSource,
        ceilingTransient: reading.ceilingTransient === true,
        ceilingBlocked: reading.ceilingBlocked === true,
    };
}

//  Two sizes that differ, written so they read as different: in GiB
//  when that tells them apart, in bytes when both round to the same
//  GiB. "3.8 GiB, below the 3.8 GiB" explains nothing.
function describeBoth(configBytes, measuredBytes) {
    const config = formatGib(configBytes);
    const measured = formatGib(measuredBytes);

    if (config !== measured) {
        return { config, measured };
    }

    return {
        config: `${configBytes} bytes`,
        measured: `${measuredBytes} bytes`,
    };
}

//  What counts when a reading gave no ceiling and memory.ceiling_gib
//  is set. `bound` is the last total the same probe measured, or null
//  when it has measured none, or when the config may not lower its
//  ceiling. See WHAT THE CONFIG STANDS IN FOR, in the header.
//
//  The blocked check comes first, before any kept total is looked
//  at, and for any probe: a reading that could not be made is never
//  filled.
function standIn(reading, configBytes, bound) {
    if (reading.ceilingBlocked === true) {
        return {
            ...unknown(reading),
            ceilingSource: `${reading.ceilingSource}; ` +
                `memory.ceiling_gib does not stand in for a reading ` +
                `that could not be made`,
        };
    }

    const filled = `memory.ceiling_gib, because ${reading.ceilingSource}`;

    //  Handed on as it is, for the formula to refuse. Held to the
    //  kept total it would read as a config that counts, and the kept
    //  total would be the ceiling with nothing beside it.
    if (findCeilingFault(configBytes) !== null) {
        return configured(configBytes, filled);
    }

    if (bound === null) {
        return configured(configBytes, filled);
    }

    if (configBytes <= bound.bytes) {
        return configured(configBytes, filled);
    }

    const sizes = describeBoth(configBytes, bound.bytes);

    return known(
        bound.bytes,
        `${bound.source} as last read, ${sizes.measured}, because ` +
            `${reading.ceilingSource}; memory.ceiling_gib is ` +
            `${sizes.config}, and the config can only lower a measured ` +
            `ceiling`,
    );
}

/**
 * The ceiling the budget counts, from one probe reading and the
 * config. See this file's header for the rule.
 * @param {import("@saxby/core").MemoryReading} reading
 * @param {{ ceiling_gib?: number }} memory - The config's `memory`.
 * @param {boolean} configLowers - Whether the probe that gave the
 *     reading lets memory.ceiling_gib lower its ceiling.
 * @param {{ bytes: number, source: string } | null} [lastMeasured] -
 *     The last ceiling the same probe measured, kept by
 *     createCeilingResolver. Used only to hold memory.ceiling_gib
 *     down when this reading looked and gave none, and only on a
 *     probe the config may lower. Never used for a blocked reading.
 * @returns {{ ceilingBytes: number | null, ceilingSource: string,
 *     ceilingTransient: boolean, ceilingBlocked: boolean,
 *     ceilingFromConfig?: boolean }} The first two marks are true only
 *     for an unknown ceiling: one when a look failed and the next may
 *     not, one when a stuck program kept the probe from looking. The
 *     third is there, and true, when the number is
 *     memory.ceiling_gib's.
 */
export function resolveCeiling(
    reading,
    memory,
    configLowers,
    lastMeasured = null,
) {
    const measuredBytes = reading.ceilingBytes;

    if (memory.ceiling_gib === undefined) {
        if (measuredBytes === null) {
            return unknown(reading);
        }

        return known(measuredBytes, reading.ceilingSource);
    }

    const configBytes = gibToBytes(memory.ceiling_gib);

    if (measuredBytes === null) {
        return standIn(
            reading,
            configBytes,
            configLowers ? lastMeasured : null,
        );
    }

    if (!configLowers) {
        return known(measuredBytes, reading.ceilingSource);
    }

    //  Before the two are compared: against Infinity or 1e25 the
    //  config is the smaller, and would count with no reading behind
    //  it. The formula's guard refuses the number and names it.
    if (findCeilingFault(measuredBytes) !== null) {
        return known(measuredBytes, reading.ceilingSource);
    }

    if (configBytes === measuredBytes) {
        return known(measuredBytes, reading.ceilingSource);
    }

    const sizes = describeBoth(configBytes, measuredBytes);

    if (configBytes < measuredBytes) {
        return configured(
            configBytes,
            `memory.ceiling_gib at ${sizes.config}, below the ` +
                `${sizes.measured} from ${reading.ceilingSource}`,
        );
    }

    return known(
        measuredBytes,
        `${reading.ceilingSource}; memory.ceiling_gib is ${sizes.config}, ` +
            `and the config can only lower a measured ceiling`,
    );
}

//  The last ceiling there was a number for, or null with neither
//  number. See WHAT A PINNED LOAD IS STILL HELD TO, in the header.
function lastCeiling(memory, lastMeasured) {
    const numbers = [];

    if (memory.ceiling_gib !== undefined) {
        numbers.push(gibToBytes(memory.ceiling_gib));
    }

    if (lastMeasured !== null) {
        numbers.push(lastMeasured.bytes);
    }

    const usable = numbers.filter((bytes) => findCeilingFault(bytes) === null);

    if (usable.length === 0) {
        return null;
    }

    return Math.min(...usable);
}

/**
 * Makes the function a broker resolves its ceiling with, one for the
 * broker's life. It is resolveCeiling plus one thing remembered: the
 * last ceiling the probe measured, which holds memory.ceiling_gib
 * down when a later reading looks and gives none (this file's
 * header). It is dropped only by the next reading that measures, or
 * with the broker at a restart.
 *
 * The kept total is used only for a probe whose ceiling the config
 * may lower (resolveCeiling), so macOS resolves exactly as it did
 * before. A number that cannot be a ceiling is not kept: it was no
 * measurement, and the last real one still holds.
 *
 * What it returns also carries `lastCeilingBytes`, for the one
 * question budget.js asks of it while the ceiling is unknown: whether
 * a pinned model's load has to wait. Null on macOS.
 * @param {{ ceiling_gib?: number }} memory - The config's `memory`.
 * @param {boolean} configLowers - Whether the broker's probe lets
 *     memory.ceiling_gib lower its ceiling.
 * @returns {(reading: import("@saxby/core").MemoryReading) =>
 *     ReturnType<typeof resolveCeiling> &
 *     { lastCeilingBytes: number | null }}
 */
export function createCeilingResolver(memory, configLowers) {
    let lastMeasured = null;

    function remember(reading) {
        if (findCeilingFault(reading.ceilingBytes) !== null) {
            return;
        }

        lastMeasured = {
            bytes: reading.ceilingBytes,
            source: reading.ceilingSource,
        };
    }

    return function resolve(reading) {
        const resolved = resolveCeiling(
            reading,
            memory,
            configLowers,
            lastMeasured,
        );

        //  Remembered first, so the last number there was can be this
        //  reading's own. It is needed when the reading measured and
        //  the config's smaller number is no ceiling.
        remember(reading);

        const lastCeilingBytes = configLowers
            ? lastCeiling(memory, lastMeasured)
            : null;

        return { ...resolved, lastCeilingBytes };
    };
}

//  ---------------------------------------------------------------------
//  Saying it
//  ---------------------------------------------------------------------

/**
 * The refusal's sentence for a ceiling that is not known, by which of
 * the three kinds it is (this file's header). Each says only what is
 * true of its kind: "try again" is kept for a look that failed, since
 * the next job looks again, and it names the setting for a failure
 * that does not pass.
 * @param {{ ceilingSource: string, ceilingTransient?: boolean,
 *     ceilingBlocked?: boolean }} terms
 * @returns {string}
 */
export function describeCeilingGap(terms) {
    if (terms.ceilingBlocked) {
        return `the memory ceiling cannot be read until a stuck program ` +
            `is gone or saxbyd restarts: ${terms.ceilingSource}`;
    }

    if (terms.ceilingTransient) {
        return `the memory ceiling could not be read this time (try ` +
            `again; if it keeps failing, set memory.ceiling_gib): ` +
            terms.ceilingSource;
    }

    return `the memory ceiling is unknown: ${terms.ceilingSource}`;
}

//  What to do about a number the formula threw out. Only one that
//  came from the config is put right there. memory.ceiling_gib does
//  not stand in for a number the probe got wrong, so to name it for
//  that one would send the operator to a setting that changes nothing.
function describeBrokenAdvice(budget) {
    if (budget.ceilingFromConfig) {
        return `set memory.ceiling_gib to what the GPU holds before ` +
            `using saxby reserve`;
    }

    return `that reading is wrong, and memory.ceiling_gib does not ` +
        `replace it, so every job is refused until it reads right`;
}

/**
 * The ceiling as the boot line gives it: the number and where it came
 * from, or why there is none and what to do about it, by which of
 * the three kinds of unknown it is. A number the formula threw out
 * is a fourth kind here, since what to do about it differs again.
 * @param {{ ceilingBytes: number | null, ceilingSource: string,
 *     ceilingTransient?: boolean, ceilingBlocked?: boolean,
 *     ceilingBroken?: boolean, ceilingFromConfig?: boolean }} budget -
 *     As computeBudget returns it.
 * @returns {string}
 */
export function describeBootCeiling(budget) {
    if (budget.ceilingBytes !== null) {
        return `${formatGib(budget.ceilingBytes)} (${budget.ceilingSource})`;
    }

    if (budget.ceilingBroken) {
        return `unknown (${budget.ceilingSource}); ` +
            describeBrokenAdvice(budget);
    }

    if (budget.ceilingBlocked) {
        return `not read (${budget.ceilingSource}); it is read again ` +
            `once the stuck program is gone, or after a restart`;
    }

    if (budget.ceilingTransient) {
        return `not read this time (${budget.ceilingSource}); it is ` +
            `read again for every job, and if it keeps failing, set ` +
            `memory.ceiling_gib`;
    }

    return `unknown (${budget.ceilingSource}); set memory.ceiling_gib ` +
        `before using saxby reserve`;
}

/**
 * The sentence for a margin that takes the whole ceiling, or null
 * when the margin leaves room or the ceiling is not known. Under such
 * a margin no job of any size fits, and the fix is one config line,
 * so the sentence names it.
 * @param {{ ceilingBytes: number | null, marginBytes: number }} budget
 * @returns {string | null}
 */
export function describeMarginGap(budget) {
    if (budget.ceilingBytes === null) {
        return null;
    }

    if (budget.marginBytes < budget.ceilingBytes) {
        return null;
    }

    return `memory.margin_gib (${formatGib(budget.marginBytes)}) is at or ` +
        `above the memory ceiling (${formatGib(budget.ceilingBytes)}), ` +
        `which leaves no room for any job; set memory.margin_gib below ` +
        `the ceiling`;
}
