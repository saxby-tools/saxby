//  =====================================================================
//  NVIDIA memory probe (Linux)
//  =====================================================================
//  NOT YET RUN ON A REAL CARD. Written from nvidia-smi's documented
//  output and checked against fixtures only. The run on hardware is
//  still owed (issue #36).
//
//  A GPU card's memory is its own: fixed, and separate from system
//  RAM. No file under /proc or /sys reports an NVIDIA card's size;
//  the driver answers through nvidia-smi, so saxbyd starts it:
//
//    nvidia-smi --query-gpu=memory.total,memory.used
//        --format=csv,noheader,nounits
//
//  One line per card, two whole numbers in MiB: "4096, 312".
//
//  Ceiling: memory.total, when there is ONE card. The number includes
//  what the driver keeps for itself (memory.reserved), which the
//  broker's margin has to cover.
//
//  More than one card: the ceiling is UNKNOWN, and the reason lists
//  each card's size. The broker keeps one budget, and no one number
//  is true of two cards:
//
//    their sum       overstates free memory for any job or backend
//                    that uses a single card.
//    the smallest    cannot overstate. But the config can only lower
//                    a measured ceiling, never raise one, so a machine
//                    whose backend spreads one model across its cards
//                    would count more loaded than the ceiling, refuse
//                    every job, and have no setting to change that.
//
//  An unknown admits nothing until memory.ceiling_gib is set, by
//  someone who knows whether their jobs use one card or all of them.
//
//  Usage: memory.used, summed over every card, because the budget's
//  own terms are sums over every card. Observed only, never budgeted.
//
//  Every failure is an unknown with a reason: the program missing or
//  not on saxbyd's run list, no answer in time, a non-zero exit (9 is
//  "driver not loaded"), no card listed, "[N/A]" where a number
//  belongs, a total of 0. Never a zero ceiling, never free memory.
//
//  So is a number too large to be a card: one JavaScript cannot hold
//  exactly, such as a -1 printed as an unsigned 64-bit number, or one
//  past the 1 TiB a card is taken to hold (probes/count.js). Too high
//  is the worse error: jobs are admitted into memory that is not
//  there, and the config lowers a measured ceiling only for someone
//  who already knows it is wrong.
//
//  The probe is picked only where the driver is loaded, by a file
//  check on /proc/driver/nvidia (probes/detect.js), so a machine
//  without the driver never starts nvidia-smi. The check runs once,
//  when the probe is picked: a driver loaded after that is seen at the
//  next start.
//
//  Absolute path, matching saxbyd's --allow-run list exactly, so a
//  changed PATH cannot swap in another program. A distribution that
//  keeps nvidia-smi somewhere else gets an unknown that names this
//  path, and memory.ceiling_gib fills the gap.
//
//  ONE AT A TIME, AND STOPPED WHEN STUCK. An nvidia-smi that gives no
//  answer in time is sent SIGTERM, then SIGKILL after a short grace,
//  by its own handle. Readings that overlap share one run. A program
//  stuck inside the driver can outlive SIGKILL; while it does, no
//  other is started, so a card that has dropped off the bus collects
//  one stuck process and not one per reading (createRunner).
//
//  A reading made while a stuck one is there is marked
//  `ceilingBlocked`: the card was not looked at. Before this rule a
//  fresh nvidia-smi was started at every reading and might have
//  answered, so the broker must not treat "did not look" as it treats
//  "looked and failed": nothing stands in for a blocked reading, not
//  memory.ceiling_gib and not a total measured earlier, which may be
//  another card's (router memory/ceiling.js).
//
//  ONE MORE TRY. A run that gives no answer in time, or exits with an
//  error, is run once more inside the same reading: a card woken from
//  sleep may need longer than the limit once. Whether it then answers
//  the second time is for the run on hardware to show. A reading that
//  fails both times is marked `ceilingTransient`: the next job reads
//  again, so the broker says to try again, and to set
//  memory.ceiling_gib if it keeps failing. This probe keeps no total
//  from one reading to the next. A program that is missing, or output
//  that cannot be read, gets no second try and no mark: it would say
//  the same again. Neither does a run beside a stuck program, which
//  would start nothing.

import { BYTES_PER_MIB, formatGib } from "../units.js";
import { MAX_CARD_BYTES, parseCount, quote } from "./count.js";
import { lookForNvidiaDriver } from "./detect.js";

const NVIDIA_SMI_PATH = "/usr/bin/nvidia-smi";

const QUERY_ARGS = [
    "--query-gpu=memory.total,memory.used",
    "--format=csv,noheader,nounits",
];

//  nvidia-smi answers in well under a second, or in a few when it has
//  to wake a sleeping card. It is also known to hang when a card has
//  dropped off the bus, and a probe that never answers would hold
//  every budget decision, and the boot, with it.
const TIMEOUT_MS = 5000;

//  A program out of time is sent SIGTERM. One still running this long
//  after is sent SIGKILL, and is given this long again to be gone.
const KILL_GRACE_MS = 1000;

const MS_PER_S = 1000;

const SIGTERM = "SIGTERM";
const SIGKILL = "SIGKILL";

//  What a wait resolves to when its time ran out first.
const NO_ANSWER = Symbol("no answer");

//  What is said of a program that is still there after both signals.
const STILL_RUNNING = "is still running after SIGKILL";

//  Why no program is started while one that was not stopped is still
//  there: a second one would only get stuck beside it. The sentence
//  ends with what is known of the first (describeLeftBehind).
const NOT_STARTED = "was not started: the one before it gave no answer and";

const FIELDS_PER_CARD = 2;

const TOTAL_SOURCE = "nvidia-smi memory.total";
const USED_SOURCE = "nvidia-smi memory.used";

const NO_CARD = "nvidia-smi listed no card";

//  Why Deno could not start the program, by the error's name. Any
//  other error is reported by that name.
const START_PROBLEMS = {
    NotFound: "is not there",
    NotCapable: "is not on the --allow-run list",
};

function parseCard(line) {
    const fields = line.split(",").map((field) => field.trim());

    if (fields.length !== FIELDS_PER_CARD) {
        return { line, totalBytes: null, usedBytes: null };
    }

    return {
        line,
        totalBytes: parseCount(fields[0], BYTES_PER_MIB),
        usedBytes: parseCount(fields[1], BYTES_PER_MIB),
    };
}

/**
 * Reads the query's output: one line per card, total then used, in
 * MiB. A field that is not a whole number, such as "[N/A]", reads as
 * null. So does one too large for JavaScript to hold exactly, and
 * every field of a line with the wrong shape.
 * @param {string} text
 * @returns {{ line: string, totalBytes: number | null,
 *     usedBytes: number | null }[]}
 */
export function parseCards(text) {
    const cards = [];

    for (const line of text.split("\n")) {
        const trimmed = line.trim();

        if (trimmed === "") {
            continue;
        }

        cards.push(parseCard(trimmed));
    }

    return cards;
}

function firstLine(text) {
    for (const line of text.split("\n")) {
        const trimmed = line.trim();

        if (trimmed !== "") {
            return trimmed;
        }
    }

    return null;
}

//  `transient` says the same run may work next time: the program was
//  there and allowed, and gave no answer. One that is missing, or off
//  the run list, fails the same way every time. `stuck` says a
//  program that could not be stopped is still there, so nothing is
//  started until it goes.
function failedRun(problem, transient = false, stuck = false) {
    return { code: -1, stdout: "", stderr: "", problem, transient, stuck };
}

function describeStartError(err) {
    const known = START_PROBLEMS[err.name];

    if (known) {
        return known;
    }

    return `could not be started (${err.name})`;
}

//  The one place a program is started. What comes back is the
//  program's own handle: its output once it ends, and a way to signal
//  it. Signalling a child through its handle needs no more than the
//  --allow-run entry that let it start, where Deno.kill(pid) would
//  need --allow-run with no list at all (AGENTS.md).
function startProgram(path, args) {
    const child = new Deno.Command(path, {
        args,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
    }).spawn();

    return {
        output: child.output(),
        kill: (signal) => child.kill(signal),
    };
}

//  Resolves to NO_ANSWER once `ms` have passed.
function expiry(ms) {
    const timeout = AbortSignal.timeout(ms);

    return new Promise((resolve) => {
        timeout.addEventListener("abort", () => resolve(NO_ANSWER), {
            once: true,
        });
    });
}

//  Whether a program ended within `ms`.
async function endsWithin(ended, ms) {
    const first = await Promise.race([ended, expiry(ms)]);

    return first !== NO_ANSWER;
}

//  Sends a program a signal by its own handle. Returns null when it
//  was sent, and when the program had already exited, which Deno
//  reports by throwing a TypeError. Any other refusal comes back by
//  name, so that nothing is said to be "still running after SIGKILL"
//  that was never sent one.
function signalChild(child, signal) {
    try {
        child.kill(signal);
    } catch (err) {
        if (err instanceof TypeError) {
            return null;
        }

        return err.name;
    }

    return null;
}

//  What is known of a program that is still there after its graces.
function describeLeftBehind(killRefusal) {
    if (killRefusal === null) {
        return STILL_RUNNING;
    }

    return `is still running: SIGKILL could not be sent (${killRefusal})`;
}

function readOutput(output) {
    const decoder = new TextDecoder();

    return {
        code: output.code,
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
        problem: null,
        transient: false,
        stuck: false,
    };
}

/**
 * Makes the function that runs a program and returns its exit code
 * and output. That function never throws, and never waits past the
 * time limit plus two graces: a program that cannot start, is not on
 * the permission list or does not answer in time comes back with
 * `problem` saying which, so one failed reading never stops a budget.
 *
 * A program out of time is stopped, not left: SIGTERM, then SIGKILL
 * after the grace, each sent to the child by its own handle. One
 * stuck inside the driver may outlive SIGKILL too, since no signal
 * lands until the driver lets go. That one is left behind, and until
 * it is gone nothing else is started: every run says why instead.
 *
 * One run at a time. A caller that asks while a run is in flight is
 * given that run's answer, so a runner is for one query only, asked
 * the same way each time.
 *
 * Each runner keeps its own state, so a test makes its own. Exported
 * for the tests.
 * @param {typeof startProgram} [start] - Injected by tests.
 * @param {{ timeoutMs?: number, graceMs?: number }} [limits] -
 *     Injected by tests.
 * @returns {(path: string, args: string[]) => Promise<{ code: number,
 *     stdout: string, stderr: string, problem: string | null,
 *     transient: boolean, stuck: boolean }>}
 */
export function createRunner(start = startProgram, limits = {}) {
    const timeoutMs = limits.timeoutMs ?? TIMEOUT_MS;
    const graceMs = limits.graceMs ?? KILL_GRACE_MS;

    //  The run in flight, or null.
    let running = null;

    //  What is known of a program that is still there after its
    //  graces, or null while there is none.
    let leftBehind = null;

    //  Stops a program that ran out of time: asked first, then made
    //  to. `ended` settles when the program's output closes, which
    //  for a program that starts no children of its own, as
    //  nvidia-smi does not, is when it is gone.
    async function stopChild(child, ended) {
        signalChild(child, SIGTERM);

        if (await endsWithin(ended, graceMs)) {
            return;
        }

        const killRefusal = signalChild(child, SIGKILL);

        if (await endsWithin(ended, graceMs)) {
            return;
        }

        leftBehind = describeLeftBehind(killRefusal);

        ended.then(() => {
            leftBehind = null;
        });
    }

    function describeNoAnswer() {
        const waited = `gave no answer in ${timeoutMs / MS_PER_S} s`;

        if (leftBehind !== null) {
            return `${waited} and ${leftBehind}`;
        }

        return waited;
    }

    async function runOnce(path, args) {
        if (leftBehind !== null) {
            return failedRun(`${NOT_STARTED} ${leftBehind}`, true, true);
        }

        let child;

        try {
            child = start(path, args);
        } catch (err) {
            return failedRun(describeStartError(err));
        }

        //  Settles either way and never rejects, so a program that
        //  fails after its wait has ended surfaces nowhere.
        const ended = child.output.then(
            (output) => ({ output, error: null }),
            (error) => ({ output: null, error }),
        );

        const first = await Promise.race([ended, expiry(timeoutMs)]);

        if (first === NO_ANSWER) {
            await stopChild(child, ended);

            return failedRun(describeNoAnswer(), true, leftBehind !== null);
        }

        if (first.error !== null) {
            return failedRun(describeStartError(first.error));
        }

        return readOutput(first.output);
    }

    return function run(path, args) {
        if (running !== null) {
            return running;
        }

        running = runOnce(path, args).finally(() => {
            running = null;
        });

        return running;
    };
}

/**
 * The runner saxbyd and the CLI read the card with: one for the life
 * of the program, so the one-at-a-time rule holds across readings.
 */
const runProgram = createRunner();

//  Why the run gave nothing to read, or null when it gave output.
function describeFailure(result) {
    if (result.problem !== null) {
        return `${NVIDIA_SMI_PATH} ${result.problem}`;
    }

    if (result.code === 0) {
        return null;
    }

    const said = firstLine(result.stdout) ?? firstLine(result.stderr);

    if (said === null) {
        return `${NVIDIA_SMI_PATH} exited ${result.code}`;
    }

    return `${NVIDIA_SMI_PATH} exited ${result.code}: ${quote(said)}`;
}

//  Whether a run failed in a way the next run may not: it gave no
//  answer in time, or it ran and exited with an error. Output that
//  cannot be read is not one of these: the program answered, and
//  would say the same again.
function isTransient(result) {
    if (result.problem !== null) {
        return result.transient === true;
    }

    return result.code !== 0;
}

//  Whether to run once more inside the same reading: the run failed
//  in a way the next may not, and no stuck program is in the way.
//  Beside a stuck one the runner starts nothing, so a second try
//  would not be one, and "tried twice" would not be true.
function shouldRunAgain(result) {
    if (result.stuck) {
        return false;
    }

    return isTransient(result);
}

//  A reading with both halves unknown, for one reason, marked by what
//  kind of unknown it is (MemoryReading in probes/index.js):
//
//    ceilingBlocked    a stuck program is in the way, and the card was
//                      not looked at or gave nothing.
//    ceilingTransient  the card was looked at and the look failed this
//                      time; the next reading looks again.
//    neither           it would fail the same way every time.
function unreadReading(reason, result) {
    const reading = {
        ceilingBytes: null,
        ceilingSource: reason,
        usedBytes: null,
        usedSource: reason,
    };

    if (result.stuck) {
        return { ...reading, ceilingBlocked: true };
    }

    if (isTransient(result)) {
        return { ...reading, ceilingTransient: true };
    }

    return reading;
}

function readCeiling(cards) {
    if (cards.length === 0) {
        return { ceilingBytes: null, ceilingSource: NO_CARD };
    }

    const unread = cards.find((card) => card.totalBytes === null);

    if (unread) {
        return {
            ceilingBytes: null,
            ceilingSource: `nvidia-smi gave ${quote(unread.line)} where ` +
                `a card's total and used MiB belong`,
        };
    }

    const empty = cards.find((card) => card.totalBytes === 0);

    if (empty) {
        return {
            ceilingBytes: null,
            ceilingSource: `nvidia-smi reports a card with a ` +
                `memory.total of 0`,
        };
    }

    const tooLarge = cards.find((card) => card.totalBytes > MAX_CARD_BYTES);

    if (tooLarge) {
        return {
            ceilingBytes: null,
            ceilingSource: `nvidia-smi gave ${quote(tooLarge.line)}, a ` +
                `total past the ${formatGib(MAX_CARD_BYTES)} one card ` +
                `is taken to hold`,
        };
    }

    if (cards.length > 1) {
        const sizes = cards.map((card) => formatGib(card.totalBytes));

        return {
            ceilingBytes: null,
            ceilingSource: `nvidia-smi lists ${cards.length} cards ` +
                `(${sizes.join(", ")}), and one budget cannot stand ` +
                `for all of them`,
        };
    }

    return { ceilingBytes: cards[0].totalBytes, ceilingSource: TOTAL_SOURCE };
}

function readUsage(cards) {
    if (cards.length === 0) {
        return { usedBytes: null, usedSource: NO_CARD };
    }

    const unread = cards.find((card) => card.usedBytes === null);

    if (unread) {
        return {
            usedBytes: null,
            usedSource: `nvidia-smi gave ${quote(unread.line)} where a ` +
                `card's total and used MiB belong`,
        };
    }

    const tooLarge = cards.find((card) => card.usedBytes > MAX_CARD_BYTES);

    if (tooLarge) {
        return {
            usedBytes: null,
            usedSource: `nvidia-smi gave ${quote(tooLarge.line)}, more ` +
                `in use than the ${formatGib(MAX_CARD_BYTES)} one card ` +
                `is taken to hold`,
        };
    }

    const usedBytes = cards.reduce((sum, card) => sum + card.usedBytes, 0);

    if (cards.length > 1) {
        return {
            usedBytes,
            usedSource: `${USED_SOURCE}, summed over ${cards.length} cards`,
        };
    }

    return { usedBytes, usedSource: USED_SOURCE };
}

/**
 * The NVIDIA probe: one card's total and used memory from nvidia-smi,
 * run by absolute path. Static only, so MEMORY_PROBES holds the class
 * itself and nothing is constructed.
 */
export class NvidiaMemoryProbe {
    /** The short name code picks this probe by. */
    static id = "nvidia";

    /** The name shown to people. */
    static displayName = "Linux (NVIDIA)";

    /**
     * memory.ceiling_gib may lower this probe's ceiling: the broker
     * counts the smaller of the two. A card's total is the hardware's
     * own number and nothing else reads it from here, so whoever
     * wants the broker to count less of the card can say so
     * (MemoryProbe in probes/index.js).
     */
    static configLowersCeiling = true;

    /**
     * Whether this is the probe for this machine: Linux, with the
     * NVIDIA driver loaded. A file check, so nothing is started. A
     * look that could not be made is a no here; the fallback probe
     * says why (probes/linux.js).
     * @param {string} [os] - Injected by tests.
     * @param {typeof lookForNvidiaDriver} [look] - Injected by tests.
     * @returns {boolean}
     */
    static isSupported(os = Deno.build.os, look = lookForNvidiaDriver) {
        if (os !== "linux") {
            return false;
        }

        return look().found;
    }

    /**
     * One reading of the card's total and used memory. Never throws:
     * a run that fails leaves both halves null, and output that
     * cannot be read leaves that half null, each with the reason in
     * its source field.
     *
     * A run that gives no answer in time, or exits with an error, is
     * tried once more before the reading is called unknown: a card
     * woken from sleep may need longer than the limit once. If that
     * fails too, the reading carries `ceilingTransient`, since the
     * next reading looks again. A reading with a stuck program in the
     * way carries `ceilingBlocked` instead, and is not tried again
     * beside it. This probe keeps no total from an earlier reading to
     * stand in for this one.
     * @param {typeof runProgram} [run] - Injected by tests.
     * @returns {Promise<import("./index.js").MemoryReading>}
     */
    static async read(run = runProgram) {
        let result = await run(NVIDIA_SMI_PATH, QUERY_ARGS);
        let tries = 1;

        if (shouldRunAgain(result)) {
            result = await run(NVIDIA_SMI_PATH, QUERY_ARGS);
            tries = 2;
        }

        const failure = describeFailure(result);

        if (failure !== null) {
            const reason = tries > 1 ? `${failure}, tried twice` : failure;

            return unreadReading(reason, result);
        }

        const cards = parseCards(result.stdout);

        return {
            ...readCeiling(cards),
            ...readUsage(cards),
        };
    }
}
