//  =====================================================================
//  The broker's boot lines
//  =====================================================================
//  What saxbyd prints about the memory budget when it starts, and
//  again when a saved config moves a pin or a size. main.js prints
//  them (startBroker, announceBroker). The text is built here, so each
//  line has a test: a boot warning was once undone in review, and
//  nothing failed.
//
//  Each function builds one line, or one group of lines, and returns
//  the text alone: null, or an empty list, when there is nothing to
//  say. Which of console.log and console.warn prints it is main.js's
//  call. What the first line says of the ceiling is worded in
//  ceiling.js, beside the refusal's own sentences about it.
//
//  Two kinds of line. A note is a normal state worth reading at boot.
//  A warning starts with ⚠️ and names a state that refuses jobs now.

import { formatGib } from "@saxby/core";
import { describeBootCeiling, describeMarginGap } from "./ceiling.js";

//  Every line under the first is indented to sit beneath it.
const INDENT = "   ";

const WARNING = "⚠️  ";

/**
 * The first line: the ceiling, or why there is none and what to do
 * about it, and the margin. A note, whatever the ceiling: on a
 * machine nothing can measure, unknown is the normal state.
 * @param {ReturnType<typeof import("./budget.js").computeBudget>}
 *     budget
 * @returns {string}
 */
export function describeCeilingLine(budget) {
    return `🧮 Memory broker: ceiling ${describeBootCeiling(budget)}, ` +
        `margin ${formatGib(budget.marginBytes)}`;
}

function describePinned(term) {
    if (term.bytes === null) {
        return `${term.model} (size unknown)`;
    }

    return `${term.model} ${formatGib(term.bytes)} (${term.source})`;
}

/**
 * The note that lists every pinned model with its size and where the
 * size came from, in the budget's order. A model with no known size
 * says so here, and gets a warning of its own as well.
 * @param {{ model: string, bytes: number | null, source: string }[]}
 *     pinned - The budget's pinned terms.
 * @returns {string | null} Null when nothing is pinned.
 */
export function describePinnedLine(pinned) {
    if (pinned.length === 0) {
        return null;
    }

    return `${INDENT}pinned: ${pinned.map(describePinned).join(", ")}`;
}

/**
 * The note for a backend that did not answer at boot. Both of the
 * broker's questions go to the one backend, so one line covers both,
 * and what is loaded is named first. Only a note: the backend is
 * read again at every decision.
 * @param {{ residencyError: string | null,
 *     runnersError: string | null }} budget
 * @returns {string | null} Null when the backend answered both.
 */
export function describeBackendLine(budget) {
    const unanswered = budget.residencyError ?? budget.runnersError;

    if (unanswered === null) {
        return null;
    }

    return `${INDENT}backend not answering yet: ${unanswered}`;
}

//  A model on the MLX runner with no size_gib that is refusing
//  nothing yet: not pinned, and not loaded.
function isUnsizedAtRest(entry) {
    if (entry.pinned) {
        return false;
    }

    return !entry.loaded;
}

/**
 * The two notes for models on Ollama's MLX runner that have no
 * size_gib and are refusing nothing yet. Notes, not warnings: it is
 * how Ollama runs every safetensors model, so it is a normal state,
 * and no job is refused until one of them loads. One that is pinned
 * or loaded is left out, because it is refusing jobs now and gets a
 * warning instead.
 * @param {{ model: string, pinned: boolean, loaded: boolean }[]}
 *     unsized - The broker snapshot's `unsized` list.
 * @returns {string[]} Two lines, or none.
 */
export function describeUnsizedAtRest(unsized) {
    const atRest = unsized.filter(isUnsizedAtRest);

    if (atRest.length === 0) {
        return [];
    }

    const names = atRest.map((entry) => entry.model).join(", ");

    return [
        `${INDENT}on Ollama's MLX runner with no size_gib: ${names}`,
        `${INDENT}jobs are refused while one of them is loaded; give ` +
        `each size_gib (docs/memory-broker.md)`,
    ];
}

/**
 * The warning for a gap that refuses every job until the config or a
 * load fixes it, such as a pinned model with no known size.
 * @param {string} gap - The sentence that names the gap and its fix,
 *     as budget.js words it (describePinnedGap).
 * @returns {string}
 */
export function warnUntilFixed(gap) {
    return `${WARNING}Jobs will be refused until this is fixed: ${gap}`;
}

/**
 * The warning for a margin at or above the ceiling, which refuses
 * every job until it is lowered. The default margin does this to a
 * card of 8 GiB or less.
 * @param {ReturnType<typeof import("./budget.js").computeBudget>}
 *     budget
 * @returns {string | null} Null when the margin leaves room, or when
 *     there is no ceiling to judge it by.
 */
export function warnNoRoom(budget) {
    const gap = describeMarginGap(budget);

    if (gap === null) {
        return null;
    }

    return warnUntilFixed(gap);
}

/**
 * The warning for a loaded model the budget cannot count. Jobs are
 * refused for as long as it stays loaded.
 * @param {string} gap - The sentence that names the model and why,
 *     as budget.js words it (describeLoadedGap).
 * @returns {string}
 */
export function warnWhileLoaded(gap) {
    return `${WARNING}Jobs will be refused while this is loaded: ${gap}`;
}

/**
 * The warning for measured sizes that could not be read from the
 * decision log. The boot goes on: without them the broker only knows
 * less, which makes it more careful.
 * @param {Error} error
 * @returns {string}
 */
export function warnSizesUnavailable(error) {
    return `${WARNING}Model sizes unavailable: ${error.message}`;
}
