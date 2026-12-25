//  =====================================================================
//  Request tracing
//  =====================================================================
//  Deliberately SEPARATE from the Milestone 4 decision log. The log is
//  a durable, queryable record for analysis. This is ephemeral stdout
//  for a human watching a terminal right now. They answer different
//  questions and they should not share a code path.
//
//  Verbosity:
//    off      normal one-line summary per request
//    verbose  full lifecycle: ingest, extract, resolve, proxy, done
//    trace    verbose plus abstention reasons and feature evidence
//
//  Enable with SAXBY_VERBOSE=1 / SAXBY_TRACE=1, or --verbose /
//  --trace on the daemon.

const LEVEL_OFF = 0;
const LEVEL_VERBOSE = 1;
const LEVEL_TRACE = 2;

//  Request ids: `req_` and 16 hex characters, 64 random bits.
//
//  The id does two jobs. It tells concurrent requests apart in a
//  scrollback, and it is stored: on the request's decision_log row and
//  on its memory_events rows, where it is the join between the two
//  tables (log/schema.js). The second job sets the width. Through
//  v0.9.10 the id was 4 characters, 16 bits, sized for the scrollback
//  alone, and one log of 29,047 rows held 23,449 distinct ids. At 64
//  bits the chance that any two of ten million rows share an id is
//  about 3 in a million.
//
//  Every id is the same length, so the stage names in the lines below
//  still line up.
const ID_PREFIX = "req_";
const ID_BYTES = 8;
const HEX_RADIX = 16;
const HEX_PER_BYTE = 2;

let currentLevel = LEVEL_OFF;

/**
 * Resolves verbosity from flags and environment, flags winning.
 */
export function initTracing(args = []) {
    if (args.includes("--trace")) {
        currentLevel = LEVEL_TRACE;
        return currentLevel;
    }

    if (args.includes("--verbose")) {
        currentLevel = LEVEL_VERBOSE;
        return currentLevel;
    }

    if (args.includes("-v")) {
        currentLevel = LEVEL_VERBOSE;
        return currentLevel;
    }

    if (Deno.env.get("SAXBY_TRACE")) {
        currentLevel = LEVEL_TRACE;
        return currentLevel;
    }

    if (Deno.env.get("SAXBY_VERBOSE")) {
        currentLevel = LEVEL_VERBOSE;
        return currentLevel;
    }

    currentLevel = LEVEL_OFF;

    return currentLevel;
}

/**
 * Whether each request's lifecycle is being printed, so main.js can
 * skip the one-line summary that would repeat it.
 * @returns {boolean}
 */
export function isVerbose() {
    return currentLevel >= LEVEL_VERBOSE;
}

function newRequestId() {
    const bytes = crypto.getRandomValues(new Uint8Array(ID_BYTES));

    let id = ID_PREFIX;

    for (const byte of bytes) {
        id += byte.toString(HEX_RADIX).padStart(HEX_PER_BYTE, "0");
    }

    return id;
}

function emit(id, stage, detail) {
    console.log(`[${id}] ${stage.padEnd(7)} ${detail}`);
}

/**
 * Creates a tracer bound to one request.
 */
export function startTrace(label) {
    const id = newRequestId();
    const startedAt = performance.now();

    let firstByteAt = null;

    function elapsed() {
        return Math.round(performance.now() - startedAt);
    }

    return {
        id,

        ingest(body) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            const messages = body.messages || [];
            const stream = body.stream === undefined
                ? "unset"
                : String(body.stream);

            emit(
                id,
                "INGEST",
                `model=${body.model || "(none)"} msgs=${messages.length} ` +
                    `stream=${stream} label=${label}`,
            );
        },

        //  Fields Saxby added from `client_defaults`.
        defaults(signature, added) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            const fields = Object.entries(added)
                .map(([field, value]) => `${field}=${value}`)
                .join(" ");

            emit(id, "DEFAULT", `client=${signature} ${fields}`);
        },

        //  The time note (prefix/apply.js): what the user messages
        //  were stamped with, or why it was the arrival time.
        note(detail) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            emit(id, "NOTE", detail);
        },

        //  How many messages had their audio parts moved ahead of
        //  the rest (pipeline/audio-first.js). A count, like the
        //  log's: nothing from a message.
        audio(moved) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            emit(id, "AUDIO", `moved first messages=${moved}`);
        },

        extract(extracted) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            const tags = extracted.tags.length > 0
                ? extracted.tags.join(",")
                : "(none)";

            emit(
                id,
                "EXTRACT",
                `override=${extracted.override || "null"} tags=[${tags}] ` +
                    `tokens~${extracted.metrics.estimatedTokens}`,
            );

            if (currentLevel < LEVEL_TRACE) {
                return;
            }

            const featureNames = Object.keys(extracted.features);
            const shown = featureNames.length > 0
                ? featureNames.join(",")
                : "(none)";

            emit(id, "FEATURE", shown);
        },

        resolve(decision) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            emit(
                id,
                "RESOLVE",
                `tier=${decision.tier} route=${decision.route} ` +
                    `target=${decision.model}`,
            );

            if (decision.systemPrefix) {
                emit(id, "PREFIX", `"${decision.systemPrefix}"`);
            }

            if (decision.semantic) {
                const s = decision.semantic;

                emit(
                    id,
                    "SEMANTIC",
                    s.error
                        ? `unavailable: ${s.error}`
                        : `${s.label} ${s.score.toFixed(3)} ` +
                            `(margin ${s.margin?.toFixed(3) ?? "n/a"}, ` +
                            `vs ${s.runnerUp ?? "none"})`,
                );
            }

            if (currentLevel < LEVEL_TRACE) {
                return;
            }

            //  WHY each tier passed. This is the line that would have
            //  found the empty-capabilities bug on the first request.
            for (const skip of decision.abstentions) {
                emit(id, "ABSTAIN", `tier ${skip.tier}: ${skip.reason}`);
            }

            for (const skip of decision.skipped) {
                emit(id, "SKIP", `${skip.modelId}: ${skip.reason}`);
            }
        },

        //  Warnings are emitted at EVERY level, including off. A
        //  degraded router must never be quiet.
        warn(detail) {
            emit(id, "WARN", detail);
        },

        proxy(url) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            emit(id, "PROXY", `-> ${url} (${elapsed()}ms)`);
        },

        firstByte() {
            if (firstByteAt !== null) {
                return;
            }

            firstByteAt = elapsed();

            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            emit(id, "TTFB", `${firstByteAt}ms`);
        },

        done(status) {
            if (currentLevel < LEVEL_VERBOSE) {
                return;
            }

            const ttfb = firstByteAt === null ? "n/a" : `${firstByteAt}ms`;

            emit(
                id,
                "DONE",
                `status=${status} ttfb=${ttfb} total=${elapsed()}ms`,
            );
        },

        aborted() {
            emit(id, "ABORT", `client disconnected after ${elapsed()}ms`);
        },

        //  Compact single line for non-verbose operation.
        summary(decision) {
            if (currentLevel >= LEVEL_VERBOSE) {
                return;
            }

            console.log(
                `[${id}] tier=${decision.tier} route=${decision.route} ` +
                    `-> ${decision.model ?? "refused"}`,
            );
        },
    };
}
