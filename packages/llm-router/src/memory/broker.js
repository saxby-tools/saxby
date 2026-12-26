//  =====================================================================
//  Memory broker
//  =====================================================================
//  Keeps heavy jobs and model loads from overfilling GPU memory. On
//  Apple Silicon that memory is wired; when it ran out on Oct. 27,
//  2026, the kernel panicked.
//
//    jobs    `saxby reserve --gib N -- <command>` asks for N before the
//            command starts. It waits while N does not fit, then is
//            refused. A job never takes a pinned model's space.
//    loads   a request whose model is not loaded asks before it is
//            forwarded, from the chat route or from the catch-all's
//            inference paths, but only while a job holds a
//            reservation. With none, nothing can be displaced and
//            the routes skip the gate without a call to the backend.
//            Every forwarded load is still noted in the ledger, at
//            its known size, until the backend lists the model: a
//            load the backend has not listed yet is not free memory.
//            The note stays for as long as a request waits on the
//            load, with no time limit (HOLD_TTL_MS).
//    sizes   a model counts at the larger of what the backend reports
//            and its size_gib. A model on Ollama's MLX runner counts
//            only once it has a size_gib: the backend's number for it
//            may be only what the runner holds so far (isUnsized). A
//            size_gib floors its model whatever case the name is in,
//            and a name in another case is matched for nothing else
//            (foldSizes).
//
//  The gate is load-bearing: when the budget cannot be known, nothing
//  is admitted. The log is not: every wait, admission, refusal,
//  release and reap is recorded best-effort, and a failed write
//  changes no decision.
//
//  Everything outside this file is passed in (probe, backend,
//  liveness, clock, sleep, log), so tests run it with no network, no
//  processes and no real time.

import { formatGib, gibToBytes, RUNNER_MLX } from "@saxby/core";
import { computeBudget, decideLoad, decideReservation } from "./budget.js";
import { createLedger } from "./ledger.js";

//  How often a waiting job or load looks again.
const POLL_MS = 1000;

//  One probe reading serves every waiter that polls within this long
//  of it. The probe starts two programs, so N waiters would otherwise
//  cost 2N processes a second; the ceiling does not change that fast.
const PROBE_REUSE_MS = POLL_MS;

//  One answer about runners serves every waiter that polls within
//  this long of it, as with the probe: the backend reads every
//  installed model's manifest to give it. It is not kept longer,
//  because a model can be pulled again on another runner at any time.
const RUNNERS_REUSE_MS = POLL_MS;

//  How long a request's share of a hold must have been held before
//  the sweep may take it for left behind, and age is not enough: the
//  request must also be over (isLeftBehind). A hold ends when its last
//  request lets go, at the first byte or at the request's end, so the
//  sweep only catches a hold some path forgot to release.
//
//  Through v0.9.10 age alone dropped a hold. In six weeks on the
//  reference machine that dropped 18, every one with a request still
//  waiting on it: requests for one model waited up to 2.8 hours for
//  a first byte. Two of the 18 were dropped after the request that
//  opened them had been answered, because later requests had joined
//  and a hold's age is its first request's. One sharer had joined 3
//  seconds before. Once dropped, the model's space read as free
//  until the backend listed it.
const HOLD_TTL_MS = 10 * 60 * 1000;

//  A hold ends at its request's first byte, when the backend has the
//  model. An answer from the backend that was on its way when a hold
//  ended may be from before the model was listed, and the model would
//  then count nowhere: not loaded, not reserved. Such a read is done
//  again, up to this many times, before the answer is called unknown
//  for this poll. Unknown is waited on, never admitted against.
const SETTLED_READS = 3;

const STALE_READS = `a load finished during each of ${SETTLED_READS} ` +
    `reads in a row, so every answer may be from before it was listed`;

//  trackLoad sizes a model with no reading of the backend in hand.
const NOTHING_LOADED = new Map();

//  No runner is known for any model: for a backend that names none,
//  and when it could not be asked.
const NO_RUNNERS = new Map();

//  trackLoad has no runner in hand either: it may not ask the backend.
const NO_RUNNER = null;

//  The size of a model nothing can size.
const UNSIZED = { bytes: null, source: "unknown" };

const MS_PER_S = 1000;

const SUBJECT_JOB = "job";
const SUBJECT_LOAD = "load";

//  What a refused or failed request was refused for. The reservation
//  route maps each to an HTTP status.

/** The budget could not hold the request within its wait. */
export const CODE_MEMORY = "memory_unavailable";

/** None of the job's processes is alive, so nothing can hold it. */
export const CODE_PID = "pid_not_alive";

/**
 * saxbyd cannot check processes on this machine, as in a container,
 * so it could never release the reservation. Refused, not admitted.
 */
export const CODE_LIVENESS = "liveness_unknown";

/** The client left before its wait ended. */
export const CODE_ABANDONED = "abandoned";

const NO_PROBE_READING = {
    ceilingBytes: null,
    ceilingSource: "no memory probe for this platform",
    usedBytes: null,
    usedSource: "no memory probe for this platform",
};

//  ---------------------------------------------------------------------
//  Helpers
//  ---------------------------------------------------------------------

/**
 * Resolves after `ms`, or at once when the signal aborts, so a client
 * that leaves stops its wait within one poll.
 */
function sleepFor(ms, signal) {
    return new Promise((resolve) => {
        let timer = null;

        //  Whichever comes first, the timer or the abort, clears the
        //  other: a listener left on the signal after the timer won
        //  would otherwise pile up, one per poll, for the request's life.
        function finish() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
        }

        timer = setTimeout(finish, ms);

        if (signal?.aborted) {
            finish();
            return;
        }

        signal?.addEventListener("abort", finish, { once: true });
    });
}

//  The probe's measurement wins; memory.ceiling_gib only fills a gap.
function readCeiling(reading, memory) {
    if (reading.ceilingBytes !== null) {
        return {
            ceilingBytes: reading.ceilingBytes,
            ceilingSource: reading.ceilingSource,
        };
    }

    if (memory.ceiling_gib !== undefined) {
        return {
            ceilingBytes: gibToBytes(memory.ceiling_gib),
            ceilingSource: `memory.ceiling_gib, because ` +
                reading.ceilingSource,
        };
    }

    return { ceilingBytes: null, ceilingSource: reading.ceilingSource };
}

/**
 * Pinned catalog models, plus the active embedder. Embedders never sit
 * in the catalog (AGENTS.md), and Tier 3 loads this one for routed
 * requests, so it is pinned without being asked.
 */
function listPinned(config, canonicalName) {
    const pinned = new Map();

    for (const [key, entry] of Object.entries(config.catalog)) {
        if (!entry.pinned) {
            continue;
        }

        pinned.set(canonicalName(key), entry.size_gib);
    }

    if (config.semantic) {
        const profile = config.semantic.profiles[config.semantic.active];

        pinned.set(canonicalName(profile.model), profile.size_gib);
    }

    return [...pinned].map(([model, sizeGib]) => ({ model, sizeGib }));
}

/**
 * Every model the config names, with its size_gib where it has one:
 * the catalog, then the active embedder. These are the models an
 * operator can give a size, so they are the ones the broker can name
 * as missing one before any of them loads.
 */
function listConfigured(config, canonicalName) {
    const configured = new Map();

    for (const [key, entry] of Object.entries(config.catalog)) {
        configured.set(canonicalName(key), entry.size_gib);
    }

    if (config.semantic) {
        const profile = config.semantic.profiles[config.semantic.active];

        configured.set(canonicalName(profile.model), profile.size_gib);
    }

    return [...configured].map(([model, sizeGib]) => ({ model, sizeGib }));
}

function mapCatalogSizes(config, canonicalName) {
    const sizes = new Map();

    for (const [key, entry] of Object.entries(config.catalog)) {
        if (entry.size_gib === undefined) {
            continue;
        }

        sizes.set(canonicalName(key), entry.size_gib);
    }

    return sizes;
}

/**
 * The size_gib of every semantic profile's model, active or not. A
 * profile that is not active is not pinned, but its model can still
 * be loaded, by a client that asks for it or left over from before a
 * switch, and the operator has said how big it is. Two profiles may
 * name one model, to compare thresholds; the larger size is kept.
 */
function mapProfileSizes(config, canonicalName) {
    const sizes = new Map();

    if (!config.semantic) {
        return sizes;
    }

    for (const profile of Object.values(config.semantic.profiles)) {
        if (profile.size_gib === undefined) {
            continue;
        }

        const model = canonicalName(profile.model);
        const known = sizes.get(model) ?? 0;

        if (known >= profile.size_gib) {
            continue;
        }

        sizes.set(model, profile.size_gib);
    }

    return sizes;
}

//  size_gib is a floor under what the backend reports, not a stand-in
//  that the first report replaces. The backend's number can be less
//  than the model needs, and the catalog's number is the one thing
//  the operator can set that the budget will never count less than. A
//  larger report still wins: a bigger size only makes the broker more
//  careful. The source says which number was counted.
function floorSize(bytes, source, sizeGib) {
    if (sizeGib === undefined) {
        return { bytes, source };
    }

    const floor = gibToBytes(sizeGib);

    if (floor <= bytes) {
        return { bytes, source };
    }

    return { bytes: floor, source: "size_gib" };
}

//  A name as Ollama compares it. Ollama ignores case in every part of
//  a model's name and keeps the spelling the model was first stored
//  under: a request for "foo:q4" loads the model stored as "Foo:Q4",
//  and /api/ps and /api/tags both list it as "Foo:Q4". So a name the
//  config spells one way can come back from the backend spelled
//  another. A name may hold only ASCII letters, digits and a few
//  marks, so lower case is the whole of the comparison. Read in
//  Ollama's source at v0.40.0, v0.40.15, v0.40.25 and v0.40.26
//  (Name.EqualFold in types/model/name.go, getExistingName in
//  server/routes.go), not watched on a running backend.
function foldName(name) {
    return name.toLowerCase();
}

//  The largest size_gib the config gives each name, read without
//  regard to case, with the spelling that holds it.
//
//  It is used to RAISE a size, never to find one. Names are still
//  matched exactly wherever a match would make the broker count less
//  or know more: whether a row is the pinned model's own, whether a
//  model is loaded, whether a model on the MLX runner has a size_gib
//  at all. Read without case there, a row would stop counting beside
//  the pinned model it is a second spelling of, and an unknown would
//  become a number, and either way a job refused before would be
//  admitted. A floor has no such side: counted too high, the broker
//  is only more careful. So a case difference can add a floor and can
//  never take one away.
//
//  For a backend that does tell such names apart, the worst case is a
//  model counted at a namesake's larger size_gib.
function foldSizes(pairs) {
    const folded = new Map();

    for (const [model, sizeGib] of pairs) {
        if (sizeGib === undefined) {
            continue;
        }

        const key = foldName(model);
        const held = folded.get(key);

        if (held !== undefined) {
            if (held.sizeGib >= sizeGib) {
                continue;
            }
        }

        folded.set(key, { model, sizeGib });
    }

    return folded;
}

//  The case-blind floors for a model sized by name, before the
//  backend lists it: the catalog's sizes and each pinned model's own,
//  which for the active embedder is its profile's.
function foldNamedSizes(catalogSizes, pinned) {
    const own = pinned.map((term) => [term.model, term.sizeGib]);

    return foldSizes([...catalogSizes, ...own]);
}

//  One model as the budget takes it, once its size has been worked
//  out by its exact name. A known size is raised to the largest
//  size_gib any spelling of the name has (foldSizes). An unknown one
//  stays unknown, and carries the spelling the config does size as
//  `alias`, so the reason can say a size_gib exists and why it did
//  not count.
function finishTerm(model, runner, size, floors) {
    const held = floors.get(foldName(model));

    if (held === undefined) {
        return { model, runner, ...size };
    }

    if (size.bytes !== null) {
        return {
            model,
            runner,
            ...floorSize(size.bytes, size.source, held.sizeGib),
        };
    }

    if (held.model === model) {
        return { model, runner, ...size };
    }

    return { model, runner, ...size, alias: held.model };
}

//  True for a model nothing can size. For a model on Ollama's MLX
//  runner, what the backend reports depends on its build (core,
//  RUNNER_MLX). Stock Ollama reports the runner's last reading of
//  what it holds: the weights right after a load, more as the KV
//  cache grows with every conversation. The runner that panicked the
//  reference machine on Oct. 30, 2026, was booked at 16.9 GiB when it
//  loaded and held 78.8 (issue #45). That number is a reading, not a
//  size: a job admitted beside a freshly loaded model is admitted
//  into memory the model has yet to take, and a reading remembered
//  from an earlier load is the same number, only older. A build with
//  upstream's prediction reports the larger of the reading and a
//  forecast made at load.
//
//  /api/ps reads the same on both, so nothing the broker reads says
//  which kind of number this is, and it takes neither for a size, on
//  either build. A patched build's /api/version carries a private
//  build stamp, which names no capability and is not read.
//
//  The broker makes no estimate of its own: the backend does not
//  report the attention layout a KV estimate needs
//  (docs/memory-broker.md), and a rule of thumb in its place would be
//  a guess the budget then trusts. So the only size for such a model
//  is the one the operator sets, and with none the size is unknown,
//  which admits nothing.
//
//  That is stricter than a backend which books a good prediction
//  deserves. Whether to trust such a backend, and how to know it is
//  one, is an open call, not something this function can settle.
//
//  A backend that names no runner makes this false for every model,
//  and each is sized as before.
function isUnsized(runner, sizeGib) {
    if (runner !== RUNNER_MLX) {
        return false;
    }

    return sizeGib === undefined;
}

/**
 * A model's size, best source first: loaded now, largest measured,
 * then the config's size_gib, which also floors the first two.
 *
 * A model on the MLX runner is sized only once it has a size_gib
 * (isUnsized). With one, it is sized like any other: a reading above
 * its size_gib still counts, since a bigger size only makes the
 * broker more careful, but no reading ever stands in for it.
 */
function sizeModel(model, sizeGib, runner, loadedByName, sizes) {
    if (isUnsized(runner, sizeGib)) {
        return { bytes: null, source: "unknown" };
    }

    if (loadedByName.has(model)) {
        return floorSize(loadedByName.get(model), "loaded", sizeGib);
    }

    const measured = sizes.get(model);

    if (measured) {
        return floorSize(measured.bytes, "measured", sizeGib);
    }

    if (sizeGib !== undefined) {
        return { bytes: gibToBytes(sizeGib), source: "size_gib" };
    }

    return { bytes: null, source: "unknown" };
}

function seconds(ms) {
    return `${Math.round(ms / MS_PER_S)} s`;
}

//  True for a share of a hold that some path forgot to release. Both
//  tests must pass.
//
//  The request must be over, as the HTTP server reports it. One that
//  still waits keeps its share however long it has waited, because
//  the load it stands for is still coming. One that nobody watches is
//  never known to be over, so its share stays until it is released or
//  saxbyd stops: unknown is kept, as for a job whose processes cannot
//  be checked.
//
//  And the share must be ten minutes old. Releases through v0.9.10
//  dropped a hold at that age and asked nothing else, so with this
//  second test no request's share ends sooner than it did then. The
//  age is the share's own, not the hold's: a hold is as old as its
//  first request, and a request that joins late has not had its ten
//  minutes.
function isLeftBehind(holder, nowMs) {
    if (!holder.gone) {
        return false;
    }

    return nowMs - holder.sinceMs >= HOLD_TTL_MS;
}

//  ---------------------------------------------------------------------
//  Broker
//  ---------------------------------------------------------------------

/**
 * Builds the broker: the one place that judges whether a job may
 * reserve memory or a model may load, from a budget read fresh at
 * each decision. Returns the reservation API the routes call plus
 * start and stop for the sweep timer.
 * @param {Object} options
 * @param {Object} options.config - A validated Saxby config.
 * @param {import("@saxby/core").MemoryProbe | null} options.probe
 * @param {import("@saxby/core").BackendAdapter} options.backend
 * @param {string} options.upstreamUrl
 * @param {(pid: number) => Promise<boolean | null>} options.isAlive
 * @param {ReturnType<typeof import("./sizes.js").createSizeCache>}
 *     options.sizes
 * @param {(event: Object) => void} [options.record] - The log writer.
 * @param {() => number} [options.now]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>}
 *     [options.sleep]
 * @param {(message: string) => void} [options.warn]
 */
export function createBroker(options) {
    const config = options.config;
    const memory = config.memory;
    const backend = options.backend;
    const now = options.now ?? (() => Date.now());
    const sleep = options.sleep ?? sleepFor;
    const record = options.record ?? (() => {});
    const warn = options.warn ?? ((message) => console.warn(message));

    const marginBytes = gibToBytes(memory.margin_gib);
    const heartbeatMs = memory.heartbeat_interval_s * MS_PER_S;
    const defaultWaitMs = memory.wait_timeout_s * MS_PER_S;

    const ledger = createLedger(now);

    //  What the config says about models, and where the backend is.
    //  Replaced together by reconfigure() when the config is reloaded;
    //  every decision reads them fresh, so none sees half of each.
    let pinned = listPinned(config, backend.canonicalName);
    let pinnedNames = new Set(pinned.map((term) => term.model));
    let configured = listConfigured(config, backend.canonicalName);
    let catalogSizes = mapCatalogSizes(config, backend.canonicalName);
    let profileSizes = mapProfileSizes(config, backend.canonicalName);

    //  The same sizes read without regard to case (foldSizes), in the
    //  two scopes the exact lookups have. A model sized by name,
    //  before the backend lists it, reads the catalog and each pinned
    //  model's own size_gib. A row counted as loaded also reads every
    //  semantic profile (sizeGibOfRow).
    let namedFloors = foldNamedSizes(catalogSizes, pinned);
    let rowFloors = foldSizes([...catalogSizes, ...profileSizes]);

    let upstreamUrl = options.upstreamUrl;

    let sweepTimer = null;
    let sweeping = false;
    let livenessWarned = false;

    /** @type {{ atMs: number, promise: Promise<Object> } | null} */
    let probeReading = null;

    /** @type {{ atMs: number, promise: Promise<Object> } | null} */
    let runnersReading = null;

    //  ---- Reading the machine ---------------------------------------

    function readProbe() {
        if (!options.probe) {
            return Promise.resolve(NO_PROBE_READING);
        }

        if (probeReading !== null) {
            if (now() - probeReading.atMs < PROBE_REUSE_MS) {
                return probeReading.promise;
            }
        }

        probeReading = { atMs: now(), promise: options.probe.read() };

        return probeReading.promise;
    }

    async function readResidency() {
        try {
            const loaded = await backend.fetchResidency(upstreamUrl);

            options.sizes.record(loaded);

            return { loaded, residencyError: null };
        } catch (err) {
            return { loaded: null, residencyError: err.message };
        }
    }

    async function askRunners() {
        //  A backend with no runners to tell apart leaves the method
        //  out. That is "names no runner", not a read that failed, so
        //  every model is sized as it was before runners were read.
        if (typeof backend.fetchRunners !== "function") {
            return { runners: NO_RUNNERS, runnersError: null };
        }

        try {
            const runners = await backend.fetchRunners(upstreamUrl);

            return { runners, runnersError: null };
        } catch (err) {
            return { runners: null, runnersError: err.message };
        }
    }

    //  Which runner serves each installed model, loaded or not. A
    //  pinned model counts while it is unloaded, and a load is judged
    //  before the backend lists it, so /api/ps alone cannot say.
    function readRunners() {
        if (runnersReading !== null) {
            if (now() - runnersReading.atMs < RUNNERS_REUSE_MS) {
                return runnersReading.promise;
            }
        }

        runnersReading = { atMs: now(), promise: askRunners() };

        return runnersReading.promise;
    }

    //  True when a hold ended since `mark` was taken (SETTLED_READS).
    function readWentStale(mark) {
        return ledger.holdReleases() !== mark;
    }

    //  The probe starts two programs and the backend is two HTTP calls;
    //  run side by side they cost one wait instead of three. Read again
    //  while a hold ends during the read, a bounded number of times.
    async function readMachine() {
        let staleReads = 0;

        while (true) {
            const mark = ledger.holdReleases();

            const [reading, residency, inventory] = await Promise.all([
                readProbe(),
                readResidency(),
                readRunners(),
            ]);

            if (!readWentStale(mark)) {
                return { reading, ...residency, ...inventory };
            }

            staleReads += 1;

            if (staleReads >= SETTLED_READS) {
                return {
                    reading,
                    loaded: null,
                    residencyError: STALE_READS,
                    ...inventory,
                };
            }
        }
    }

    //  What the backend holds now, by name. The backend can list one
    //  name twice (see runnerMap), and the largest of its rows is
    //  kept: the bytes are read for a pinned model's own term, and
    //  the last row's could be the smaller. Every other row of such a
    //  name is counted on its own (budgetFrom), so none is lost here.
    function loadedMap(machine) {
        const byName = new Map();

        for (const row of machine.loaded ?? []) {
            const held = byName.get(row.name);

            if (held !== undefined) {
                if (held >= row.bytes) {
                    continue;
                }
            }

            byName.set(row.name, row.bytes);
        }

        return byName;
    }

    //  Each model's runner, by name, for whatever is sized by name: a
    //  pinned model, a load the backend does not list yet, a model in
    //  the config. The inventory says which runner a model is set to
    //  load on; /api/ps says which one is holding it now, and wins for
    //  a loaded model, since the two can differ.
    //
    //  The backend can list one name twice: a tag may hold a build
    //  per runner, and each loaded build is a row of its own. When
    //  those rows disagree MLX is kept, since it is the runner whose
    //  number is no size, so the name is judged by the more careful
    //  of the two.
    function runnerMap(machine) {
        const held = new Map();

        for (const row of machine.loaded ?? []) {
            //  A row that names no runner says nothing. It must not
            //  hide what the inventory or another row said.
            if (!row.runner) {
                continue;
            }

            if (held.get(row.name) === RUNNER_MLX) {
                continue;
            }

            held.set(row.name, row.runner);
        }

        return new Map([...(machine.runners ?? NO_RUNNERS), ...held]);
    }

    //  One model as the budget counts it, looked up by name: its
    //  runner, its size and where the size came from.
    function sizeTerm(model, sizeGib, loadedByName, runners) {
        const runner = runners.get(model) ?? null;

        const size = sizeModel(
            model,
            sizeGib,
            runner,
            loadedByName,
            options.sizes,
        );

        return finishTerm(model, runner, size, namedFloors);
    }

    //  The runner holding one /api/ps row: the one the row names, and
    //  only when it names none, the one known for its name.
    function runnerOfRow(row, runners) {
        if (row.runner) {
            return row.runner;
        }

        return runners.get(row.name) ?? null;
    }

    //  The size_gib the operator gave a row that is counted as
    //  loaded: its catalog entry's, or a semantic profile's, active
    //  or not. Without the profiles, a loaded embedder whose profile
    //  has a size_gib but is not the active one would be told to get
    //  the size_gib it already has. A further row of a pinned name is
    //  such a row too, and a pinned model's own size_gib is always
    //  one of the two read here.
    //
    //  When both give one, the larger counts. Each is a floor, a
    //  number the model is never to be counted below, and only the
    //  larger keeps both promises. It is also never below the
    //  catalog's, which is all that counted before.
    //
    //  Only a loaded row reads the profiles. There the number can only
    //  raise the count, or stand where the MLX rule would have had
    //  none. A load not yet listed is still sized by the catalog
    //  alone, as before.
    function sizeGibOfRow(row) {
        const catalogGib = catalogSizes.get(row.name);
        const profileGib = profileSizes.get(row.name);

        if (catalogGib === undefined) {
            return profileGib;
        }

        if (profileGib === undefined) {
            return catalogGib;
        }

        return Math.max(catalogGib, profileGib);
    }

    //  The one /api/ps row each pinned model's own term is sized from:
    //  the largest row of its name, the same one loadedMap keeps. A
    //  pinned term is one model at full size, held whether it is
    //  loaded or not. When the backend lists the name twice, each
    //  build holds memory of its own, and the pinned term covers only
    //  one of them. So the largest row backs the pinned term and
    //  every further row is counted as loaded, like the second row of
    //  a name that is not pinned. Counted as loaded, not as pinned: a
    //  second build goes when the backend unloads it, so a job may
    //  wait for its space.
    //
    //  Looked up by name and counted once, a pinned name read as its
    //  last row's bytes however many rows it had: two builds at 40
    //  and 5 GiB came to 5 or to 40, by the order they were listed
    //  in.
    function findPinnedRows(loaded) {
        const largest = new Map();

        for (const row of loaded) {
            if (!pinnedNames.has(row.name)) {
                continue;
            }

            const held = largest.get(row.name);

            if (held !== undefined) {
                if (held.bytes >= row.bytes) {
                    continue;
                }
            }

            largest.set(row.name, row);
        }

        return largest;
    }

    //  One /api/ps row as the budget counts it: from the row itself,
    //  its own bytes and its own runner, and never looked up by name.
    //  When the backend lists one name twice, a lookup by name counts
    //  both rows at one row's bytes and judges both by one runner,
    //  which undercounts the pair and can skip the MLX rule for one
    //  of them. `sizeGib` is the floor the config gives the row's
    //  model.
    function sizeRow(row, runners, sizeGib) {
        const runner = runnerOfRow(row, runners);

        if (isUnsized(runner, sizeGib)) {
            return finishTerm(row.name, runner, UNSIZED, rowFloors);
        }

        const size = floorSize(row.bytes, "loaded", sizeGib);

        return finishTerm(row.name, runner, size, rowFloors);
    }

    //  Marks a model of no known size that a semantic profile gives
    //  a size_gib, so the reason does not say it has none. Such a
    //  model is never pinned: the active profile's is, and is sized
    //  by its profile whether loaded or not. Any other profile's
    //  size_gib counts only for a loaded row (sizeGibOfRow), so
    //  before the backend lists the model its size is unknown, and
    //  the true reason is that the size_gib does not count yet.
    function noteProfile(term) {
        if (term.bytes !== null) {
            return term;
        }

        if (!profileSizes.has(term.model)) {
            return term;
        }

        return { ...term, profileSized: true };
    }

    //  A forwarded load the budget cannot count, as the budget is
    //  told of it: sized by name, so with the by-name floors' alias.
    function unknownLoad(model, runner) {
        return noteProfile(finishTerm(model, runner, UNSIZED, namedFloors));
    }

    //  Jobs, plus the holds for loads the backend does not list yet.
    //  A hold whose model the backend lists is counted as loaded and
    //  not again here; a pinned model's space is already held. A hold
    //  with no known size is an unknown term, and the largest size any
    //  of its requests did know is still summed: a pinned model's load
    //  is judged by the known terms alone (budget.js, findOverrun),
    //  and to it an unknown with no number beside it is free memory.
    //
    //  A hold's bytes were worked out when it was taken, on the path
    //  that may not ask the backend, so with no runner in hand. Each
    //  hold is judged here with the runners read for this decision:
    //  bytes remembered from an MLX runner never count.
    //
    //  `apart` is one hold to leave out, for the one decision that
    //  asks whether that hold's own model fits (gateLoad).
    function reservedFrom(loadedByName, runners, apart) {
        let reservedBytes = 0;
        const unknownLoads = [];

        for (const job of ledger.jobs()) {
            reservedBytes += job.bytes;
        }

        for (const hold of ledger.holds()) {
            if (hold === apart) {
                continue;
            }

            if (loadedByName.has(hold.model)) {
                continue;
            }

            if (pinnedNames.has(hold.model)) {
                continue;
            }

            const runner = runners.get(hold.model) ?? null;

            if (isUnsized(runner, catalogSizes.get(hold.model))) {
                unknownLoads.push(unknownLoad(hold.model, runner));
                continue;
            }

            if (hold.bytes === null) {
                unknownLoads.push(unknownLoad(hold.model, runner));
                reservedBytes += hold.knownBytes;
                continue;
            }

            reservedBytes += hold.bytes;
        }

        return { reservedBytes, unknownLoads };
    }

    //  Synchronous. Callers read the machine, then call this and change
    //  the ledger with no await between, so the reserved term is never
    //  stale when a decision is made. Every caller but one counts
    //  every hold (reservedFrom).
    function budgetFrom(machine, apart = null) {
        const loadedByName = loadedMap(machine);
        const runners = runnerMap(machine);
        const loaded = machine.loaded ?? [];

        const pinnedTerms = pinned.map((term) =>
            sizeTerm(term.model, term.sizeGib, loadedByName, runners)
        );

        const pinnedRows = findPinnedRows(loaded);

        //  A pinned model is in pinnedTerms, floored there, and the
        //  row that term was sized from is left out here so it counts
        //  once. Every other loaded row is counted on its own
        //  (sizeRow), floored by its model's size_gib; a model the
        //  catalog does not know keeps the backend's number, unless
        //  it is on the MLX runner, where that number is no size and
        //  its bytes are null (isUnsized).
        const others = loaded
            .filter((row) => pinnedRows.get(row.name) !== row)
            .map((row) => sizeRow(row, runners, sizeGibOfRow(row)));

        return computeBudget({
            ...readCeiling(machine.reading, memory),
            marginBytes,
            pinned: pinnedTerms,
            loaded: others,
            ...reservedFrom(loadedByName, runners, apart),
            residencyError: machine.residencyError,
            runnersError: machine.runnersError,
            usedBytes: machine.reading.usedBytes,
            usedSource: machine.reading.usedSource,
        });
    }

    //  ---- Logging ---------------------------------------------------

    function log(event, budget = null) {
        try {
            record({ ...event, at: new Date(now()).toISOString(), budget });
        } catch (err) {
            warn(`⚠️  memory event not logged: ${err.message}`);
        }
    }

    //  ---- Jobs ------------------------------------------------------

    async function checkPid(pid) {
        const alive = await options.isAlive(pid);

        if (alive === true) {
            return null;
        }

        if (alive === null) {
            return {
                code: CODE_LIVENESS,
                reason: `saxbyd cannot check processes on this machine, ` +
                    `so it could never release this reservation`,
            };
        }

        return {
            code: CODE_PID,
            reason: `pid ${pid} is not a running process of this user`,
        };
    }

    /**
     * Admits a job once its bytes fit, waiting up to timeoutMs.
     * @param {{ bytes: number, pid: number, label: string | null,
     *     timeoutMs?: number, signal?: AbortSignal }} request
     */
    async function reserve(request) {
        const pidProblem = await checkPid(request.pid);

        if (pidProblem) {
            return { admitted: false, ...pidProblem, waitedMs: 0 };
        }

        const startedMs = now();
        const deadline = startedMs + (request.timeoutMs ?? defaultWaitMs);

        const subject = {
            subject: SUBJECT_JOB,
            label: request.label,
            pid: request.pid,
            bytes: request.bytes,
        };

        let waited = false;

        while (true) {
            const waitMs = now() - startedMs;

            if (request.signal?.aborted) {
                log({
                    ...subject,
                    event: "abandon",
                    reason: `the client left after ${seconds(waitMs)}`,
                    waitMs,
                });

                return {
                    admitted: false,
                    code: CODE_ABANDONED,
                    waitedMs: waitMs,
                };
            }

            const machine = await readMachine();
            const budget = budgetFrom(machine);
            const decision = decideReservation(budget, request.bytes);

            if (decision.fits) {
                const entry = ledger.addJob({
                    bytes: request.bytes,
                    label: request.label,
                    pid: request.pid,
                });

                log({
                    ...subject,
                    event: "admit",
                    reason: decision.reason,
                    reservationId: entry.id,
                    waitMs: now() - startedMs,
                }, budget);

                return {
                    admitted: true,
                    reservation: entry,
                    waitedMs: now() - startedMs,
                    budget,
                };
            }

            const outOfTime = now() >= deadline;

            if (decision.neverFits || outOfTime) {
                const reason = waited
                    ? `waited ${seconds(now() - startedMs)}; ${decision.reason}`
                    : decision.reason;

                log({
                    ...subject,
                    event: "refuse",
                    reason,
                    waitMs: now() - startedMs,
                }, budget);

                return {
                    admitted: false,
                    code: CODE_MEMORY,
                    reason,
                    waitedMs: now() - startedMs,
                    budget,
                };
            }

            if (!waited) {
                log(
                    { ...subject, event: "wait", reason: decision.reason },
                    budget,
                );
                waited = true;
            }

            await sleep(Math.min(POLL_MS, deadline - now()), request.signal);
        }
    }

    /**
     * A wrapper whose heartbeat met a 404: saxbyd restarted under a
     * running job. It is admitted without a check, because the job
     * already holds its memory and refusing would not stop it. The log
     * row shows the budget anyway, over or not.
     * @param {{ id: string, bytes: number, pid: number,
     *     childPid: number | null, label: string | null }} request
     */
    async function reregister(request) {
        const known = ledger.heartbeat(request.id, request.childPid);

        if (known) {
            return { admitted: true, reservation: known };
        }

        const pids = [request.pid, request.childPid].filter((pid) =>
            pid !== null
        );

        const answers = await Promise.all(pids.map(options.isAlive));

        if (!answers.includes(true)) {
            return {
                admitted: false,
                code: CODE_PID,
                reason: `none of pids ${pids.join(", ")} is running`,
            };
        }

        const machine = await readMachine();

        //  A second copy of the same request may have landed during
        //  the awaits.
        const landed = ledger.heartbeat(request.id, request.childPid);

        if (landed) {
            return { admitted: true, reservation: landed };
        }

        const entry = ledger.addJob(request);
        const budget = budgetFrom(machine);

        let reason = `registered again after saxbyd restarted; the job ` +
            `was already running`;

        if (budget.freeBytes !== null) {
            if (budget.freeBytes < 0) {
                reason += `, ${formatGib(-budget.freeBytes)} over budget`;
            }
        }

        log({
            subject: SUBJECT_JOB,
            event: "reregister",
            reason,
            reservationId: entry.id,
            label: entry.label,
            pid: entry.pid,
            childPid: entry.childPid,
            bytes: entry.bytes,
        }, budget);

        return { admitted: true, reservation: entry, budget };
    }

    function heartbeat(id, childPid = null) {
        return ledger.heartbeat(id, childPid);
    }

    function release(id) {
        const entry = ledger.get(id);

        if (!entry) {
            return null;
        }

        if (entry.kind !== "job") {
            return null;
        }

        ledger.remove(id);

        log({
            subject: SUBJECT_JOB,
            event: "release",
            reason: "the wrapper released it",
            reservationId: entry.id,
            label: entry.label,
            pid: entry.pid,
            childPid: entry.childPid,
            bytes: entry.bytes,
        });

        return entry;
    }

    //  ---- Model loads -----------------------------------------------

    //  The model a request wants loaded, as the gate judges it. A
    //  pinned model is the budget's own pinned term, so the gate and
    //  the budget hold one view of its size: sized again here from
    //  the catalog alone, the active embedder, whose size_gib is on
    //  its profile, would read as a pinned model of no known size.
    function describeTarget(name, budget, loadedByName, runners) {
        const held = budget.pinned.find((term) => term.model === name);

        if (held !== undefined) {
            return { pinned: true, ...held };
        }

        const sizeGib = catalogSizes.get(name);
        const term = sizeTerm(name, sizeGib, loadedByName, runners);

        return { pinned: false, ...noteProfile(term) };
    }

    //  A model's size by its name alone, for a load the backend does
    //  not list: the largest measured with the catalog's size_gib as
    //  its floor, in whatever case the catalog spells the name, or
    //  null with neither. No backend is asked and no runner is known,
    //  so the number says nothing about the MLX runner; every decision
    //  judges a hold again with the runners it reads (reservedFrom).
    function sizeByName(name) {
        const sized = sizeModel(
            name,
            catalogSizes.get(name),
            NO_RUNNER,
            NOTHING_LOADED,
            options.sizes,
        );

        return finishTerm(name, NO_RUNNER, sized, namedFloors).bytes;
    }

    //  What a route keeps for one request's share of a hold.
    //
    //    release  lets this request's share go, once: a second call
    //             finds no such holder and changes nothing. The share
    //             is looked up where it is now, since the sweep may
    //             have moved it to another hold (foldLongHold).
    //    watch    takes the promise the HTTP server settles when the
    //             request is over (Deno.serve's `completed`), however
    //             it ended. It releases nothing. It only marks the
    //             holder, so the sweep can tell a hold that was left
    //             behind from one a request still waits on.
    function holdHandle(holder) {
        function markGone() {
            ledger.markGone(holder);
        }

        return {
            release: () => {
                ledger.releaseHold(holder.holdId, holder);
            },
            watch: (ended) => {
                //  Resolved or rejected, the request is over. A reason
                //  handled here is not an unhandled rejection.
                ended.then(markGone, markGone);
            },
        };
    }

    //  The hold for a model, when it is one a request may join
    //  without the budget being asked: under ten minutes old.
    //
    //  A hold used to be dropped at that age, so a request that came
    //  later found none and was judged as a load of its own. A hold
    //  now lives as long as a request waits on it, and joining one
    //  with no check at any age would let through requests that were
    //  refused before. So the gate keeps the old line: past ten
    //  minutes the budget is asked again (findLongHold).
    function findRecentHold(name) {
        const hold = ledger.findHold(name);

        if (!hold) {
            return null;
        }

        if (now() - hold.createdMs >= HOLD_TTL_MS) {
            return null;
        }

        return hold;
    }

    //  The hold for a model, when it is ten minutes old or more. A
    //  request for that model is judged against the budget like a
    //  first request for it, with this hold left out of the sum: the
    //  hold is the same load, not a second one. When it fits, the
    //  request joins the hold, so the model still counts once.
    function findLongHold(name) {
        const hold = ledger.findHold(name);

        if (!hold) {
            return null;
        }

        if (now() - hold.createdMs < HOLD_TTL_MS) {
            return null;
        }

        return hold;
    }

    //  A new hold, and the handle of the request that opened it.
    function openHold(hold) {
        const entry = ledger.addHold(hold);

        return holdHandle(entry.holders[0]);
    }

    //  The handle of a request that joins a hold another one opened.
    //  `bytes` is the model's size as this request was sized: the
    //  hold counts at the largest of its requests (ledger.retainHold).
    function joinHold(entry, requestId, bytes) {
        const holder = ledger.retainHold(entry.id, requestId, bytes);

        return holdHandle(holder);
    }

    //  The hold a request leaves the gate with, once the budget has
    //  said its model fits.
    //
    //  A model that has a hold already is joined to it, whatever the
    //  config says of the model now. A saved config can pin a model
    //  while it loads, and a request for it that found the hold under
    //  ten minutes old joined it then, too. Otherwise a pinned model
    //  needs none, since its space is already out of `free`, and any
    //  other model opens one.
    function holdAfterFit(longHold, target, context) {
        if (longHold) {
            return joinHold(longHold, context.requestId, target.bytes);
        }

        if (target.pinned) {
            return null;
        }

        return openHold({
            bytes: target.bytes,
            model: target.model,
            requestId: context.requestId,
        });
    }

    //  Why the load fits, for the log row. A request that joins a hold
    //  ten minutes old was judged by a budget without that hold, so
    //  the row says whose hold it is and that the sum left it out.
    function describeFit(decision, longHold) {
        if (!longHold) {
            return decision.reason;
        }

        return `${decision.reason}; sharing the hold of request ` +
            `${longHold.requestId}, which that sum leaves out`;
    }

    /**
     * Lets a request through once its model is loaded or fits. Both
     * routes that forward loads call it through memory/gate.js, and
     * skip it entirely when hasJobs() is false.
     * @param {string} model - The model the request will be sent to.
     * @param {{ requestId: string, signal?: AbortSignal }} context
     */
    async function gateLoad(model, context) {
        const startedMs = now();
        const deadline = startedMs + defaultWaitMs;
        const name = model ? backend.canonicalName(model) : "";

        const subject = {
            subject: SUBJECT_LOAD,
            model: name,
            requestId: context.requestId,
        };

        let waited = false;
        let staleReads = 0;

        function admitUnchecked(reason) {
            const waitMs = now() - startedMs;

            if (waited) {
                log({ ...subject, event: "admit", reason, waitMs });
            }

            return { admitted: true, hold: null, waitedMs: waitMs };
        }

        while (true) {
            if (!name) {
                return admitUnchecked("no model named");
            }

            if (!ledger.hasJobs()) {
                return admitUnchecked("no reservation is held now");
            }

            if (context.signal?.aborted) {
                const waitMs = now() - startedMs;

                log({
                    ...subject,
                    event: "abandon",
                    reason: `the client left after ${seconds(waitMs)}`,
                    waitMs,
                });

                return {
                    admitted: false,
                    code: CODE_ABANDONED,
                    waitedMs: waitMs,
                };
            }

            //  Most requests while a job runs are for a model already
            //  loaded. One call to the backend settles those; the
            //  probe and the runners are read only when there is a
            //  load to judge.
            const mark = ledger.holdReleases();
            const residency = await readResidency();
            const loadedByName = loadedMap(residency);

            if (loadedByName.has(name)) {
                return admitUnchecked(`'${name}' is loaded now`);
            }

            //  Another request is loading this same model. The backend
            //  loads it once, so its hold counts the size once; this
            //  request joins the hold instead of being charged again.
            //  A hold ten minutes old is joined further down, once the
            //  budget has been asked (findRecentHold).
            const shared = findRecentHold(name);

            if (shared) {
                const hold = joinHold(
                    shared,
                    context.requestId,
                    sizeByName(name),
                );

                const waitMs = now() - startedMs;

                log({
                    ...subject,
                    event: "admit",
                    reason: `'${name}' is loading for request ` +
                        `${shared.requestId}; sharing its hold`,
                    bytes: shared.bytes,
                    waitMs,
                });

                return { admitted: true, hold, waitedMs: waitMs };
            }

            const [reading, inventory] = await Promise.all([
                readProbe(),
                readRunners(),
            ]);

            const machine = { reading, ...residency, ...inventory };

            if (!ledger.hasJobs()) {
                continue;
            }

            //  A hold ended while the backend was being read, so its
            //  model may be in neither the answer nor the ledger
            //  (SETTLED_READS). Read again before judging this load.
            if (readWentStale(mark)) {
                staleReads += 1;

                if (staleReads < SETTLED_READS) {
                    continue;
                }

                machine.loaded = null;
                machine.residencyError = STALE_READS;
            }

            //  Looked up here, after the last await, so the hold is
            //  one the ledger has at the moment of the decision.
            const longHold = findLongHold(name);
            const budget = budgetFrom(machine, longHold);
            const runners = runnerMap(machine);
            const target = describeTarget(
                name,
                budget,
                loadedByName,
                runners,
            );
            const decision = decideLoad(budget, target);

            if (decision.fits) {
                const hold = holdAfterFit(longHold, target, context);
                const reason = describeFit(decision, longHold);
                const waitMs = now() - startedMs;

                log({
                    ...subject,
                    event: "admit",
                    reason,
                    bytes: target.bytes,
                    waitMs,
                }, budget);

                return { admitted: true, hold, waitedMs: waitMs };
            }

            const outOfTime = now() >= deadline;

            if (decision.neverFits || outOfTime) {
                const reason = waited
                    ? `waited ${seconds(now() - startedMs)}; ${decision.reason}`
                    : decision.reason;

                log({
                    ...subject,
                    event: "refuse",
                    reason,
                    bytes: target.bytes,
                    waitMs: now() - startedMs,
                }, budget);

                return {
                    admitted: false,
                    code: CODE_MEMORY,
                    reason,
                    waitedMs: now() - startedMs,
                };
            }

            if (!waited) {
                log({
                    ...subject,
                    event: "wait",
                    reason: decision.reason,
                    bytes: target.bytes,
                }, budget);

                waited = true;
            }

            await sleep(Math.min(POLL_MS, deadline - now()), context.signal);
            staleReads = 0;
        }
    }

    /**
     * Notes a load the chat route is forwarding, so a job cannot be
     * admitted into the space of a model the backend has not listed
     * yet. Synchronous, with no call to the backend: it is the chat
     * route's fast path, run for every request that took no hold from
     * gateLoad. The model is counted at its known size, the largest
     * measured with the catalog's size_gib as its floor, in whatever
     * case the catalog spells the name, until the backend lists it or
     * the hold is released; with neither size under its own spelling
     * it is counted as unknown, which makes a job wait. No runner is
     * known on this path, so the hold's bytes say nothing about the
     * MLX runner: every decision judges the hold again with the
     * runners it reads, and counts a model on that runner with no
     * size_gib as unknown whatever the hold says (reservedFrom). A
     * model loading for another request shares its hold, and raises
     * it to this request's size when that is larger or not known. A
     * pinned model needs none.
     * @param {string} model - The model the request will be sent to.
     * @param {{ requestId: string }} context
     * @returns {{ release: () => void,
     *     watch: (ended: Promise<unknown>) => void } | null}
     */
    function trackLoad(model, context) {
        const name = model ? backend.canonicalName(model) : "";

        if (!name) {
            return null;
        }

        if (pinnedNames.has(name)) {
            return null;
        }

        const bytes = sizeByName(name);
        const shared = ledger.findHold(name);

        if (shared) {
            return joinHold(shared, context.requestId, bytes);
        }

        return openHold({ bytes, model: name, requestId: context.requestId });
    }

    //  ---- Reaping ---------------------------------------------------

    async function reapJob(entry) {
        const pids = [entry.pid, entry.childPid].filter((pid) => pid !== null);

        const answers = await Promise.all(pids.map(options.isAlive));

        if (answers.includes(true)) {
            return;
        }

        //  Unknown is kept: dropping a reservation whose job may still
        //  hold memory is the unsafe direction.
        if (answers.includes(null)) {
            if (!livenessWarned) {
                warn(
                    "⚠️  saxbyd cannot check processes; reservations " +
                        "will not be reaped",
                );
                livenessWarned = true;
            }

            return;
        }

        //  Released while kill -0 ran.
        if (!ledger.remove(entry.id)) {
            return;
        }

        log({
            subject: SUBJECT_JOB,
            event: "reap",
            reason: `no process left: pid ${pids.join(" and ")} ` +
                `${pids.length > 1 ? "have" : "has"} exited`,
            reservationId: entry.id,
            label: entry.label,
            pid: entry.pid,
            childPid: entry.childPid,
            bytes: entry.bytes,
        });
    }

    //  Collects a hold that was left behind: one no route released,
    //  though every request sharing it is over (isLeftBehind). It is
    //  a leak guard. One request that still waits keeps the hold for
    //  all of them.
    //
    //  The row names the oldest request that left it behind, not the
    //  one that opened it, which may have let go long before.
    function reapHold(entry) {
        const nowMs = now();

        const waitedOn = entry.holders.some((holder) =>
            !isLeftBehind(holder, nowMs)
        );

        if (waitedOn) {
            return;
        }

        ledger.remove(entry.id);

        log({
            subject: SUBJECT_LOAD,
            event: "reap",
            reason: `every request sharing the load hold ` +
                `(${entry.holders.length}) ended without releasing it; ` +
                `collected after ${seconds(HOLD_TTL_MS)}`,
            model: entry.model,
            requestId: entry.holders[0].requestId,
            bytes: entry.bytes,
        });
    }

    //  Ends a double count. Requests for one model that reach the gate
    //  together while a job is held are each judged before any of them
    //  has a hold, so each opens one, and the one load counts once per
    //  hold. Through v0.9.10 that ended at ten minutes, when every
    //  hold was dropped. A hold has no such limit now, so once one is
    //  that old its requests move to another hold for its model, when
    //  there is one.
    //
    //  Not sooner, and not at the gate. Counted once from the start, a
    //  load would leave room that was refused in those ten minutes, to
    //  jobs and to other loads. At ten minutes the hold used to count
    //  for nothing, so from then on once is never less than before.
    //
    //  The names must match exactly, as everywhere that a match makes
    //  the broker count less (foldSizes).
    function foldLongHold(entry) {
        if (now() - entry.createdMs < HOLD_TTL_MS) {
            return;
        }

        const other = ledger.holds().find((hold) => {
            if (hold === entry) {
                return false;
            }

            return hold.model === entry.model;
        });

        if (!other) {
            return;
        }

        ledger.foldHold(entry, other);
    }

    /**
     * Drops every reservation whose processes have all exited, and any
     * load hold that was left behind (reapHold). Then puts the holds
     * of one model together once they are ten minutes old
     * (foldLongHold). Runs every heartbeat interval.
     */
    async function sweep() {
        if (sweeping) {
            return;
        }

        sweeping = true;

        try {
            await Promise.all(ledger.jobs().map(reapJob));

            for (const entry of ledger.holds()) {
                reapHold(entry);
            }

            for (const entry of ledger.holds()) {
                foldLongHold(entry);
            }
        } finally {
            sweeping = false;
        }
    }

    function start() {
        if (sweepTimer !== null) {
            return;
        }

        sweepTimer = setInterval(() => {
            sweep().catch((err) => {
                warn(`⚠️  reservation sweep failed: ${err.message}`);
            });
        }, heartbeatMs);

        //  Never hold the process open just to sweep.
        Deno.unrefTimer(sweepTimer);
    }

    function stop() {
        if (sweepTimer === null) {
            return;
        }

        clearInterval(sweepTimer);
        sweepTimer = null;
    }

    //  ---- Reloading the config --------------------------------------

    /**
     * Takes the models and the backend address from a reloaded config.
     * Synchronous, and the ledger is not touched: a job admitted under
     * the old config keeps its reservation, and the next decision is
     * judged against the new pins and sizes.
     *
     * The `memory` block is NOT read again. The sweep timer and the
     * heartbeat interval are tied to jobs already running, so a change
     * there needs a restart (config/reload.js refuses it).
     * @param {Object} next - A validated Saxby config.
     */
    function reconfigure(next) {
        pinned = listPinned(next, backend.canonicalName);
        pinnedNames = new Set(pinned.map((term) => term.model));
        configured = listConfigured(next, backend.canonicalName);
        catalogSizes = mapCatalogSizes(next, backend.canonicalName);
        profileSizes = mapProfileSizes(next, backend.canonicalName);
        namedFloors = foldNamedSizes(catalogSizes, pinned);
        rowFloors = foldSizes([...catalogSizes, ...profileSizes]);
        upstreamUrl = next.upstream_url;

        //  The runners in hand came from the old address.
        runnersReading = null;
    }

    //  ---- Reading the state -----------------------------------------

    //  True for a model that is not pinned and that a semantic
    //  profile gives a size_gib. Once the backend lists it, it is
    //  sized by that profile (sizeGibOfRow), so no job is ever
    //  refused for it. A pinned model is not sized that way: its own
    //  size_gib is all its term reads.
    function isSizedOnceLoaded(model) {
        if (pinnedNames.has(model)) {
            return false;
        }

        return profileSizes.has(model);
    }

    //  Every model the config names that is on the MLX runner with no
    //  size_gib, loaded or not, so the gap can be shown before a job
    //  meets it. `pinned` and `loaded` say whether it is refusing jobs
    //  now: a pinned one always is, any other only while it is loaded.
    //  A model outside the config shows only while it is loaded, in
    //  the budget's own unknowns.
    //
    //  A catalog model with no size_gib of its own that a semantic
    //  profile does size is left out. Listed, it would be shown as
    //  refusing jobs while loaded, which is when its profile sizes
    //  it, and as needing a size_gib it has.
    function listUnsized(machine) {
        const loadedByName = loadedMap(machine);
        const runners = runnerMap(machine);
        const unsized = [];

        for (const entry of configured) {
            const runner = runners.get(entry.model) ?? null;

            if (!isUnsized(runner, entry.sizeGib)) {
                continue;
            }

            if (isSizedOnceLoaded(entry.model)) {
                continue;
            }

            unsized.push({
                model: entry.model,
                runner,
                pinned: pinnedNames.has(entry.model),
                loaded: loadedByName.has(entry.model),
            });
        }

        return unsized;
    }

    async function snapshot() {
        const machine = await readMachine();

        return {
            budget: budgetFrom(machine),
            jobs: ledger.jobs(),
            holds: ledger.holds(),
            unsized: listUnsized(machine),
        };
    }

    return {
        reserve,
        reregister,
        heartbeat,
        release,
        gateLoad,
        trackLoad,
        sweep,
        start,
        stop,
        reconfigure,
        snapshot,
        hasJobs: ledger.hasJobs,
        heartbeatIntervalS: memory.heartbeat_interval_s,
        defaultWaitMs,
    };
}
