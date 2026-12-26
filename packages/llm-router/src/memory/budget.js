//  =====================================================================
//  Memory budget
//  =====================================================================
//  One formula decides both jobs and model loads:
//
//    free = ceiling - margin - pinned - loaded - reserved
//
//    ceiling   the most the GPU may hold: the platform's memory probe
//              and memory.ceiling_gib, as ceiling.js resolves them. A
//              number that cannot be a ceiling counts as no ceiling
//              at all (checkCeiling)
//    margin    kept free beyond everything else (memory.margin_gib)
//    pinned    every pinned model at full size, LOADED OR NOT, so a
//              job can never take its space
//    loaded    every other model the backend holds now, including
//              ones loaded outside Saxby; a job cannot evict them
//    reserved  every job reservation, plus the size of each model
//              load the chat route has forwarded and the backend
//              does not list yet
//
//  Any term that cannot be known makes `free` null, and nothing is
//  admitted against a null: an unknown is never read as free memory.
//  A forwarded load whose model has no known size is one such term.
//  So is a model on Ollama's MLX runner with no size_gib, wherever it
//  counts: the broker hands it over with no bytes (broker.js,
//  sizeModel), and the sentences here say why and what to set.
//
//  Pure: terms in, numbers and sentences out. The broker gathers the
//  terms and decides what to do with the answer.

import { formatGib, RUNNER_MLX } from "@saxby/core";
import {
    describeCeilingGap,
    describeMarginGap,
    findCeilingFault,
} from "./ceiling.js";

//  Why the backend's number is not taken for the size of a model on
//  the MLX runner, and the one fix. A sentence about such a model
//  with no size_gib carries it, so that refusal says what to do. Two
//  kinds of sentence differ. One that goes on to name another
//  spelling (describeAlias) ends with that, after this. One about a
//  model whose size_gib is on a profile that is not active
//  (PROFILE_GAP) leaves this out and names no fix: the size_gib is
//  written already, and counts once the model is loaded.
//
//  "May be" is on purpose. A stock Ollama reports only what the
//  runner holds so far; a build that predicts reports the larger of
//  that and its forecast, and nothing tells the broker which it is
//  talking to (core, RUNNER_MLX). The sentence has to be true of both.
const MLX_GAP = `what Ollama reports for that runner may be only ` +
    `what it holds so far; give it size_gib in the config, sized at ` +
    `the context length it is loaded with`;

//  Said of a model that is not loaded yet when a semantic profile
//  that is not the active one gives it a size_gib. The broker counts
//  such a size_gib only for a model the backend lists as loaded
//  (broker.js, sizeGibOfRow), so before that the model's size is
//  unknown. "Has no size_gib" would be false, and "give it size_gib"
//  a fix already made.
const PROFILE_GAP = `the size_gib on its semantic profile counts only ` +
    `once the model is loaded, because that profile is not the active one`;

/**
 * One model as the budget counts it, pinned or loaded.
 * @typedef {Object} ModelTerm
 * @property {string} model - Canonical name.
 * @property {number | null} bytes - Null when no size is known. For a
 *     model on the MLX runner with no size_gib that is always, since
 *     the backend's number for it is not a size.
 * @property {"loaded" | "measured" | "size_gib" | "unknown"} source
 * @property {string | null} runner - The runner the backend names for
 *     the model, or null when it names none.
 * @property {string} [alias] - Only on a model of no known size: the
 *     same name in another case, as the config spells it where it
 *     gives a size_gib. Such a size_gib raises a size that is known
 *     and never stands in for one that is not (broker.js, foldSizes).
 */

/**
 * @typedef {Object} BudgetTerms
 * @property {number | null} ceilingBytes
 * @property {string} ceilingSource
 * @property {boolean} [ceilingTransient] - True when the ceiling is
 *     unknown because one reading looked and failed, so the refusal
 *     says to try again (ceiling.js).
 * @property {boolean} [ceilingBlocked] - True when it is unknown
 *     because a stuck program kept the probe from looking, so the
 *     refusal says when it will be read again (ceiling.js).
 * @property {boolean} [ceilingFromConfig] - True when the number is
 *     memory.ceiling_gib's, so the boot line can say where to put a
 *     broken one right (ceiling.js).
 * @property {number | null} [lastCeilingBytes] - The last ceiling
 *     there was a number for, read only while `ceilingBytes` is null,
 *     and only to make a pinned model's load wait (findOverrun). It is
 *     never a ceiling: `free` stays unknown (ceiling.js).
 * @property {number} marginBytes
 * @property {ModelTerm[]} pinned
 * @property {ModelTerm[]} loaded - Not pinned.
 * @property {number} reservedBytes - Every job, plus every forwarded
 *     load the backend does not list yet, at its known size. A load in
 *     `unknownLoads` may have a part here: the largest size any of the
 *     requests sharing it was sized at.
 * @property {{ model: string, runner: string | null, alias?: string,
 *     profileSized?: boolean }[]} unknownLoads - Forwarded loads the
 *     backend does not list yet whose models have no known size.
 *     `profileSized` is true when a semantic profile that is not the
 *     active one gives the model a size_gib, which counts only once
 *     the model is loaded.
 * @property {string | null} residencyError - Why the backend could
 *     not say what it has loaded, or null when it did.
 * @property {string | null} runnersError - Why the backend could not
 *     say which runner serves each model, or null when it did.
 * @property {number | null} usedBytes - Observed, never budgeted.
 * @property {string} usedSource
 */

function sum(values) {
    return values.reduce((total, value) => total + value, 0);
}

//  A term with no bytes adds nothing. It is named in `unknowns`
//  instead, which leaves `free` null: it is never summed as 0.
function sumKnown(sized) {
    const known = sized
        .map((term) => term.bytes)
        .filter((bytes) => bytes !== null);

    return sum(known);
}

function isOnMlx(term) {
    return term.runner === RUNNER_MLX;
}

//  Said at the end of every sentence about a size the broker does
//  not have, when the config gives a size_gib to the same name in
//  another case. Without it the sentence tells the operator to give
//  the model a size_gib they have already written, under a spelling
//  the backend does not use. Empty when there is no such spelling.
function describeAlias(term) {
    if (!term.alias) {
        return "";
    }

    return `; the config gives size_gib to '${term.alias}', which ` +
        `differs only in case, so spell the two the same way`;
}

/**
 * The sentence for a model on the MLX runner with no size_gib, said
 * of the model alone. Exported so the reservations report gives the
 * reason a refusal would, before a job is refused. It is built from
 * the name alone, so it cannot name another spelling of the model
 * that the config does size. The refusal's own sentence can and does
 * (describeAlias), and in that one case says more than this.
 * @param {string} model - Canonical name.
 * @returns {string}
 */
export function describeMlxGap(model) {
    return `'${model}' is on Ollama's MLX runner and has no size_gib: ` +
        MLX_GAP;
}

/**
 * The sentence for a pinned model with no size. Exported so the boot
 * announcement says it the same way. "Load it once" is not offered
 * for a model on the MLX runner, where no load ever measures it.
 * @param {ModelTerm} term
 * @returns {string}
 */
export function describePinnedGap(term) {
    if (isOnMlx(term)) {
        return `pinned model ${describeMlxGap(term.model)}` +
            describeAlias(term);
    }

    return `pinned model '${term.model}' has no known size; load it ` +
        `once, whole, or give it size_gib` + describeAlias(term);
}

/**
 * The sentence for a loaded model the budget cannot count. Exported
 * for the boot announcement, like describePinnedGap.
 * @param {ModelTerm} term
 * @returns {string}
 */
export function describeLoadedGap(term) {
    if (isOnMlx(term)) {
        return `'${term.model}' is loaded on Ollama's MLX runner and ` +
            `has no size_gib: ${MLX_GAP}` + describeAlias(term);
    }

    return `'${term.model}' is loaded with no known size` +
        describeAlias(term);
}

function describeLoadingGap(load) {
    if (isOnMlx(load)) {
        if (load.profileSized) {
            return `'${load.model}' is loading on Ollama's MLX runner, ` +
                `where only a size_gib sizes a model, and ${PROFILE_GAP}`;
        }

        return `'${load.model}' is loading on Ollama's MLX runner and ` +
            `has no size_gib: ${MLX_GAP}` + describeAlias(load);
    }

    if (load.profileSized) {
        return `'${load.model}' is loading with no known size: it has ` +
            `not been seen loaded, and ${PROFILE_GAP}`;
    }

    return `'${load.model}' is loading with no known size: it has not ` +
        `been seen loaded and has no size_gib` + describeAlias(load);
}

function describeTargetGap(target) {
    if (isOnMlx(target)) {
        if (target.profileSized) {
            return `'${target.model}' is on Ollama's MLX runner, where ` +
                `only a size_gib sizes a model, and ${PROFILE_GAP}`;
        }

        return describeMlxGap(target.model) + describeAlias(target);
    }

    if (target.profileSized) {
        return `'${target.model}' has no known size: it has not been ` +
            `seen loaded, and ${PROFILE_GAP}`;
    }

    return `'${target.model}' has no known size: it has not been seen ` +
        `loaded and has no size_gib` + describeAlias(target);
}

//  The sentence for a pinned model the load gate cannot let through,
//  because no size is known for it. Not describePinnedGap's: that one
//  says to load the model once, and this is the load being refused.
//  It loads unchecked, and is measured, once no job holds memory.
function describePinnedTargetGap(target) {
    const head = `'${target.model}' is pinned, but no space is held for it`;

    if (isOnMlx(target)) {
        return `${head}: ${describeMlxGap(target.model)}` +
            describeAlias(target);
    }

    return `${head}: it has no known size; give it size_gib, or load ` +
        `it once, whole, while no job holds memory` + describeAlias(target);
}

//  The ceiling as the formula may use it. The broker hands over what
//  the probe measured or what memory.ceiling_gib says, as ceiling.js
//  resolved the two. Either can be wrong in a way the formula would
//  not notice, so this is the formula's own guard, whatever the
//  source: a number that cannot be a ceiling becomes null, an unknown
//  term, and the source says what was wrong with it.
//
//  memory.ceiling_gib does not stand in for a number the probe got
//  wrong, and on Linux, where it may lower a measured ceiling, it
//  does not lower one either: ceiling.js hands such a number over as
//  it came. The config fills in for a probe that says it cannot
//  measure, with a null. A probe that hands over a broken number is a
//  broken probe, and the safe answer to that is no ceiling, not a
//  second opinion.
//
//  `ceilingBroken` marks such a number. The refusal needs no more than
//  the sentence. The boot line also says what to do, and that differs
//  from what to do about a ceiling nobody set (ceiling.js).
function checkCeiling(terms) {
    if (terms.ceilingBytes === null) {
        return {
            ceilingBytes: null,
            ceilingSource: terms.ceilingSource,
            ceilingBroken: false,
        };
    }

    const fault = findCeilingFault(terms.ceilingBytes);

    if (fault === null) {
        return {
            ceilingBytes: terms.ceilingBytes,
            ceilingSource: terms.ceilingSource,
            ceilingBroken: false,
        };
    }

    return {
        ceilingBytes: null,
        ceilingSource: `a ceiling of ${String(terms.ceilingBytes)} bytes ` +
            `${fault}; it came from ${terms.ceilingSource}`,
        ceilingBroken: true,
    };
}

//  Two kinds of unknown. A config gap (no ceiling, a pinned model with
//  no size) stays until someone edits the config, so waiting on it
//  only delays the refusal. A ceiling that cannot be one is no ceiling
//  (checkCeiling), so it is a gap of the same kind. A backend that did
//  not answer may answer on the next poll, a load of unknown size ends
//  with its request, and a loaded model the budget cannot count goes
//  when the backend unloads it, so those are waited on.
//
//  A ceiling reading that failed this once, or that a stuck program
//  blocked, is refused at once too, with the first kind. The probe
//  has tried what it can by then, and each gets a sentence of its
//  own that says what to do (ceiling.js).
function findConfigGaps(terms) {
    const gaps = [];

    if (terms.ceilingBytes === null) {
        gaps.push(describeCeilingGap(terms));
    }

    for (const term of terms.pinned) {
        if (term.bytes !== null) {
            continue;
        }

        gaps.push(describePinnedGap(term));
    }

    return gaps;
}

//  Both questions go to the one backend. When it could not say what
//  is loaded, that sentence stands for the runners too: the budget is
//  unknown either way, and the same failure said twice buries it.
function findBackendGaps(terms) {
    if (terms.residencyError !== null) {
        return [
            `the backend could not say what is loaded: ` +
            terms.residencyError,
        ];
    }

    if (terms.runnersError !== null) {
        return [
            `the backend could not say which runner serves each model: ` +
            terms.runnersError,
        ];
    }

    return [];
}

function findUnknowns(terms, configGaps) {
    const unknowns = [...configGaps, ...findBackendGaps(terms)];

    for (const term of terms.loaded) {
        if (term.bytes !== null) {
            continue;
        }

        unknowns.push(describeLoadedGap(term));
    }

    for (const load of terms.unknownLoads) {
        unknowns.push(describeLoadingGap(load));
    }

    return unknowns;
}

/**
 * Applies the formula. The budget that comes back carries the ceiling
 * as it was counted: null, with the reason as its source and
 * `ceilingBroken` true, when the number handed in could not be one.
 * @param {BudgetTerms} given
 */
export function computeBudget(given) {
    const terms = { ...given, ...checkCeiling(given) };
    const configGaps = findConfigGaps(terms);
    const unknowns = findUnknowns(terms, configGaps);

    const pinnedBytes = sumKnown(terms.pinned);
    const loadedBytes = sumKnown(terms.loaded);

    let freeBytes = null;

    //  Room left if nothing but the pinned models were held: what
    //  waiting could ever free. A request bigger than this never fits.
    let roomBytes = null;

    if (unknowns.length === 0) {
        roomBytes = terms.ceilingBytes - terms.marginBytes - pinnedBytes;
        freeBytes = roomBytes - loadedBytes - terms.reservedBytes;
    }

    return {
        ...terms,
        pinnedBytes,
        loadedBytes,
        freeBytes,
        roomBytes,
        unknowns,
        //  True when an unknown is a config gap: nothing admitted now
        //  will be admitted by waiting, so the refusal is immediate.
        configGap: configGaps.length > 0,
    };
}

//  A size for a message, where it must not read as nothing.
//  formatGib keeps one decimal, so anything under about 51 MiB prints
//  as 0.0 GiB. A budget one byte over then read "over by 0.0 GiB ...
//  -0.0 GiB free", with every figure rounding to a budget that fits.
//  A size that is not zero and would print as zero is given in bytes.
function formatExact(bytes) {
    const text = formatGib(bytes);

    if (bytes === 0) {
        return text;
    }

    if (Number.parseFloat(text) !== 0) {
        return text;
    }

    if (Math.abs(bytes) === 1) {
        return `${bytes} byte`;
    }

    return `${bytes} bytes`;
}

//  Free memory for a message. Below zero it is why something was
//  refused, so it is never rounded away to "-0.0 GiB".
function formatFree(bytes) {
    if (bytes < 0) {
        return formatExact(bytes);
    }

    return formatGib(bytes);
}

//  The ceiling the known terms are held against, or null with none:
//  the one that counts, and while that is unknown, the last there was
//  a number for (ceiling.js). Only for findOverrun, which can make a
//  load wait and can admit nothing.
function findHeldCeiling(budget) {
    if (budget.ceilingBytes !== null) {
        return budget.ceilingBytes;
    }

    return budget.lastCeilingBytes ?? null;
}

function describeCeilingTerm(budget) {
    if (budget.ceilingBytes === null) {
        return `last known ceiling ${formatGib(findHeldCeiling(budget))}`;
    }

    return `ceiling ${formatGib(budget.ceilingBytes)}`;
}

//  The terms of the formula as a refusal shows them, in its order.
//  Pinned and loaded are the sums of the sizes that are known.
function describeTerms(budget) {
    const terms = [
        describeCeilingTerm(budget),
        `margin ${formatGib(budget.marginBytes)}`,
        `pinned ${formatGib(budget.pinnedBytes)}`,
        `loaded ${formatGib(budget.loadedBytes)}`,
        `reserved ${formatGib(budget.reservedBytes)}`,
    ];

    return terms.join(" - ");
}

/**
 * "30.2 GiB free (ceiling 96.0 - margin 8.0 - pinned 31.1 - loaded
 * 25.9 - reserved 0.0)". Every message that refuses or waits carries
 * this, so the reason can be checked by hand.
 * @param {ReturnType<typeof computeBudget>} budget
 * @returns {string}
 */
export function describeBudget(budget) {
    if (budget.unknowns.length > 0) {
        return `free memory is unknown: ${budget.unknowns.join("; ")}`;
    }

    return `${formatFree(budget.freeBytes)} free (${describeTerms(budget)})`;
}

//  How far over the budget is, in bytes, counting only the terms that
//  are known. Zero when what is known fits, and when there is no
//  ceiling to be over (findHeldCeiling).
//
//  With every term known this is how far free is below zero. With a
//  term unknown, free is null, and reading that as "not over" let a
//  held load go the moment one read of the backend failed: pinned 51
//  and reserved 60 are 23 GiB over a room of 88 whatever is loaded.
//  An unknown term is a model or a load, so it can only add to the
//  terms that are known. If those alone are more than fits, the
//  budget is over, by at least this much.
//
//  It does not run the other way. An unknown is not counted as
//  anything here, so a budget whose known terms fit is not called
//  over because a term is missing. That is why an overrun made only
//  of loaded models goes unseen on a poll where the backend could not
//  say what is loaded: nothing known says it is there.
//
//  The ceiling is a term too, and on Linux one reading of it can fail
//  where the last one worked. Held to nothing then, a load that was
//  waiting would go the moment nvidia-smi got stuck. So the known
//  terms are held to the last ceiling there was a number for. macOS
//  hands over none, and nothing is over there while its ceiling is
//  unknown (ceiling.js).
function findOverrun(budget) {
    const ceilingBytes = findHeldCeiling(budget);

    if (ceilingBytes === null) {
        return 0;
    }

    const left = ceilingBytes - budget.marginBytes -
        budget.pinnedBytes - budget.loadedBytes - budget.reservedBytes;

    if (left >= 0) {
        return 0;
    }

    return -left;
}

//  The reason a pinned model's load waits on an overrun. With every
//  term known it gives the budget as any refusal does. With one
//  unknown, the figure is a least, and the sentence shows the known
//  terms it comes from before it says what is unknown. When that is
//  the ceiling, the terms name the last one known in its place.
function describeOverrun(name, budget, overrun) {
    const over = formatExact(overrun);

    if (budget.unknowns.length === 0) {
        return `${name} is pinned, but the budget is over by ${over}, ` +
            `so its space is not free; ${describeBudget(budget)}`;
    }

    return `${name} is pinned, but the budget is over by at least ` +
        `${over}, so its space is not free; that counts only what is ` +
        `known (${describeTerms(budget)}), and ${describeBudget(budget)}`;
}

function verdict(fits, reason, neverFits = false) {
    return { fits, neverFits, reason };
}

//  Why a request larger than the room can never fit. A margin that
//  takes the whole ceiling is named, with the setting to change: no
//  size fits under it, and "leaves -4.0 GiB" does not say which of
//  three terms to look at (ceiling.js).
function describeRoom(budget) {
    const marginGap = describeMarginGap(budget);

    if (marginGap !== null) {
        return marginGap;
    }

    return `the ceiling less the margin and the pinned models leaves ` +
        formatGib(budget.roomBytes);
}

/**
 * Whether a job reservation fits now.
 * @param {ReturnType<typeof computeBudget>} budget
 * @param {number} bytes
 * @returns {{ fits: boolean, neverFits: boolean, reason: string }}
 */
export function decideReservation(budget, bytes) {
    const wanted = formatGib(bytes);

    if (budget.unknowns.length > 0) {
        return verdict(
            false,
            `${wanted} wanted, but ${describeBudget(budget)}`,
            budget.configGap,
        );
    }

    if (bytes > budget.roomBytes) {
        return verdict(
            false,
            `${wanted} can never fit: ${describeRoom(budget)}`,
            true,
        );
    }

    if (bytes > budget.freeBytes) {
        return verdict(false, `${wanted} wanted; ${describeBudget(budget)}`);
    }

    return verdict(true, `${wanted} fits; ${describeBudget(budget)}`);
}

/**
 * Whether loading a model fits now. A pinned model of known size
 * fits while the budget is not over: its space is already held out
 * of `free`, so loading it changes nothing. A pinned model of no
 * known size never does: no space was held for it, so its load would
 * land in memory nothing set aside, beside a job that is using its
 * own. And while the budget is over, a pinned model's space is held
 * on paper only, so its load waits like any other. Over is judged by
 * the terms that are known, so an unknown term does not end the wait.
 * @param {ReturnType<typeof computeBudget>} budget
 * @param {{ model: string, pinned: boolean, bytes: number | null,
 *     source: string, runner: string | null, alias?: string,
 *     profileSized?: boolean }} target - `alias` and `profileSized`
 *     as on a ModelTerm and an unknown load.
 * @returns {{ fits: boolean, neverFits: boolean, reason: string }}
 */
export function decideLoad(budget, target) {
    const name = `'${target.model}'`;

    //  An unknown pinned size is an unknown term like any other, and
    //  it admits nothing, the model's own load included. It is a
    //  config gap, as it is for a job: waiting cannot fill it, so the
    //  refusal is immediate.
    if (target.pinned) {
        if (target.bytes === null) {
            return verdict(false, describePinnedTargetGap(target), true);
        }

        //  "Its space is already held" is true only while everything
        //  counted still fits. Free already has this model's bytes
        //  taken out, so free below zero means that much of what is
        //  counted is not there: some of this model's space is in use
        //  by something else. That is the state after a reload pins a
        //  model under a running job, after a job registers again
        //  over budget, and after a loaded model grows past the room
        //  left. Waited on, since a job may end or a model unload.
        //
        //  The terms that are known settle it (findOverrun), so the
        //  wait does not end because one of them could not be read.
        const overrun = findOverrun(budget);

        if (overrun > 0) {
            return verdict(false, describeOverrun(name, budget, overrun));
        }

        return verdict(true, `${name} is pinned; its space is already held`);
    }

    if (budget.unknowns.length > 0) {
        return verdict(
            false,
            `loading ${name} needs a budget, but ${describeBudget(budget)}`,
            budget.configGap,
        );
    }

    //  Waited on, not refused at once: the load is let through as
    //  soon as no job holds a reservation.
    if (target.bytes === null) {
        return verdict(false, describeTargetGap(target));
    }

    const needed = formatGib(target.bytes);

    if (target.bytes > budget.roomBytes) {
        return verdict(
            false,
            `${name} needs ${needed} and can never fit: ` +
                describeRoom(budget),
            true,
        );
    }

    if (target.bytes > budget.freeBytes) {
        return verdict(
            false,
            `${name} needs ${needed}; ${describeBudget(budget)}`,
        );
    }

    return verdict(
        true,
        `${name} needs ${needed} and fits; ${describeBudget(budget)}`,
    );
}
