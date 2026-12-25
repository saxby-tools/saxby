//  =====================================================================
//  saxby reserve: running a job inside a reservation
//  =====================================================================
//  1. Ask saxbyd for the memory. The request is held open while saxbyd
//     waits for room. Ctrl-C here stops the wait; nothing has run.
//  2. Put the reservation's size and each limiter's cap in the job's
//     environment, and a limiter's wrapper, such as systemd-run, in
//     front of the job's command.
//  3. Start the job, tell saxbyd its pid, and check in every heartbeat
//     interval. A 404 means saxbyd restarted: register again.
//  4. When the job exits, release the reservation and exit with the
//     job's own code.
//
//  FAIL CLOSED: if saxbyd can't be asked, or answers anything but yes,
//  the job does not run. --no-broker runs it anyway, loudly.
//
//  Signals while the job runs: SIGTERM is passed on to the job. SIGINT
//  and SIGHUP from a terminal already reach the job through its
//  process group, so the wrapper only absorbs them; passing them on
//  would send a second Ctrl-C to a job that is still cleaning up.
//
//  Every outside effect (HTTP, spawning, signals, timers, output) is
//  passed in, so tests run the whole flow with fakes.

import { formatGib, gibToBytes } from "@saxby/core";
import { BrokerUnreachable } from "./client.js";

//  Exit codes. The job's own code passes through; these are the
//  wrapper's, from sysexits.h where one fits, so a skill can tell
//  "try later" (75) from "no broker" (69).

/** saxbyd rejected the request itself: a bad size or a bad flag. */
export const EXIT_USAGE = 2;

/**
 * saxbyd could not be asked, or has no broker, so the job did not
 * run. sysexits.h EX_UNAVAILABLE.
 */
export const EXIT_UNAVAILABLE = 69;

/**
 * The broker refused the reservation within the wait: memory may
 * free up, so try later. sysexits.h EX_TEMPFAIL.
 */
export const EXIT_TEMPFAIL = 75;

/** The command could not be started. The shell's own code for it. */
export const EXIT_NOT_FOUND = 127;

/** Ctrl-C while waiting for the reservation; nothing ran. */
export const EXIT_INTERRUPTED = 130;

/**
 * The environment variable holding the reservation's size, in whole
 * bytes, for a job that must cap itself. MLX reads no environment
 * variable for its limit, so an MLX script calls mx.set_memory_limit
 * with this (docs/memory-broker.md).
 */
export const RESERVED_BYTES_VAR = "SAXBY_RESERVED_BYTES";

const MS_PER_S = 1000;

const PREFIX = "saxby reserve:";

//  ---------------------------------------------------------------------
//  Helpers
//  ---------------------------------------------------------------------

function errorMessage(reply) {
    return reply.body?.error?.message ?? `HTTP ${reply.status}`;
}

//  A limiter that can't apply says why and is skipped. The job still
//  runs, under its reservation and without that cap.
function sayNotSet(limiter, problem, deps) {
    deps.say(`⚠️  ${PREFIX} ${limiter.displayName} not set: ${problem}.`);
}

//  Adds one limiter's variables to the job's environment.
function applyEnvironment(limiter, limitPlan, env, deps) {
    const result = limiter.environment(limitPlan);

    if (result.problem) {
        sayNotSet(limiter, result.problem, deps);
        return;
    }

    Object.assign(env, result.env);

    const pairs = Object.entries(result.env)
        .map(([name, value]) => `${name}=${value}`)
        .join(" ");

    deps.say(`${PREFIX} ${limiter.displayName}: ${pairs}`);
}

//  One limiter's wrapper: the program and arguments that go in front
//  of the job's command, or nothing when it can't apply.
function applyWrap(limiter, limitPlan, deps) {
    const result = limiter.wrap(limitPlan);

    if (result.problem) {
        sayNotSet(limiter, result.problem, deps);
        return [];
    }

    deps.say(`${PREFIX} ${limiter.displayName}: ${result.summary}`);

    return result.prefix;
}

/**
 * What caps the job: its environment and what goes in front of its
 * command. The environment holds the reservation's size, for a job
 * that caps itself, then each limiter's variables, merged. A limiter
 * caps through the environment, through a wrapper, or both
 * (limiters/index.js); a later limiter's wrapper goes outside an
 * earlier one's.
 * @param {number} reservedBytes
 * @param {{ bytes: number | null, source: string | null }} ceiling
 * @returns {{ env: Record<string, string>, prefix: string[] }}
 */
function buildLimits(reservedBytes, ceiling, deps) {
    const limitPlan = {
        reservedBytes,
        ceilingBytes: ceiling.bytes,
        ceilingSource: ceiling.source,
    };

    const env = { [RESERVED_BYTES_VAR]: String(reservedBytes) };

    let prefix = [];

    for (const limiter of deps.limiters) {
        if (limiter.environment) {
            applyEnvironment(limiter, limitPlan, env, deps);
        }

        if (limiter.wrap) {
            prefix = [...applyWrap(limiter, limitPlan, deps), ...prefix];
        }
    }

    return { env, prefix };
}

/**
 * Routes SIGINT, SIGTERM and SIGHUP for the wrapper's whole life, so
 * there is never a moment with no listener and the default action
 * (exit) leaves a job behind.
 */
function routeSignals(deps) {
    const state = { onStop: null, child: null };

    function stop() {
        state.onStop?.();
    }

    function passOn(signal) {
        if (state.child) {
            state.child.kill(signal);
            return;
        }

        stop();
    }

    const removers = [
        deps.onSignal("SIGINT", () => {
            if (!state.child) {
                stop();
            }
        }),
        deps.onSignal("SIGHUP", () => {
            if (!state.child) {
                stop();
            }
        }),
        deps.onSignal("SIGTERM", () => passOn("SIGTERM")),
    ];

    return {
        state,
        remove: () => {
            for (const remove of removers) {
                remove();
            }
        },
    };
}

//  ---------------------------------------------------------------------
//  The running job's session with saxbyd
//  ---------------------------------------------------------------------

function createSession(plan, deps, reservation, intervalS) {
    let childPid = null;
    let stopBeats = null;
    let inflight = Promise.resolve();
    let finished = false;
    let warned = false;

    async function registerAgain() {
        if (finished) {
            return;
        }

        let reply;

        try {
            reply = await deps.client.create({
                id: reservation.id,
                gib: plan.gib,
                pid: deps.pid,
                child_pid: childPid,
                label: plan.label,
                timeout_s: 0,
                reregister: true,
            });
        } catch {
            return;
        }

        if (reply.status === 201) {
            deps.say(`${PREFIX} saxbyd restarted; the job is registered again`);
            return;
        }

        //  A refusal here is a 400 or a 503 that the next heartbeat
        //  would only meet again, as a 404 and the same refusal, every
        //  interval for the life of the job. Say it once and stop
        //  checking in; release at the end still runs and is harmless.
        deps.say(
            `⚠️  ${PREFIX} saxbyd would not take the job back: ` +
                `${errorMessage(reply)}\n` +
                `   The job keeps running, but saxbyd no longer counts ` +
                `its memory, and it will not be asked again.`,
        );

        stopBeats?.();
    }

    async function beat() {
        if (finished) {
            return;
        }

        let reply;

        try {
            reply = await deps.client.heartbeat(reservation.id, childPid);
        } catch {
            if (!warned) {
                deps.say(
                    `⚠️  ${PREFIX} saxbyd stopped answering. The job ` +
                        `keeps running and registers again when saxbyd ` +
                        `is back.`,
                );
                warned = true;
            }

            return;
        }

        warned = false;

        if (reply.status === 404) {
            await registerAgain();
        }
    }

    function beatOnce() {
        inflight = inflight.then(beat);

        return inflight;
    }

    function started(pid) {
        childPid = pid;
        beatOnce();
        stopBeats = deps.every(intervalS * MS_PER_S, beatOnce);
    }

    //  A check-in still in flight could otherwise register the job
    //  again after it has been released.
    async function finish() {
        stopBeats?.();
        finished = true;

        await inflight;

        try {
            await deps.client.release(reservation.id);
        } catch {
            //  saxbyd reaps it once the pids are gone.
        }
    }

    return { started, finish };
}

//  ---------------------------------------------------------------------
//  Running the job
//  ---------------------------------------------------------------------

async function runChild(plan, limits, deps, signals, session) {
    //  The command and each argument stay separate from end to end, so
    //  a space in one needs no quoting. With a wrapper in front, the
    //  wrapper is what starts, and the job's command is its argument.
    const [program, ...args] = [
        ...limits.prefix,
        plan.command,
        ...plan.args,
    ];

    let child;

    try {
        child = deps.spawn(program, args, limits.env);
    } catch (err) {
        deps.say(`${PREFIX} could not start '${program}': ${err.message}`);
        await session?.finish();

        return EXIT_NOT_FOUND;
    }

    signals.state.child = child;
    session?.started(child.pid);

    const status = await child.status;

    await session?.finish();

    //  Deno reports a job killed by a signal as 128 + its number,
    //  the shell's convention, so the code passes through as is.
    return status.code;
}

async function runWithoutBroker(plan, deps, signals) {
    deps.say(
        `⚠️  ${PREFIX} --no-broker: saxbyd is NOT told about this job.\n` +
            `   Model loads will not wait for it, and nothing stops it ` +
            `from pushing GPU memory past the ceiling.\n` +
            `   An uncapped GPU job can freeze or panic a Mac.`,
    );

    const reading = deps.probe ? await deps.probe.read() : null;

    const ceiling = {
        bytes: reading?.ceilingBytes ?? null,
        source: reading?.ceilingSource ?? null,
    };

    const limits = buildLimits(gibToBytes(plan.gib), ceiling, deps);

    return await runChild(plan, limits, deps, signals, null);
}

function refuse(reply, deps) {
    if (reply.status === 503) {
        deps.say(`${PREFIX} refused: ${errorMessage(reply)}`);
        return EXIT_TEMPFAIL;
    }

    if (reply.status === 400) {
        deps.say(
            `${PREFIX} saxbyd rejected the request: ${errorMessage(reply)}`,
        );
        return EXIT_USAGE;
    }

    //  An older saxbyd has no reservations route; its catch-all sends
    //  the request to Ollama, which answers 404.
    if (reply.status === 404) {
        deps.say(
            `${PREFIX} refusing to run: the saxbyd on port ${deps.port} ` +
                `has no memory broker. Is it older than this saxby?`,
        );
        return EXIT_UNAVAILABLE;
    }

    deps.say(
        `${PREFIX} refusing to run: saxbyd answered ${errorMessage(reply)}`,
    );

    return EXIT_UNAVAILABLE;
}

async function runWithBroker(plan, deps, signals) {
    const controller = new AbortController();

    signals.state.onStop = () => controller.abort();

    deps.say(
        `${PREFIX} asking saxbyd for ${formatGib(gibToBytes(plan.gib))} ` +
            `(waits up to ${plan.timeoutS} s)`,
    );

    let reply;

    try {
        reply = await deps.client.create({
            gib: plan.gib,
            pid: deps.pid,
            label: plan.label,
            timeout_s: plan.timeoutS,
        }, controller.signal);
    } catch (err) {
        if (err.name === "AbortError") {
            deps.say(`${PREFIX} stopped while waiting; nothing ran`);
            return EXIT_INTERRUPTED;
        }

        if (err instanceof BrokerUnreachable) {
            deps.say(
                `${PREFIX} refusing to run: ${err.message}\n` +
                    `   Without the broker nothing keeps this job from ` +
                    `filling GPU memory beside the loaded models.\n` +
                    `   Start saxbyd, or run anyway with --no-broker.`,
            );
            return EXIT_UNAVAILABLE;
        }

        throw err;
    }

    signals.state.onStop = null;

    if (reply.status !== 201) {
        return refuse(reply, deps);
    }

    const body = reply.body;
    const waited = Math.round((body.waited_ms ?? 0) / MS_PER_S);

    deps.say(
        `${PREFIX} reserved ${formatGib(body.reservation.bytes)}` +
            (waited > 0 ? ` after waiting ${waited} s` : ""),
    );

    const limits = buildLimits(
        body.reservation.bytes,
        { bytes: body.ceiling_bytes, source: body.ceiling_source ?? null },
        deps,
    );

    const session = createSession(
        plan,
        deps,
        body.reservation,
        body.heartbeat_interval_s,
    );

    return await runChild(plan, limits, deps, signals, session);
}

/**
 * Runs one job inside a reservation.
 * @param {{ gib: number, timeoutS: number, label: string | null,
 *     command: string, args: string[], useBroker: boolean }} plan
 * @param {Object} deps - See reserve.js for the real ones.
 * @returns {Promise<number>} The exit code.
 */
export async function runReserved(plan, deps) {
    const signals = routeSignals(deps);

    try {
        if (!plan.useBroker) {
            return await runWithoutBroker(plan, deps, signals);
        }

        return await runWithBroker(plan, deps, signals);
    } finally {
        signals.remove();
    }
}
