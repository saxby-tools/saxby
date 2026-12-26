//  =====================================================================
//  Reservation ledger
//  =====================================================================
//  What the broker has promised, held in memory only. Two kinds:
//
//    job    a `saxby reserve` wrapper and its child. Lives until the
//           wrapper releases it or every one of its processes has died.
//    hold   a model load a route forwarded. Each request for the
//           model is one holder of it, and the hold lives until the
//           last holder lets go: at its first byte, when the backend
//           lists the model and its size counts as loaded instead, or
//           when its request ends any other way. Without it, two
//           different models could load at once on the same free
//           space, and a job could start in the space of a model the
//           backend has not listed yet. A hold's size may be unknown;
//           the broker treats that as an unknown term, never as free,
//           and counts beside it the largest size any of its requests
//           did know (knownBytes).
//
//  A hold has no time limit. A request can wait hours for its first
//  byte, and the load it stands for is still coming the whole time.
//  Each holder carries when it joined and one flag, `gone`, set when
//  the HTTP server says its request is over. The broker's sweep reads
//  both to find a hold that some path forgot to release, and never
//  drops one a request still waits on.
//
//  A saxbyd restart empties the ledger. Every live wrapper notices on
//  its next heartbeat (404) and registers again with the same id, so
//  the ledger rebuilds within one heartbeat interval.
//
//  No awaits anywhere in here. The broker reads the backend, then
//  computes and adds in one synchronous step, so two requests can
//  never both be admitted against the same free space. Hold releases
//  are counted so the broker can tell when one landed while the
//  backend was being read.

const KIND_JOB = "job";
const KIND_HOLD = "hold";

//  The larger of two sizes, where null is a size nobody knows and
//  stands above any number, so one request that could not be sized
//  makes the hold unknown. That is all it does. The number it hides is
//  kept in knownBytes, because an unknown is not always the larger
//  answer: it refuses every job, but a pinned model's load is judged
//  by what is known, and there null alone would count as nothing.
function largerSize(a, b) {
    if (a === null) {
        return null;
    }

    if (b === null) {
        return null;
    }

    return Math.max(a, b);
}

/**
 * One request's share of a hold.
 * @typedef {Object} Holder
 * @property {string} holdId - The hold it is in now. It changes when
 *     that hold is folded into another (foldHold).
 * @property {string} requestId
 * @property {number} sinceMs - When the request took its share.
 * @property {boolean} gone - True once the HTTP server has said the
 *     request is over. False until then, and for a request nobody
 *     watches, which is never taken for gone.
 */

/**
 * @typedef {Object} LedgerEntry
 * @property {string} id
 * @property {"job" | "hold"} kind
 * @property {number | null} bytes - Null for a hold when any of its
 *     requests could not be sized.
 * @property {number} [knownBytes] - Holds: the largest size any of
 *     its requests was sized at, whether or not `bytes` is null. 0
 *     when none of them could be sized.
 * @property {string | null} label - Jobs: the command's name.
 * @property {number | null} pid - Jobs: the wrapper.
 * @property {number | null} childPid - Jobs: the command it runs.
 * @property {string | null} model - Holds: the model being loaded.
 * @property {string | null} requestId - Holds: the request that
 *     opened it.
 * @property {Holder[]} [holders] - Holds: the requests sharing it,
 *     oldest first. Never empty: the hold goes with its last holder.
 * @property {string} createdAt - ISO8601.
 * @property {number} createdMs
 * @property {string} lastHeartbeatAt - ISO8601.
 */

/**
 * Builds the in-memory record of jobs and holds the broker has
 * promised, with no awaits anywhere, so a decision and its entry
 * land in one synchronous step.
 * @param {() => number} [now] - Milliseconds; injected by tests.
 * @returns {Object} The ledger's methods: addJob, addHold, get,
 *     findHold, retainHold, releaseHold, foldHold, markGone, remove,
 *     heartbeat, list, jobs, holds, hasJobs and holdReleases.
 */
export function createLedger(now = () => Date.now()) {
    /** @type {Map<string, LedgerEntry>} */
    const entries = new Map();

    //  How many holds have left the ledger, by release or removal.
    let holdsReleased = 0;

    function stamp() {
        const ms = now();

        return { ms, iso: new Date(ms).toISOString() };
    }

    /**
     * @param {{ id?: string, bytes: number, label: string | null,
     *     pid: number, childPid?: number | null }} job
     * @returns {LedgerEntry}
     */
    function addJob(job) {
        const at = stamp();

        const entry = {
            id: job.id ?? crypto.randomUUID(),
            kind: KIND_JOB,
            bytes: job.bytes,
            label: job.label,
            pid: job.pid,
            childPid: job.childPid ?? null,
            model: null,
            requestId: null,
            createdAt: at.iso,
            createdMs: at.ms,
            lastHeartbeatAt: at.iso,
        };

        entries.set(entry.id, entry);

        return entry;
    }

    /**
     * @param {string} holdId
     * @param {string} requestId
     * @param {number} sinceMs
     * @returns {Holder}
     */
    function newHolder(holdId, requestId, sinceMs) {
        return { holdId, requestId, sinceMs, gone: false };
    }

    /**
     * Opens a hold. The request that opens it is its first holder,
     * `holders[0]` of the entry returned.
     * @param {{ bytes: number | null, model: string,
     *     requestId: string }} hold
     * @returns {LedgerEntry}
     */
    function addHold(hold) {
        const at = stamp();
        const id = crypto.randomUUID();

        const entry = {
            id,
            kind: KIND_HOLD,
            bytes: hold.bytes,
            knownBytes: hold.bytes ?? 0,
            label: null,
            pid: null,
            childPid: null,
            model: hold.model,
            requestId: hold.requestId,
            holders: [newHolder(id, hold.requestId, at.ms)],
            createdAt: at.iso,
            createdMs: at.ms,
            lastHeartbeatAt: at.iso,
        };

        entries.set(entry.id, entry);

        return entry;
    }

    function get(id) {
        return entries.get(id) ?? null;
    }

    /**
     * The hold for a model that is loading now, if there is one.
     * @returns {LedgerEntry | null}
     */
    function findHold(model) {
        for (const entry of entries.values()) {
            if (entry.kind !== KIND_HOLD) {
                continue;
            }

            if (entry.model === model) {
                return entry;
            }
        }

        return null;
    }

    /**
     * A second request for a model that is loading joins its hold
     * rather than adding one: the backend loads the model once, so its
     * size counts once. The hold stays until every holder releases it.
     *
     * The size it counts at is the largest any of its requests was
     * sized at, and unknown once one of them could not be sized. A
     * hold can outlive what was known when it was opened: a larger
     * load of the model gets measured, or a saved config changes its
     * size_gib. Had the later request opened a hold of its own, that
     * hold would have had the later size. So the largest size known is
     * kept beside an unknown one, and neither a request that knew less
     * nor one that knew nothing makes the hold count for less.
     * @param {string} id - The hold's.
     * @param {string} requestId - The request joining it.
     * @param {number | null} bytes - The model's size as the joining
     *     request was sized, null when it has no known size.
     * @returns {Holder | null} The new holder, or null when no hold
     *     has that id.
     */
    function retainHold(id, requestId, bytes) {
        const entry = get(id);

        if (!entry) {
            return null;
        }

        if (entry.kind !== KIND_HOLD) {
            return null;
        }

        const holder = newHolder(id, requestId, now());

        entry.holders.push(holder);
        entry.bytes = largerSize(entry.bytes, bytes);
        entry.knownBytes = Math.max(entry.knownBytes, bytes ?? 0);

        return holder;
    }

    /**
     * Lets one holder go. A holder that is not in the hold, because
     * it let go before or the hold was swept away, changes nothing,
     * so a release that lands twice never takes another request's
     * share.
     * @param {string} id - The hold's.
     * @param {Holder} holder
     * @returns {LedgerEntry | null} The hold once the last holder
     *     lets go, else null.
     */
    function releaseHold(id, holder) {
        const entry = get(id);

        if (!entry) {
            return null;
        }

        if (entry.kind !== KIND_HOLD) {
            return null;
        }

        const at = entry.holders.indexOf(holder);

        if (at === -1) {
            return null;
        }

        entry.holders.splice(at, 1);

        if (entry.holders.length > 0) {
            return null;
        }

        entries.delete(id);
        holdsReleased += 1;

        return entry;
    }

    /**
     * Moves every request of one hold into another hold for the same
     * model, and drops the first. The two stand for one load, so from
     * here its size counts once, at the larger of the two, as when a
     * request joins (retainHold). The hold that stays keeps its own
     * age, and each request keeps the time it took its share.
     *
     * Not counted as a release: the model is held all along, so no
     * answer from the backend is out of date because of it.
     * @param {LedgerEntry} from - A hold in the ledger.
     * @param {LedgerEntry} into - Another, for the same model.
     */
    function foldHold(from, into) {
        for (const holder of from.holders) {
            holder.holdId = into.id;
        }

        into.holders = [...from.holders, ...into.holders].sort((a, b) =>
            a.sinceMs - b.sinceMs
        );
        into.bytes = largerSize(into.bytes, from.bytes);
        into.knownBytes = Math.max(into.knownBytes, from.knownBytes);

        entries.delete(from.id);
    }

    /**
     * Notes that a holder's request is over. It releases nothing: a
     * route releases its own hold, and this only tells the sweep that
     * a holder still here was left behind.
     * @param {Holder} holder
     */
    function markGone(holder) {
        holder.gone = true;
    }

    /**
     * @returns {LedgerEntry | null} The entry removed, if there was one.
     */
    function remove(id) {
        const entry = get(id);

        if (!entry) {
            return null;
        }

        entries.delete(id);

        if (entry.kind === KIND_HOLD) {
            holdsReleased += 1;
        }

        return entry;
    }

    /**
     * Records a job's check-in, and its child's pid once it has one.
     * @returns {LedgerEntry | null} Null when the id is unknown, which
     *     tells the wrapper to register again.
     */
    function heartbeat(id, childPid = null) {
        const entry = get(id);

        if (!entry) {
            return null;
        }

        if (entry.kind !== KIND_JOB) {
            return null;
        }

        entry.lastHeartbeatAt = stamp().iso;

        if (childPid !== null) {
            entry.childPid = childPid;
        }

        return entry;
    }

    function list() {
        return [...entries.values()].sort((a, b) => a.createdMs - b.createdMs);
    }

    function jobs() {
        return list().filter((entry) => entry.kind === KIND_JOB);
    }

    function holds() {
        return list().filter((entry) => entry.kind === KIND_HOLD);
    }

    //  The chat route's fast path: with no job, there is nothing for a
    //  model load to displace, so the gate is skipped without a call
    //  to the backend.
    function hasJobs() {
        for (const entry of entries.values()) {
            if (entry.kind === KIND_JOB) {
                return true;
            }
        }

        return false;
    }

    /**
     * How many holds have ended so far. The broker notes it before a
     * read of the backend and again before deciding: a hold that
     * ended in between means the backend has its model, and the
     * answer in hand may be from before the model was listed.
     * @returns {number}
     */
    function holdReleases() {
        return holdsReleased;
    }

    return {
        addJob,
        addHold,
        get,
        findHold,
        retainHold,
        releaseHold,
        foldHold,
        markGone,
        remove,
        heartbeat,
        list,
        jobs,
        holds,
        hasJobs,
        holdReleases,
    };
}
