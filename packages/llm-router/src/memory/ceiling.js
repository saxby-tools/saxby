//  =====================================================================
//  The memory ceiling
//  =====================================================================
//  The first term of the budget (budget.js): the most the GPU may
//  hold. Two things can say what it is. The platform's memory probe
//  measures it, and memory.ceiling_gib is a number a person wrote.
//
//    neither      unknown, and nothing is admitted.
//    one          that one.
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
//  Pure: numbers and sentences only. broker.js resolves the ceiling
//  at each decision, budget.js writes the refusals and main.js prints
//  the boot lines, all from here, so each says it the same way.

import { formatGib, gibToBytes } from "@saxby/core";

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

/**
 * The ceiling the budget counts, from one probe reading and the
 * config. See this file's header for the rule.
 * @param {import("@saxby/core").MemoryReading} reading
 * @param {{ ceiling_gib?: number }} memory - The config's `memory`.
 * @param {boolean} configLowers - Whether the probe that gave the
 *     reading lets memory.ceiling_gib lower its ceiling.
 * @returns {{ ceilingBytes: number | null, ceilingSource: string,
 *     ceilingTransient: boolean, ceilingBlocked: boolean }} The two
 *     marks are true only for an unknown ceiling: the first when a
 *     look failed and the next may not, the second when a stuck
 *     program kept the probe from looking.
 */
export function resolveCeiling(reading, memory, configLowers) {
    const measuredBytes = reading.ceilingBytes;

    if (memory.ceiling_gib === undefined) {
        if (measuredBytes === null) {
            return unknown(reading);
        }

        return known(measuredBytes, reading.ceilingSource);
    }

    const configBytes = gibToBytes(memory.ceiling_gib);

    if (measuredBytes === null) {
        return known(
            configBytes,
            `memory.ceiling_gib, because ${reading.ceilingSource}`,
        );
    }

    if (!configLowers) {
        return known(measuredBytes, reading.ceilingSource);
    }

    if (configBytes === measuredBytes) {
        return known(measuredBytes, reading.ceilingSource);
    }

    const sizes = describeBoth(configBytes, measuredBytes);

    if (configBytes < measuredBytes) {
        return known(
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

/**
 * The ceiling as the boot line gives it: the number and where it came
 * from, or why there is none and what to do about it, by which of
 * the three kinds of unknown it is.
 * @param {{ ceilingBytes: number | null, ceilingSource: string,
 *     ceilingTransient?: boolean, ceilingBlocked?: boolean }} budget
 * @returns {string}
 */
export function describeBootCeiling(budget) {
    if (budget.ceilingBytes !== null) {
        return `${formatGib(budget.ceilingBytes)} (${budget.ceilingSource})`;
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
