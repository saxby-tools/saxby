//  =====================================================================
//  The memory gate, as a route sees it
//  =====================================================================
//  The broker decides whether a model may load (broker.js). This is
//  the part every route that forwards a load shares: turn the broker's
//  answer into an HTTP outcome, and keep the hold it handed out until
//  the response's first byte, or until the request ends any other
//  way. Two routes forward loads, chat and the catch-all, and a gate
//  one had and the other lacked was issue #33.
//
//  The caller checks broker.hasJobs() itself, before anything here is
//  called, so with no job held the fast path never awaits.

import { CODE_ABANDONED } from "./broker.js";

/**
 * The status for a client that left while its load waited. Nginx's
 * code for it; HTTP has none.
 */
export const STATUS_CLIENT_LEFT = 499;

/** The status when memory could not hold the model within the wait. */
export const STATUS_MEMORY_REFUSED = 503;

/** The gate's outcome when the load may go ahead. */
export const OUTCOME_ADMITTED = "admitted";

/** The gate's outcome when the client left during the wait. */
export const OUTCOME_ABANDONED = "abandoned";

/** The gate's outcome when the broker said no. */
export const OUTCOME_REFUSED = "refused";

/**
 * What the broker hands a route for one request's share of a hold.
 * @typedef {Object} HoldHandle
 * @property {() => void} release
 * @property {(ended: Promise<unknown>) => void} watch
 */

/**
 * Keeps the hold the broker handed out, and releases it once. The
 * release is called from the first byte, from the end of the stream
 * and from every early return, whichever comes first, so a hold
 * released twice would charge the ledger a release it never took.
 *
 * The hold has no time limit: it stays for as long as the request
 * waits. So that a path which forgets the release does not leave it
 * for good, the route passes in `ended`, and the broker is shown it
 * with each hold taken. It is how the broker's sweep tells a hold
 * that was left behind from one a request still waits on. Nothing is
 * released by it.
 * @param {Promise<unknown>} [ended] - Settles when the HTTP server is
 *     done with the request, however it ended: `completed` on the
 *     info Deno.serve hands a handler, which Hono passes on as
 *     `c.env`. It resolves when the response was sent and can REJECT
 *     when it was not, as when the client left in the middle of it,
 *     with and without Deno's legacy abort. Both mean the request is
 *     over. Left out, as in a test with no server, the hold is never
 *     taken for left behind.
 * @returns {{ take: (hold: HoldHandle | null) => void,
 *     release: () => void, taken: () => boolean }}
 */
export function createLoadHold(ended) {
    let hold = null;

    //  Not dead code: without this line a client that leaves can stop
    //  saxbyd. A rejection nobody handles ends the process, so a route
    //  that reads `completed` owes it a handler. The broker handles it
    //  for each hold it is shown, but a request for a pinned model
    //  takes no hold. Both routes come through here, so it is handled
    //  here, once, for every request. Nothing is hidden by it: a hold
    //  is shown the promise itself, and takes a rejection for the end
    //  of the request (broker.js, holdHandle).
    ended?.catch(() => {});

    function take(next) {
        hold = next;

        if (!hold) {
            return;
        }

        if (!ended) {
            return;
        }

        hold.watch(ended);
    }

    function release() {
        if (!hold) {
            return;
        }

        hold.release();
        hold = null;
    }

    function taken() {
        return hold !== null;
    }

    return { take, release, taken };
}

/**
 * The body of a 503, the same from every route, so a client reads one
 * shape wherever its load was refused.
 */
function refusalBody(gate) {
    return {
        error: {
            message: `Saxby is holding GPU memory for a running job: ` +
                `${gate.reason}`,
            type: "server_error",
            code: gate.code,
        },
    };
}

/**
 * Asks the broker to let `model` load. Call it only while
 * broker.hasJobs() is true.
 * @param {{ gateLoad: Function }} broker
 * @param {string} model - The model the request will be sent to.
 * @param {{ requestId: string, signal?: AbortSignal }} context
 * @returns {Promise<
 *     { outcome: "admitted", hold: HoldHandle | null } |
 *     { outcome: "abandoned" } |
 *     { outcome: "refused", reason: string, body: Object }>}
 */
export async function admitLoad(broker, model, context) {
    const gate = await broker.gateLoad(model, context);

    if (gate.code === CODE_ABANDONED) {
        return { outcome: OUTCOME_ABANDONED };
    }

    if (!gate.admitted) {
        return {
            outcome: OUTCOME_REFUSED,
            reason: gate.reason,
            body: refusalBody(gate),
        };
    }

    return { outcome: OUTCOME_ADMITTED, hold: gate.hold };
}
