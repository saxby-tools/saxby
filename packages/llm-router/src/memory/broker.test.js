import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes } from "@saxby/core";
import { createBroker } from "./broker.js";
import { createSizeCache } from "./sizes.js";

//  =====================================================================
//  Harness
//  =====================================================================
//  Everything the broker touches is faked: the probe, the backend, the
//  pids, the clock and sleep. A wait of ten seconds runs instantly.
//
//  The backend names no runner unless a test says so, like an Ollama
//  older than v0.40.0, so every test above "A model on the MLX runner"
//  also shows that such a backend is budgeted as it always was.
//
//  The budget, shaped like the M5 Max with round sizes:
//
//    ceiling 96 - margin 8 - pinned 31 - loaded 25 = 32 GiB free
//
//    pinned  gemma4:31b-128k 26, granite4:micro-h 4, bge-m3 1 (the
//            active embedder, pinned without asking)
//    loaded  qwen3.8:27b 25, not pinned

const WRAPPER = 4242;
const CHILD = 4243;

const QWEN = { name: "qwen3.8:27b", bytes: gibToBytes(25) };
const GEMMA = { name: "gemma4:31b-128k", bytes: gibToBytes(26) };

function testConfig(overrides = {}) {
    return {
        catalog: {
            "gemma4:31b-128k": { pinned: true, size_gib: 26 },
            "granite4:micro-h": { pinned: true, size_gib: 4 },
            "qwen3.8:27b": { pinned: false },
            "voxtral:32k": { pinned: false, size_gib: 10 },
            "other:7b": { pinned: false, size_gib: 5 },
        },
        semantic: {
            active: "bge-m3",
            profiles: {
                "bge-m3": { model: "bge-m3", size_gib: 1 },
            },
        },
        memory: {
            margin_gib: 8,
            wait_timeout_s: 10,
            heartbeat_interval_s: 10,
        },
        ...overrides,
    };
}

function canonicalName(name) {
    return name.includes(":") ? name : `${name}:latest`;
}

function harness(options = {}) {
    let ms = 0;
    let residency = options.loaded ?? [QWEN];
    let runners = options.runners ?? new Map();

    const alive = options.alive ?? new Map([[WRAPPER, true]]);
    const events = [];
    const warnings = [];
    const sleeps = [];

    let residencyReads = 0;
    let runnerReads = 0;

    const backend = {
        canonicalName,
        fetchRunners: () => {
            runnerReads += 1;

            if (runners instanceof Error) {
                return Promise.reject(runners);
            }

            return Promise.resolve(runners);
        },
        fetchResidency: () => {
            residencyReads += 1;

            if (residency instanceof Error) {
                return Promise.reject(residency);
            }

            //  The answer is what was loaded when the read began. The
            //  hook runs while the read is in flight: a model it loads
            //  shows in the next answer, and a hold it releases lands
            //  during this one.
            const answer = residency;

            options.onResidency?.(residencyReads, control);

            return Promise.resolve(answer);
        },
    };

    //  An adapter for a backend with no runners to tell apart has no
    //  such method at all.
    if (options.noRunnerMethod) {
        delete backend.fetchRunners;
    }

    let probeReads = 0;

    const probe = {
        //  True on the Linux GPU probes: memory.ceiling_gib may lower
        //  what they measure (ceiling.js). macOS leaves it out.
        configLowersCeiling: options.configLowersCeiling === true,
        read: () =>
            Promise.resolve({
                ceilingBytes: options.ceilingBytes === undefined
                    ? gibToBytes(96)
                    : options.ceilingBytes,
                ceilingSource: "fixture",
                usedBytes: gibToBytes(24),
                usedSource: "fixture wired",
            }).finally(() => {
                probeReads += 1;
            }),
    };

    const broker = createBroker({
        config: testConfig(options.config),
        probe,
        backend,
        upstreamUrl: "http://ollama.test",
        //  A pid not in the map is dead; null means "can't check".
        isAlive: (pid) =>
            Promise.resolve(alive.has(pid) ? alive.get(pid) : false),
        sizes: options.sizes ?? createSizeCache({ now: () => ms }),
        record: (event) => events.push(event),
        now: () => ms,
        sleep: (wait) => {
            ms += wait;
            sleeps.push(wait);
            options.onSleep?.(sleeps.length, control);

            return Promise.resolve();
        },
        warn: (message) => warnings.push(message),
    });

    const control = {
        broker,
        events,
        warnings,
        sleeps,
        alive,
        setLoaded: (models) => {
            residency = models;
        },
        setRunners: (next) => {
            runners = next;
        },
        advance: (by) => {
            ms += by;
        },
        probeReads: () => probeReads,
        residencyReads: () => residencyReads,
        runnerReads: () => runnerReads,
    };

    return control;
}

function kinds(events) {
    return events.map((event) => `${event.subject}:${event.event}`);
}

function reserve(broker, gib, extra = {}) {
    return broker.reserve({
        bytes: gibToBytes(gib),
        pid: WRAPPER,
        label: "sleep",
        ...extra,
    });
}

//  =====================================================================
//  Jobs
//  =====================================================================

Deno.test("broker — a job that fits is admitted at once", async () => {
    const { broker, events } = harness();
    const got = await reserve(broker, 30);

    assert(got.admitted);
    assertEquals(got.waitedMs, 0);
    assertEquals(kinds(events), ["job:admit"]);
    assertEquals(events[0].reservationId, got.reservation.id);
    assertEquals(broker.hasJobs(), true);
});

Deno.test("broker — the log row carries its budget", async () => {
    const { broker, events } = harness();

    await reserve(broker, 1);

    assertEquals(events[0].budget.freeBytes, gibToBytes(32));
    assertEquals(events[0].budget.usedBytes, gibToBytes(24));
});

Deno.test("broker — a job waits until a model unloads", async () => {
    const { broker, events } = harness({
        onSleep: (count, control) => {
            if (count === 2) {
                control.setLoaded([]);
            }
        },
    });

    const got = await reserve(broker, 40);

    assert(got.admitted);
    assertEquals(got.waitedMs, 2000);
    assertEquals(kinds(events), ["job:wait", "job:admit"]);
});

Deno.test("broker — a job with no room is refused in time", async () => {
    const { broker, events } = harness();
    const got = await reserve(broker, 40);

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertEquals(got.waitedMs, 10_000);
    assertStringIncludes(got.reason, "waited 10 s");
    assertEquals(kinds(events), ["job:wait", "job:refuse"]);
});

Deno.test("broker — a job's own timeout overrides the config's", async () => {
    const { broker } = harness();
    const got = await reserve(broker, 40, { timeoutMs: 3000 });

    assertEquals(got.waitedMs, 3000);
});

Deno.test("broker — a job that can never fit doesn't wait", async () => {
    const { broker, events, sleeps } = harness();

    //  96 - 8 - 31 pinned leaves 57, even with nothing else loaded.
    const got = await reserve(broker, 58);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "can never fit");
    assertEquals(sleeps, []);
    assertEquals(kinds(events), ["job:refuse"]);
});

Deno.test("broker — the auto-pinned embedder takes its space", async () => {
    const { broker } = harness();
    const snapshot = await broker.snapshot();
    const models = snapshot.budget.pinned.map((term) => term.model);

    assert(models.includes("bge-m3:latest"));

    //  Free is 32 only because bge-m3's 1 GiB is counted.
    const got = await reserve(broker, 32.5, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
});

Deno.test("broker — one probe reading serves a second of polls", async () => {
    const control = harness();

    await control.broker.snapshot();
    await control.broker.snapshot();

    assertEquals(control.probeReads(), 1);

    control.advance(1000);
    await control.broker.snapshot();

    assertEquals(control.probeReads(), 2);
});

Deno.test("broker — a dead pid is refused before anything else", async () => {
    const { broker, events } = harness({ alive: new Map() });
    const got = await reserve(broker, 1);

    assertEquals(got.code, "pid_not_alive");
    assertEquals(events, []);
});

Deno.test("broker — a pid that can't be checked is refused", async () => {
    const { broker } = harness({ alive: new Map([[WRAPPER, null]]) });
    const got = await reserve(broker, 1);

    assertEquals(got.code, "liveness_unknown");
});

Deno.test("broker — a client that leaves stops its wait", async () => {
    const controller = new AbortController();
    const { broker, events } = harness({
        onSleep: () => controller.abort(),
    });

    const got = await reserve(broker, 40, { signal: controller.signal });

    assertEquals(got.code, "abandoned");
    assertEquals(kinds(events), ["job:wait", "job:abandon"]);
});

Deno.test("broker — an unknown ceiling refuses at once", async () => {
    const { broker, sleeps } = harness({ ceilingBytes: null });
    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "ceiling is unknown");
    assertEquals(sleeps, []);
});

Deno.test("broker — ceiling_gib fills an unknown ceiling", async () => {
    const { broker } = harness({
        ceilingBytes: null,
        config: {
            memory: {
                margin_gib: 8,
                wait_timeout_s: 10,
                heartbeat_interval_s: 10,
                ceiling_gib: 96,
            },
        },
    });

    const got = await reserve(broker, 1);

    assert(got.admitted);
    assertStringIncludes(got.budget.ceilingSource, "memory.ceiling_gib");
});

//  A ceiling that cannot be one. The probe's own checks are the first
//  guard; these hold the broker's, for a number that got past them.
//  NaN, Infinity and 1.93e25 bytes each admitted a job of any size.
const BROKEN_CEILINGS = [NaN, Infinity, 1.93e25, -Infinity, 0, -1];

Deno.test("broker — a ceiling that cannot be one refuses jobs", async () => {
    for (const ceilingBytes of BROKEN_CEILINGS) {
        const { broker, sleeps, events } = harness({ ceilingBytes });

        for (const gib of [1, 500]) {
            const got = await reserve(broker, gib);

            assertEquals(got.admitted, false);
            assertEquals(got.budget.ceilingBytes, null);
            assertEquals(got.budget.freeBytes, null);
            assertStringIncludes(got.reason, "the memory ceiling is unknown");
            assertStringIncludes(got.reason, "it came from fixture");
        }

        //  A config gap: refused at once, and the row says why.
        assertEquals(sleeps, []);
        assertEquals(kinds(events), ["job:refuse", "job:refuse"]);
        assertEquals(events[0].budget.ceilingBytes, null);
    }
});

Deno.test("broker — ceiling_gib does not fill in for a bad one", async () => {
    //  memory.ceiling_gib stands in for a probe that cannot measure.
    //  One that measured wrong is not that: with 96 GiB in the config
    //  a job would run against a number nothing checked.
    //
    //  True on Linux too, where the smaller of the two counts and the
    //  config may lower a measured ceiling. 96 GiB is less than
    //  Infinity and than 1.93e25 bytes, and it still does not count.
    for (const configLowersCeiling of [false, true]) {
        for (const ceilingBytes of BROKEN_CEILINGS) {
            const { broker } = harness({
                ceilingBytes,
                configLowersCeiling,
                config: {
                    memory: {
                        margin_gib: 8,
                        wait_timeout_s: 10,
                        heartbeat_interval_s: 10,
                        ceiling_gib: 96,
                    },
                },
            });

            const got = await reserve(broker, 1);

            assertEquals(got.admitted, false);
            assertStringIncludes(got.reason, "it came from fixture");
        }
    }
});

Deno.test("broker — a ceiling_gib that cannot be one is unknown", async () => {
    //  JSON reads 1e999 as Infinity, and the schema asks only for a
    //  number above 0.
    for (const ceilingGib of [Infinity, 65537]) {
        const { broker, sleeps } = harness({
            ceilingBytes: null,
            config: {
                memory: {
                    margin_gib: 8,
                    wait_timeout_s: 10,
                    heartbeat_interval_s: 10,
                    ceiling_gib: ceilingGib,
                },
            },
        });

        const got = await reserve(broker, 500);

        assertEquals(got.admitted, false);
        assertEquals(sleeps, []);
        assertStringIncludes(got.reason, "the memory ceiling is unknown");
        assertStringIncludes(got.reason, "it came from memory.ceiling_gib");
    }
});

Deno.test("broker — a ceiling that cannot be one gates loads", async () => {
    for (const ceilingBytes of BROKEN_CEILINGS) {
        const { broker, events } = harness({ ceilingBytes });

        //  No job is admitted against such a ceiling, so this one is
        //  a wrapper registering again after saxbyd restarted.
        await broker.reregister(job());

        //  10 GiB by its size_gib. Against NaN or Infinity it "fits".
        const got = await gate(broker, "voxtral:32k");

        assertEquals(got.admitted, false);
        assertEquals(kinds(events), ["job:reregister", "load:refuse"]);
        assertStringIncludes(got.reason, "loading 'voxtral:32k' needs a");
        assertStringIncludes(got.reason, "the memory ceiling is unknown");
    }
});

Deno.test("broker — a backend that cannot answer refuses jobs", async () => {
    const { broker, setLoaded, sleeps } = harness();

    setLoaded(new Error("Could not reach Ollama"));

    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "Could not reach Ollama");

    //  It may answer on the next poll, so the job waits for it.
    assert(sleeps.length > 0);
});

Deno.test("broker — a job is admitted once the backend answers", async () => {
    const control = harness({
        onSleep: (count) => {
            if (count === 2) {
                control.setLoaded([QWEN]);
            }
        },
    });

    control.setLoaded(new Error("Could not reach Ollama"));

    const got = await reserve(control.broker, 1);

    assert(got.admitted);
    assertEquals(control.sleeps.length, 2);
});

Deno.test("broker — a pinned model with no size blocks jobs", async () => {
    const { broker } = harness({
        config: {
            catalog: { "gemma4:31b-128k": { pinned: true } },
            semantic: undefined,
        },
        loaded: [],
    });

    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "'gemma4:31b-128k' has no known size");
});

Deno.test("broker — a measured size outlives the unload", async () => {
    const control = harness({
        config: {
            catalog: { "gemma4:31b-128k": { pinned: true } },
            semantic: undefined,
        },
        loaded: [GEMMA],
    });

    //  Seen loaded once...
    await control.broker.snapshot();

    //  ...then unloaded. Its measured 26 GiB still counts.
    control.setLoaded([]);

    const snapshot = await control.broker.snapshot();

    assertEquals(snapshot.budget.pinned[0].source, "measured");
    assertEquals(snapshot.budget.freeBytes, gibToBytes(96 - 8 - 26));
});

//  =====================================================================
//  Re-registering, releasing, reaping
//  =====================================================================

function job(id = "kept-id") {
    return {
        id,
        bytes: gibToBytes(60),
        pid: WRAPPER,
        childPid: CHILD,
        label: "sleep",
    };
}

Deno.test("broker — a running job re-registers over budget", async () => {
    const { broker, events } = harness();
    const got = await broker.reregister(job());

    assert(got.admitted);
    assertEquals(got.reservation.id, "kept-id");
    assertEquals(kinds(events), ["job:reregister"]);
    assertStringIncludes(events[0].reason, "over budget");
});

Deno.test("broker — re-registering a known id is a heartbeat", async () => {
    const { broker, events } = harness();

    await broker.reregister(job());
    await broker.reregister(job());

    assertEquals(kinds(events), ["job:reregister"]);
});

Deno.test("broker — re-registering with no live pid is refused", async () => {
    const { broker } = harness({ alive: new Map() });
    const got = await broker.reregister(job());

    assertEquals(got.code, "pid_not_alive");
});

Deno.test("broker — releasing frees the memory and logs it", async () => {
    const { broker, events } = harness();
    const got = await reserve(broker, 1);

    assertEquals(broker.release(got.reservation.id)?.id, got.reservation.id);
    assertEquals(broker.hasJobs(), false);
    assertEquals(kinds(events), ["job:admit", "job:release"]);
});

Deno.test("broker — releasing an unknown id returns null", () => {
    assertEquals(harness().broker.release("ghost"), null);
});

Deno.test("broker — a job is kept while its child lives", async () => {
    const control = harness({
        alive: new Map([[WRAPPER, true], [CHILD, true]]),
    });

    const got = await reserve(control.broker, 1);

    control.broker.heartbeat(got.reservation.id, CHILD);

    //  The wrapper was killed with SIGKILL; its child runs on.
    control.alive.set(WRAPPER, false);
    await control.broker.sweep();

    assertEquals(control.broker.hasJobs(), true);
});

Deno.test("broker — a job is reaped once every pid has exited", async () => {
    const control = harness({
        alive: new Map([[WRAPPER, true], [CHILD, true]]),
    });

    const got = await reserve(control.broker, 1);

    control.broker.heartbeat(got.reservation.id, CHILD);
    control.alive.set(WRAPPER, false);
    control.alive.set(CHILD, false);
    await control.broker.sweep();

    assertEquals(control.broker.hasJobs(), false);
    assertEquals(kinds(control.events), ["job:admit", "job:reap"]);
    assertStringIncludes(control.events[1].reason, "4242 and 4243");
});

Deno.test("broker — a job that can't be checked is kept", async () => {
    const control = harness();

    await reserve(control.broker, 1);
    control.alive.set(WRAPPER, null);
    await control.broker.sweep();

    assertEquals(control.broker.hasJobs(), true);
    assertEquals(control.warnings.length, 1);
});

//  =====================================================================
//  Model loads
//  =====================================================================

function gate(broker, model) {
    return broker.gateLoad(model, { requestId: "req_test" });
}

Deno.test("load — a loaded model passes with no hold or row", async () => {
    const { broker, events } = harness();

    await reserve(broker, 1);

    const got = await gate(broker, "qwen3.8:27b");

    assert(got.admitted);
    assertEquals(got.hold, null);
    assertEquals(kinds(events), ["job:admit"]);
});

Deno.test("load — with no job held, nothing is checked", async () => {
    const { broker, events } = harness();
    const got = await gate(broker, "voxtral:32k");

    assert(got.admitted);
    assertEquals(events, []);
});

Deno.test("load — a model that fits is held until released", async () => {
    const { broker, events } = harness();

    await reserve(broker, 1);

    const got = await gate(broker, "voxtral:32k");

    assert(got.admitted);
    assertEquals(kinds(events), ["job:admit", "load:admit"]);

    const held = await broker.snapshot();

    assertEquals(held.budget.reservedBytes, gibToBytes(11));

    got.hold.release();

    const freed = await broker.snapshot();

    assertEquals(freed.budget.reservedBytes, gibToBytes(1));
});

Deno.test("load — two requests for one model share its hold", async () => {
    const { broker, events, sleeps } = harness();

    //  32 free - 20 reserved = 12; voxtral takes 10 of it, once.
    await reserve(broker, 20);

    const first = await gate(broker, "voxtral:32k");
    const second = await gate(broker, "voxtral:32k");

    async function reserved() {
        return (await broker.snapshot()).budget.reservedBytes;
    }

    assert(second.admitted);
    assertEquals(sleeps, []);
    assertStringIncludes(events[2].reason, "sharing its hold");
    assertEquals(await reserved(), gibToBytes(30));

    first.hold.release();

    assertEquals(await reserved(), gibToBytes(30));

    second.hold.release();

    assertEquals(await reserved(), gibToBytes(20));
});

Deno.test("load — a hold keeps a second model off its space", async () => {
    const { broker } = harness();

    //  32 free - 20 reserved = 12; voxtral takes 10 of it.
    await reserve(broker, 20);
    await gate(broker, "voxtral:32k");

    const got = await gate(broker, "other:7b");

    assertEquals(got.admitted, false);
});

Deno.test("load — a model that won't fit waits, then fails", async () => {
    const { broker, events } = harness();

    await reserve(broker, 30);

    const got = await gate(broker, "voxtral:32k");

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertStringIncludes(got.reason, "'voxtral:32k' needs 10.0 GiB");
    assertEquals(kinds(events), ["job:admit", "load:wait", "load:refuse"]);
    assertEquals(events[2].requestId, "req_test");
});

Deno.test("load — a pinned model passes even while unloaded", async () => {
    const { broker } = harness();

    await reserve(broker, 30);

    const got = await gate(broker, "gemma4:31b-128k");

    assert(got.admitted);
    assertEquals(got.hold, null);
});

//  A pinned model passes because its space is held out of free. With
//  no size known, no space was held, and the load would land beside a
//  running job in memory nothing set aside.
//
//  No job is admitted while a pinned size is unknown, so the job in
//  these tests got in another way: a wrapper registering again after
//  saxbyd restarted, or a config reload that pinned a model later.

const PINNED_NO_SIZE = "'gemma4:31b-128k' is pinned, but no space is " +
    "held for it: it has no known size; give it size_gib, or load it " +
    "once, whole, while no job holds memory";

function unsizedPin(options = {}) {
    return harness({
        config: {
            catalog: { "gemma4:31b-128k": { pinned: true } },
            semantic: undefined,
        },
        loaded: [],
        ...options,
    });
}

Deno.test("load — a pinned model with no size is refused", async () => {
    const { broker, events, sleeps } = unsizedPin();

    await broker.reregister(job());

    const got = await gate(broker, "gemma4:31b-128k");

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertEquals(got.reason, PINNED_NO_SIZE);

    //  A config gap: waiting cannot fill it.
    assertEquals(sleeps, []);
    assertEquals(kinds(events), ["job:reregister", "load:refuse"]);
    assertEquals(events[1].bytes, null);
    assertEquals(events[1].budget.freeBytes, null);
});

Deno.test("load — a model pinned under a job needs its size", async () => {
    const { broker } = harness({ loaded: [] });

    //  Admitted while nothing pinned lacked a size.
    assert((await reserve(broker, 1)).admitted);

    //  A saved edit then pins a model nothing has sized.
    const next = testConfig();

    next.catalog["qwen3.8:27b"] = { pinned: true };
    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);

    const got = await gate(broker, "qwen3.8:27b");

    assertEquals(got.admitted, false);
    assertStringIncludes(
        got.reason,
        "'qwen3.8:27b' is pinned, but no space is held for it",
    );
});

Deno.test("load — an unsized pin passes once it is sized", async () => {
    const control = unsizedPin();

    await control.broker.reregister(job());

    assertEquals(
        (await gate(control.broker, "gemma4:31b-128k")).admitted,
        false,
    );

    //  Loaded by a client that skips Saxby: it is in memory already,
    //  so a request for it changes nothing.
    control.setLoaded([GEMMA]);

    const loaded = await gate(control.broker, "gemma4:31b-128k");

    assert(loaded.admitted);
    assertEquals(loaded.hold, null);

    //  Unloaded again, its measured size holds its space.
    control.setLoaded([]);

    const measured = await gate(control.broker, "gemma4:31b-128k");

    assert(measured.admitted);
    assertEquals(measured.hold, null);
    assertEquals(control.events.at(-1).bytes, gibToBytes(26));
    assertStringIncludes(control.events.at(-1).reason, "is already held");
});

Deno.test("load — an unsized pin passes once no job is held", async () => {
    const { broker } = unsizedPin();

    //  With no job there is nothing to displace, and the load is how
    //  the model gets measured.
    const got = await gate(broker, "gemma4:31b-128k");

    assert(got.admitted);
});

Deno.test("load — the pinned embedder passes at its own size", async () => {
    const { broker, events } = harness();

    await reserve(broker, 30);

    //  Not loaded, never measured, and not in the catalog: its 1 GiB
    //  is on its semantic profile, where the budget reads it.
    const got = await gate(broker, "bge-m3");

    assert(got.admitted);
    assertEquals(got.hold, null);
    assertEquals(events.at(-1).bytes, gibToBytes(1));
    assertStringIncludes(events.at(-1).reason, "is already held");
});

//  A pinned model of known size passes because its space is held.
//  That holds only while everything counted fits. When the budget is
//  over, free is below zero and some of the pinned model's space is
//  in use by something else, so its load waits like any other.

const BIG = "fixture-big:1";

function bigHarness(options = {}) {
    return harness({
        config: { catalog: { [BIG]: { pinned: false, size_gib: 50 } } },
        loaded: [],
        ...options,
    });
}

function pinBig(broker) {
    const next = testConfig({
        catalog: { [BIG]: { pinned: true, size_gib: 50 } },
    });

    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);
}

Deno.test("load — a model pinned under a job waits for its space", async () => {
    const { broker, events } = bigHarness();

    //  96 - 8 - 1 for the embedder leaves 87; the job takes 60.
    const held = await reserve(broker, 60);

    assert(held.admitted);

    //  Not pinned, its 50 GiB do not fit in the 27 left.
    assertEquals((await gate(broker, BIG)).admitted, false);

    //  A saved edit pins it. Its 50 GiB are now counted as held, but
    //  the job is using 23 of them.
    pinBig(broker);

    const { budget } = await broker.snapshot();

    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 51 - 60));

    const got = await gate(broker, BIG);

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertEquals(
        got.reason,
        `waited 10 s; '${BIG}' is pinned, but the budget is over by ` +
            `23.0 GiB, so its space is not free; -23.0 GiB free (ceiling ` +
            `96.0 GiB - margin 8.0 GiB - pinned 51.0 GiB - loaded 0.0 GiB ` +
            `- reserved 60.0 GiB)`,
    );
    assertEquals(kinds(events).slice(-2), ["load:wait", "load:refuse"]);

    //  Once the job ends nothing is gated, and the model loads.
    broker.release(held.reservation.id);

    assert((await gate(broker, BIG)).admitted);
});

Deno.test("load — a pinned model passes once the budget is back", async () => {
    //  A 30 GiB job registers again after a restart, beside a 40 GiB
    //  model that loaded while no job was known: 96 - 8 - 51 - 40 - 30
    //  is 33 over. The model unloads during the wait, which leaves 7
    //  free, and the pinned model's space is its own again.
    const STRAY = { name: "fixture-stray:7b", bytes: gibToBytes(40) };

    const control = bigHarness({
        config: { catalog: { [BIG]: { pinned: true, size_gib: 50 } } },
        loaded: [STRAY],
        onSleep: (count) => {
            if (count === 1) {
                control.setLoaded([]);
            }
        },
    });

    await control.broker.reregister({ ...job(), bytes: gibToBytes(30) });

    const got = await gate(control.broker, BIG);

    assert(got.admitted);
    assertEquals(got.waitedMs, 1000);
    assertEquals(got.hold, null);

    //  The job is still running: it is the budget that came back.
    assertEquals(control.broker.hasJobs(), true);
    assertEquals(kinds(control.events), [
        "job:reregister",
        "load:wait",
        "load:admit",
    ]);
    assertStringIncludes(control.events[1].reason, "over by 33.0 GiB");
    assertStringIncludes(control.events[2].reason, "is already held");
    assertEquals(control.events[2].budget.freeBytes, gibToBytes(7));
});

//  The wait must not end because a term could not be read. Pinned 51
//  and reserved 60 are 23 GiB over a room of 88 whatever is loaded,
//  so a read of the backend that fails changes nothing that matters.

const OVER_AT_LEAST = `'${BIG}' is pinned, but the budget is over by ` +
    `at least 23.0 GiB, so its space is not free; that counts only what ` +
    `is known (ceiling 96.0 GiB - margin 8.0 GiB - pinned 51.0 GiB - ` +
    `loaded 0.0 GiB - reserved 60.0 GiB), and free memory is unknown: `;

async function overBudget(options = {}) {
    const control = bigHarness(options);

    assert((await reserve(control.broker, 60)).admitted);
    pinBig(control.broker);

    return control;
}

Deno.test("load — one failed read does not end a pinned wait", async () => {
    const DOWN = new Error("Could not reach Ollama");

    //  /api/ps fails on the fourth poll of the wait and answers again
    //  on the fifth. The load was let through at that fourth poll.
    const control = await overBudget({
        onSleep: (count, held) => {
            if (count === 3) {
                held.setLoaded(DOWN);
            }

            if (count === 4) {
                held.setLoaded([]);
            }
        },
    });

    const got = await gate(control.broker, BIG);

    assertEquals(got.admitted, false);
    assertEquals(got.waitedMs, 10_000);
    assertEquals(kinds(control.events).slice(-2), [
        "load:wait",
        "load:refuse",
    ]);
    assertStringIncludes(got.reason, "over by 23.0 GiB");
});

Deno.test("load — a silent backend holds an over-budget pin", async () => {
    const control = await overBudget();

    control.setLoaded(new Error("Could not reach Ollama"));

    const got = await gate(control.broker, BIG);

    assertEquals(got.admitted, false);
    assertEquals(
        got.reason,
        `waited 10 s; ${OVER_AT_LEAST}the backend could not say what is ` +
            `loaded: Could not reach Ollama`,
    );
});

Deno.test("load — unread runners hold an over-budget pin too", async () => {
    const control = await overBudget({
        onSleep: (count, held) => {
            if (count === 3) {
                held.setRunners(new Error("HTTP 500 for /api/tags"));
            }

            if (count === 4) {
                held.setRunners(new Map());
            }
        },
    });

    const got = await gate(control.broker, BIG);

    assertEquals(got.admitted, false);
    assertEquals(got.waitedMs, 10_000);
});

Deno.test("load — an unsized model beside it does not free a pin", async () => {
    //  A model loaded on the MLX runner with no size_gib makes free
    //  unknown. It holds memory all the same, and cannot make room.
    const control = await overBudget();

    control.setLoaded([{
        name: "fixture-stray:7b",
        bytes: gibToBytes(7),
        partial: false,
        runner: "mlx",
    }]);

    const got = await gate(control.broker, BIG);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, OVER_AT_LEAST);
    assertStringIncludes(got.reason, "'fixture-stray:7b' is loaded on");
});

Deno.test("load — a pinned model passes with free at zero", async () => {
    const { broker } = bigHarness({
        config: { catalog: { [BIG]: { pinned: true, size_gib: 50 } } },
    });

    //  96 - 8 - 51 leaves exactly 37.
    assert((await reserve(broker, 37)).admitted);
    assertEquals((await broker.snapshot()).budget.freeBytes, 0);

    const got = await gate(broker, BIG);

    assert(got.admitted);
    assertEquals(got.hold, null);
});

Deno.test("load — an unknown model passes once the job ends", async () => {
    let reservationId = null;

    const { broker, events } = harness({
        onSleep: (count, control) => {
            if (count === 1) {
                control.broker.release(reservationId);
            }
        },
    });

    reservationId = (await reserve(broker, 1)).reservation.id;

    const got = await gate(broker, "never-seen:1b");

    assert(got.admitted);
    assertEquals(kinds(events), [
        "job:admit",
        "load:wait",
        "job:release",
        "load:admit",
    ]);
    assertStringIncludes(events[3].reason, "no reservation is held");
});

Deno.test("load — an untagged name matches its loaded model", async () => {
    const { broker } = harness({
        loaded: [{ name: "bge-m3:latest", bytes: gibToBytes(1) }],
    });

    await reserve(broker, 1);

    const got = await gate(broker, "bge-m3");

    assert(got.admitted);
    assertEquals(got.hold, null);
});

//  =====================================================================
//  Forwarded loads
//  =====================================================================
//  Every request the chat route forwards is noted in the ledger, job
//  or no job, until the backend lists its model or the request ends.
//  Without that, a job could start in the space of a model the backend
//  has not listed yet (issue #40).

const VOXTRAL = { name: "voxtral:32k", bytes: gibToBytes(10) };

function track(broker, model, requestId = "req_fwd") {
    return broker.trackLoad(model, { requestId });
}

Deno.test("track — a forwarded load holds its space", async () => {
    const { broker, events } = harness();

    //  voxtral:32k is 10 GiB by size_gib and not loaded: 32 - 10 = 22.
    const hold = track(broker, "voxtral:32k");

    assertEquals(events, []);

    const refused = await reserve(broker, 25, { timeoutMs: 0 });

    assertEquals(refused.admitted, false);
    assertStringIncludes(refused.reason, "reserved 10.0 GiB");

    hold.release();

    const admitted = await reserve(broker, 25);

    assert(admitted.admitted);
});

Deno.test("track — a load of unknown size makes a job wait", async () => {
    let hold = null;

    const { broker, events } = harness({
        onSleep: (count) => {
            if (count === 2) {
                hold.release();
            }
        },
    });

    hold = track(broker, "never-seen:1b");

    const got = await reserve(broker, 1);

    assert(got.admitted);
    assertEquals(got.waitedMs, 2000);
    assertEquals(kinds(events), ["job:wait", "job:admit"]);
    assertStringIncludes(
        events[0].reason,
        "'never-seen:1b' is loading with no known size",
    );
});

Deno.test("track — a measured size beats size_gib", async () => {
    const control = harness({
        loaded: [QWEN, { name: "other:7b", bytes: gibToBytes(7) }],
    });

    //  Seen loaded at 7 GiB, against a size_gib of 5...
    await control.broker.snapshot();

    //  ...then unloaded. A forwarded load counts the 7.
    control.setLoaded([QWEN]);
    track(control.broker, "other:7b");

    const { budget } = await control.broker.snapshot();

    assertEquals(budget.reservedBytes, gibToBytes(7));
});

Deno.test("track — a load the backend lists counts once", async () => {
    const control = harness();

    track(control.broker, "voxtral:32k");
    control.setLoaded([QWEN, VOXTRAL]);

    const { budget } = await control.broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(35));
    assertEquals(budget.reservedBytes, 0);
});

Deno.test("track — a pinned model and no model need no hold", async () => {
    const { broker } = harness();

    assertEquals(track(broker, "gemma4:31b-128k"), null);
    assertEquals(track(broker, ""), null);

    const { budget, holds } = await broker.snapshot();

    assertEquals(holds, []);
    assertEquals(budget.reservedBytes, 0);
});

Deno.test("track — two requests for one model share its hold", async () => {
    const { broker } = harness();

    const first = track(broker, "voxtral:32k", "req_1");
    const second = track(broker, "voxtral:32k", "req_2");

    async function reserved() {
        return (await broker.snapshot()).budget.reservedBytes;
    }

    assertEquals(await reserved(), gibToBytes(10));

    first.release();

    assertEquals(await reserved(), gibToBytes(10));

    second.release();

    assertEquals(await reserved(), 0);
});

Deno.test("track — a gated load joins a forwarded hold", async () => {
    const { broker, events } = harness();

    track(broker, "voxtral:32k");

    //  32 free - 10 held = 22; the job takes 20 of it.
    await reserve(broker, 20);

    const got = await gate(broker, "voxtral:32k");

    assert(got.admitted);
    assertStringIncludes(events[1].reason, "sharing its hold");
    const { budget } = await broker.snapshot();

    assertEquals(budget.reservedBytes, gibToBytes(30));
});

//  =====================================================================
//  How long a hold lives
//  =====================================================================
//  A hold stands for a load the backend has not listed yet, so it
//  lives for as long as a request waits on that load. Through v0.9.10
//  the sweep dropped any hold ten minutes old. On the reference
//  machine that dropped 18 in six weeks, each with a request still
//  waiting for its first byte, and the model's space then read as
//  free. The sweep now collects a hold only when every request
//  sharing it is over AND has had its ten minutes: a hold some path
//  forgot to release.

const TEN_MINUTES_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

//  A request's end as the HTTP server reports it (Deno.serve's
//  `completed`): a promise the test settles by hand. Awaiting it
//  afterwards lets the broker's own reaction run first, since the
//  broker attached its reaction before the test did.
function requestEnd() {
    let finish = null;
    let fail = null;

    const ended = new Promise((resolve, reject) => {
        finish = resolve;
        fail = reject;
    });

    return {
        ended,
        finish: async () => {
            finish();
            await ended;
        },
        fail: async () => {
            fail(new Error("the client left"));
            await ended.catch(() => {});
        },
    };
}

async function sweepAfter(control, ms) {
    control.advance(ms);
    await control.broker.sweep();
}

async function heldFor(broker) {
    const { budget, holds } = await broker.snapshot();

    return { holds: holds.length, reservedBytes: budget.reservedBytes };
}

//  The case the log showed: a request waits an hour for its first
//  byte, and a job asks meanwhile. 32 free - 10 held = 22, so a job
//  of 25 must not fit. With the hold dropped at ten minutes it did.
Deno.test("hold — a job is kept out of a load an hour late", async () => {
    const control = harness();

    track(control.broker, "voxtral:32k");

    await sweepAfter(control, HOUR_MS);

    const got = await reserve(control.broker, 25, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "reserved 10.0 GiB");
    assertEquals(kinds(control.events), ["job:refuse"]);
});

Deno.test("hold — a watched request still waiting keeps it", async () => {
    const control = harness();
    const end = requestEnd();

    track(control.broker, "voxtral:32k").watch(end.ended);

    await sweepAfter(control, HOUR_MS);

    assertEquals(await heldFor(control.broker), {
        holds: 1,
        reservedBytes: gibToBytes(10),
    });
    assertEquals(control.events, []);
});

Deno.test("hold — a gated load keeps its hold as long", async () => {
    const control = harness();

    await reserve(control.broker, 1);

    const got = await gate(control.broker, "voxtral:32k");

    assert(got.admitted);

    await sweepAfter(control, HOUR_MS);

    assertEquals(await heldFor(control.broker), {
        holds: 1,
        reservedBytes: gibToBytes(11),
    });
});

//  A hold's age is its first request's. One of the 18 was dropped 3
//  seconds after a request joined it, and two were dropped after the
//  request that opened them had its answer.
Deno.test("hold — a late sharer is not dropped for its age", async () => {
    const control = harness();
    const first = track(control.broker, "voxtral:32k", "req_1");

    control.advance(TEN_MINUTES_MS - 3000);
    track(control.broker, "voxtral:32k", "req_2");

    //  The first request's first byte.
    first.release();

    await sweepAfter(control, 5000);

    assertEquals(await heldFor(control.broker), {
        holds: 1,
        reservedBytes: gibToBytes(10),
    });
    assertEquals(control.events, []);
});

//  While a request waits, the backend may list its model and then
//  drop it again. Listed, the model counts as loaded and not again as
//  held. Not listed, the hold is all that counts it.
Deno.test("hold — listed or not, a waiting load counts once", async () => {
    const control = harness();

    track(control.broker, "voxtral:32k");

    await sweepAfter(control, HOUR_MS);

    control.setLoaded([QWEN, VOXTRAL]);

    const listed = await control.broker.snapshot();

    assertEquals(listed.budget.loadedBytes, gibToBytes(35));
    assertEquals(listed.budget.reservedBytes, 0);
    assertEquals(listed.budget.freeBytes, gibToBytes(22));

    control.setLoaded([QWEN]);

    const dropped = await control.broker.snapshot();

    assertEquals(dropped.budget.loadedBytes, gibToBytes(25));
    assertEquals(dropped.budget.reservedBytes, gibToBytes(10));
    assertEquals(dropped.budget.freeBytes, gibToBytes(22));
});

//  The first byte ends the hold, as it always did. A response that
//  then streams for an hour holds nothing, and the sweep finds
//  nothing to collect.
Deno.test("hold — after its first byte a stream holds nothing", async () => {
    const control = harness();
    const end = requestEnd();
    const hold = track(control.broker, "voxtral:32k");

    hold.watch(end.ended);
    hold.release();

    await sweepAfter(control, HOUR_MS);
    await end.finish();
    await sweepAfter(control, HOUR_MS);

    assertEquals(await heldFor(control.broker), { holds: 0, reservedBytes: 0 });
    assertEquals(control.events, []);
});

//  A hold can outlive what was known when it was opened. Had the
//  later request opened a hold of its own, as it did when holds were
//  dropped at ten minutes, that hold would have had the later size.
//  So a shared hold counts at the largest size of its requests.
Deno.test("hold — a later request raises it to its own size", async () => {
    const control = harness();

    //  5 GiB by size_gib, and never seen loaded.
    track(control.broker, "other:7b", "req_1");

    assertEquals((await heldFor(control.broker)).reservedBytes, gibToBytes(5));

    //  Seen loaded whole at 7 GiB, then unloaded again.
    control.setLoaded([QWEN, { name: "other:7b", bytes: gibToBytes(7) }]);
    await control.broker.snapshot();
    control.setLoaded([QWEN]);

    track(control.broker, "other:7b", "req_2");

    assertEquals(await heldFor(control.broker), {
        holds: 1,
        reservedBytes: gibToBytes(7),
    });
});

Deno.test("hold — a later request of no known size hides it", async () => {
    const { broker } = harness();

    track(broker, "voxtral:32k", "req_1");

    //  A saved config takes the model's size_gib away.
    const next = testConfig();

    next.catalog["voxtral:32k"] = { pinned: false };
    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);
    track(broker, "voxtral:32k", "req_2");

    const { budget } = await broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(
        budget.unknowns.join("; "),
        "'voxtral:32k' is loading with no known size",
    );
});

//  An unknown size refuses every job, so for a job it is the careful
//  answer. For a pinned model's load it is not: that check sums only
//  what is known (budget.js, findOverrun), so a hold that turned
//  unknown counted as nothing, and the load was let into memory
//  another model was taking. The size one request knew has to count
//  beside the unknown. 96 - 8 - 21 pinned leaves 67 in both tests.
const HELD_PIN = "fixture-pin:20b";
const COMING = "fixture-coming:40b";

function pinHarness(coming) {
    return harness({
        config: {
            catalog: {
                [HELD_PIN]: { pinned: true, size_gib: 20 },
                [COMING]: { pinned: false, ...coming },
            },
        },
        loaded: [],
    });
}

function assertPinWaits(got) {
    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, `'${HELD_PIN}' is pinned`);
    assertStringIncludes(got.reason, "over by at least 23.0 GiB");
    assertStringIncludes(got.reason, "reserved 60.0 GiB");
    assertStringIncludes(
        got.reason,
        `'${COMING}' is loading with no known size`,
    );
}

Deno.test("hold — a size learned late counts against a pin", async () => {
    const control = pinHarness({});
    const { broker } = control;

    //  Nothing has sized the model, and no job is held.
    track(broker, COMING, "req_1");

    //  It loads at 40 GiB, which is measured. A job of 20 fits.
    control.setLoaded([{ name: COMING, bytes: gibToBytes(40) }]);
    assert((await reserve(broker, 20)).admitted);

    //  The backend drops it with the first request still waiting, and
    //  a second one asks ten minutes later. It fits: 67 - 20 = 47.
    control.setLoaded([]);
    await sweepAfter(control, TEN_MINUTES_MS);
    assert((await gate(broker, COMING)).admitted);

    //  A client that skips Saxby loads 30 GiB: 67 - 20 - 40 - 30.
    control.setLoaded([{
        name: "fixture-stray:7b",
        bytes: gibToBytes(30),
    }]);

    assertPinWaits(await gate(broker, HELD_PIN));
});

Deno.test("hold — a size lost to a saved config counts too", async () => {
    const control = pinHarness({ size_gib: 40 });
    const { broker } = control;

    assert((await reserve(broker, 20)).admitted);
    assert((await gate(broker, COMING)).admitted);

    //  A saved config takes the size_gib away, and a second request
    //  joins the hold with no size to give.
    const next = testConfig({
        catalog: {
            [HELD_PIN]: { pinned: true, size_gib: 20 },
            [COMING]: { pinned: false },
        },
    });

    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);
    assert((await gate(broker, COMING)).admitted);

    control.setLoaded([{
        name: "fixture-stray:7b",
        bytes: gibToBytes(30),
    }]);

    assertPinWaits(await gate(broker, HELD_PIN));
});

//  While a job holds memory, a request for a model that is loading
//  joins its hold without the budget being asked, for the hold's first
//  ten minutes. A hold that old used to be gone, and the request was
//  judged as a load of its own. It still is, so a request that would
//  not have fit then does not get through now by joining a hold that
//  lives longer. The model's own hold is left out of that one sum: it
//  is the same load.
//
//  That is one request, and not a promise about every one. Two that
//  arrive together past ten minutes used to open a hold each, and the
//  one load counted twice. Now both join the hold that is there, and
//  the second, or a job, can be let in where the double count refused
//  it. And a hold that lasts longer can refuse a job, so that a
//  smaller one which asks next fits (docs/memory-broker.md, "How long
//  a load is counted").
//
//  32 free - 10 held - 20 reserved = 2 here, and voxtral is 10 GiB.
async function longHeld(control) {
    track(control.broker, "voxtral:32k", "req_first");

    await reserve(control.broker, 20);
    await sweepAfter(control, TEN_MINUTES_MS);
}

Deno.test("hold — past ten minutes a sharer must fit, once", async () => {
    const control = harness();

    await longHeld(control);

    const got = await gate(control.broker, "voxtral:32k");

    assert(got.admitted);

    //  Judged with 12 free, the 2 and its own 10, and counted once.
    const admit = control.events.at(-1);

    assertEquals(admit.event, "admit");
    assertEquals(admit.budget.freeBytes, gibToBytes(12));
    assertEquals(admit.budget.reservedBytes, gibToBytes(20));
    assertStringIncludes(admit.reason, "needs 10.0 GiB and fits");
    assertStringIncludes(
        admit.reason,
        "sharing the hold of request req_first, which that sum leaves out",
    );

    const { budget, holds } = await control.broker.snapshot();

    assertEquals(holds.length, 1);
    assertEquals(holds[0].holders.length, 2);
    assertEquals(budget.reservedBytes, gibToBytes(30));
});

Deno.test("hold — past ten minutes a sharer that can't fit waits", async () => {
    const control = harness();

    await longHeld(control);

    //  A client that skips Saxby loads 7 GiB: the budget is 5 over.
    control.setLoaded([QWEN, { name: "other:7b", bytes: gibToBytes(7) }]);

    const got = await gate(control.broker, "voxtral:32k");

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "waited 10 s");
    assertStringIncludes(got.reason, "'voxtral:32k' needs 10.0 GiB");
    assertStringIncludes(got.reason, "5.0 GiB free");

    //  The first request still waits, and its load still counts.
    assertEquals(await heldFor(control.broker), {
        holds: 1,
        reservedBytes: gibToBytes(30),
    });
});

Deno.test("hold — under ten minutes a sharer is not asked", async () => {
    const control = harness();

    track(control.broker, "voxtral:32k", "req_first");

    await reserve(control.broker, 20);
    await sweepAfter(control, TEN_MINUTES_MS - 1000);

    control.setLoaded([QWEN, { name: "other:7b", bytes: gibToBytes(7) }]);

    const got = await gate(control.broker, "voxtral:32k");

    assert(got.admitted);
    assertStringIncludes(control.events.at(-1).reason, "sharing its hold");
});

//  Requests for one cold model that reach the gate together, with a
//  job held, are each judged before any of them has a hold. Each then
//  opens one, and one load counts once per request. Through v0.9.10
//  that ended at ten minutes, when the sweep dropped them all. With no
//  time limit it would last as long as the requests wait, so at ten
//  minutes the sweep puts them in one hold. Not sooner: a job that was
//  refused in those ten minutes still is.
//
//  32 free - 2 for the job - 10 for each hold of voxtral.
async function arriveTogether(control, count) {
    assert((await reserve(control.broker, 2)).admitted);

    const got = await Promise.all(
        Array.from(
            { length: count },
            (_, index) =>
                control.broker.gateLoad("voxtral:32k", {
                    requestId: `req_${index + 1}`,
                }),
        ),
    );

    assertEquals(got.map((one) => one.admitted), got.map(() => true));

    return got.map((one) => one.hold);
}

Deno.test("hold — loads that arrive together count once in time", async () => {
    const control = harness();
    const { broker } = control;

    await arriveTogether(control, 3);

    assertEquals(await heldFor(broker), {
        holds: 3,
        reservedBytes: gibToBytes(32),
    });

    await sweepAfter(control, TEN_MINUTES_MS - 1000);

    assertEquals((await heldFor(broker)).holds, 3);
    assertEquals(
        (await reserve(broker, 15, { timeoutMs: 0 })).admitted,
        false,
    );

    await sweepAfter(control, 1000);

    const { budget, holds } = await broker.snapshot();

    assertEquals(holds.length, 1);
    assertEquals(
        holds[0].holders.map((holder) => holder.requestId),
        ["req_1", "req_2", "req_3"],
    );
    assertEquals(budget.reservedBytes, gibToBytes(12));
    assert((await reserve(broker, 15, { timeoutMs: 0 })).admitted);
});

Deno.test("hold — one that moved is freed by its own requests", async () => {
    const control = harness();
    const { broker } = control;
    const [first, second, third] = await arriveTogether(control, 3);

    await sweepAfter(control, TEN_MINUTES_MS);

    first.release();
    first.release();
    third.release();

    assertEquals(await heldFor(broker), {
        holds: 1,
        reservedBytes: gibToBytes(12),
    });

    second.release();

    assertEquals(await heldFor(broker), {
        holds: 0,
        reservedBytes: gibToBytes(2),
    });
});

//  Moved, a request is still watched, and still has its own ten
//  minutes. One left behind is collected, one that waits keeps the
//  hold.
Deno.test("hold — one that moved can still be left behind", async () => {
    const control = harness();
    const { broker } = control;
    const [lost, waiting] = await arriveTogether(control, 2);
    const lostEnd = requestEnd();
    const waitingEnd = requestEnd();

    lost.watch(lostEnd.ended);
    waiting.watch(waitingEnd.ended);

    await sweepAfter(control, TEN_MINUTES_MS);
    await lostEnd.finish();
    await sweepAfter(control, HOUR_MS);

    assertEquals((await heldFor(broker)).holds, 1);

    await waitingEnd.finish();
    await broker.sweep();

    assertEquals((await heldFor(broker)).holds, 0);
});

//  Two models are two loads, however old their holds are. A name in
//  another case is another model here too: to match the two would make
//  the broker count less (foldSizes). That one has no size under its
//  own spelling, so it adds no bytes to the sum.
Deno.test("hold — two models' old holds stay apart", async () => {
    const control = harness();

    track(control.broker, "voxtral:32k", "req_1");
    track(control.broker, "other:7b", "req_2");
    track(control.broker, "Voxtral:32K", "req_3");

    await sweepAfter(control, HOUR_MS);

    assertEquals(await heldFor(control.broker), {
        holds: 3,
        reservedBytes: gibToBytes(10 + 5),
    });
});

//  A saved config can pin a model while it loads. Its hold stops
//  counting, since a pinned model's space is held anyway, but a
//  request for it still joins the hold, as one did before the hold's
//  tenth minute. Unpinned again, the hold counts for every request
//  still waiting on it.
Deno.test("hold — a model pinned while loading keeps sharers", async () => {
    const control = harness();

    await longHeld(control);

    const next = testConfig();

    next.catalog["voxtral:32k"] = { pinned: true, size_gib: 10 };
    next.upstream_url = "http://ollama.test";

    control.broker.reconfigure(next);

    const got = await gate(control.broker, "voxtral:32k");

    assert(got.admitted);
    assert(got.hold !== null);

    const { holds } = await control.broker.snapshot();

    assertEquals(holds.length, 1);
    assertEquals(holds[0].holders.length, 2);
});

//  The leak guard. A request that is over and never released its hold
//  can only be a path that forgot to. The row names that request.
Deno.test("hold — one left behind is collected once gone", async () => {
    const control = harness();
    const end = requestEnd();

    track(control.broker, "voxtral:32k", "req_lost").watch(end.ended);

    await end.finish();
    await sweepAfter(control, TEN_MINUTES_MS);

    assertEquals(await heldFor(control.broker), { holds: 0, reservedBytes: 0 });
    assertEquals(kinds(control.events), ["load:reap"]);
    assertEquals(control.events[0].requestId, "req_lost");
    assertEquals(control.events[0].model, "voxtral:32k");
    assertEquals(control.events[0].bytes, gibToBytes(10));
    assertEquals(
        control.events[0].reason,
        "every request sharing the load hold (1) ended without " +
            "releasing it; collected after 600 s",
    );
});

//  Never sooner than releases through v0.9.10 dropped it, so no hold
//  ends earlier than it did before.
Deno.test("hold — one left behind is kept ten minutes", async () => {
    const control = harness();
    const end = requestEnd();

    track(control.broker, "voxtral:32k").watch(end.ended);

    await end.finish();
    await sweepAfter(control, TEN_MINUTES_MS - 1000);

    assertEquals((await heldFor(control.broker)).holds, 1);

    await sweepAfter(control, 1000);

    assertEquals((await heldFor(control.broker)).holds, 0);
});

//  The ten minutes are each request's own. A hold is as old as its
//  first request, so by the hold's age a request that joined late
//  and was left behind would be collected at once.
Deno.test("hold — a late sharer left behind has its own time", async () => {
    const control = harness();
    const end = requestEnd();
    const first = track(control.broker, "voxtral:32k", "req_1");

    control.advance(TEN_MINUTES_MS - 1000);
    track(control.broker, "voxtral:32k", "req_lost").watch(end.ended);
    first.release();

    await end.finish();
    await sweepAfter(control, 2000);

    assertEquals((await heldFor(control.broker)).holds, 1);

    await sweepAfter(control, TEN_MINUTES_MS - 2000);

    assertEquals((await heldFor(control.broker)).holds, 0);
    assertEquals(control.events[0].requestId, "req_lost");
});

//  Deno settles the promise either way. A request that failed is as
//  over as one that was answered.
Deno.test("hold — a request that ended badly is gone too", async () => {
    const control = harness();
    const end = requestEnd();

    track(control.broker, "voxtral:32k").watch(end.ended);

    await end.fail();
    await sweepAfter(control, TEN_MINUTES_MS);

    assertEquals((await heldFor(control.broker)).holds, 0);
    assertEquals(kinds(control.events), ["load:reap"]);
});

Deno.test("hold — one sharer still waiting keeps it for all", async () => {
    const control = harness();
    const lost = requestEnd();
    const waiting = requestEnd();

    track(control.broker, "voxtral:32k", "req_lost").watch(lost.ended);
    track(control.broker, "voxtral:32k", "req_waiting").watch(waiting.ended);

    await lost.finish();
    await sweepAfter(control, HOUR_MS);

    assertEquals((await heldFor(control.broker)).holds, 1);
    assertEquals(control.events, []);

    await waiting.finish();
    await control.broker.sweep();

    assertEquals((await heldFor(control.broker)).holds, 0);
    assertEquals(control.events[0].requestId, "req_lost");
    assertStringIncludes(control.events[0].reason, "load hold (2) ended");
});

//  The row names a request that left the hold behind, not the one
//  that opened it: that one may have let go long before.
Deno.test("hold — the row names who left it, not who opened", async () => {
    const control = harness();
    const end = requestEnd();
    const opener = track(control.broker, "voxtral:32k", "req_opener");

    track(control.broker, "voxtral:32k", "req_lost").watch(end.ended);
    opener.release();

    await end.finish();
    await sweepAfter(control, TEN_MINUTES_MS);

    assertEquals(control.events[0].requestId, "req_lost");
    assertStringIncludes(control.events[0].reason, "load hold (1) ended");
});

//  A handle lets go of its own share and no other. Through v0.9.10 a
//  second release took the next request's share with it.
Deno.test("hold — a second release takes no other share", async () => {
    const { broker } = harness();
    const first = track(broker, "voxtral:32k", "req_1");

    track(broker, "voxtral:32k", "req_2");

    first.release();
    first.release();

    assertEquals(await heldFor(broker), {
        holds: 1,
        reservedBytes: gibToBytes(10),
    });
});

Deno.test("hold — a late release leaves the next hold alone", async () => {
    const control = harness();
    const end = requestEnd();
    const lost = track(control.broker, "voxtral:32k", "req_lost");

    lost.watch(end.ended);

    await end.finish();
    await sweepAfter(control, TEN_MINUTES_MS);

    track(control.broker, "voxtral:32k", "req_next");
    lost.release();

    assertEquals(await heldFor(control.broker), {
        holds: 1,
        reservedBytes: gibToBytes(10),
    });
});

//  saxbyd stopping leaves nothing behind. The ledger is memory, the
//  sweep's timer is the only thing the broker starts, and a request
//  that never ends is only a promise nobody settles. Deno's test
//  runner fails this test if a timer is still running at its end.
Deno.test("hold — stopping with a request waiting leaks nothing", () => {
    const { broker } = harness();

    broker.start();

    track(broker, "voxtral:32k").watch(new Promise(() => {}));

    broker.stop();
});

//  =====================================================================
//  The size_gib floor
//  =====================================================================
//  A loaded model is counted at the larger of what the backend reports
//  and its size_gib, whatever runner it is on. Nothing pinned here but
//  the embedder, 1 GiB, so free is 96 - 8 - 1 - loaded.

const MLX = "fixture-mlx:27b";

function mlxHarness(options = {}) {
    const { config, ...rest } = options;

    return harness({
        config: {
            catalog: { [MLX]: { pinned: false, size_gib: 44 } },
            ...config,
        },
        ...rest,
    });
}

Deno.test("floor — a load under size_gib counts at size_gib", async () => {
    const { broker } = mlxHarness({
        loaded: [{ name: MLX, bytes: gibToBytes(17) }],
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(44));
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 44));

    //  A job that the reported 17 GiB would have let in.
    const got = await reserve(broker, 50, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "loaded 44.0 GiB");
});

Deno.test("floor — a load above its size_gib keeps the larger", async () => {
    const { broker } = mlxHarness({
        loaded: [{ name: MLX, bytes: gibToBytes(50) }],
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(50));
});

Deno.test("floor — an uncatalogued model keeps its report", async () => {
    const { broker } = mlxHarness({
        loaded: [{ name: "fixture-stray:7b", bytes: gibToBytes(7) }],
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(7));
});

Deno.test("floor — a pinned model under its floor counts once", async () => {
    const { broker } = mlxHarness({
        config: { catalog: { [MLX]: { pinned: true, size_gib: 44 } } },
        loaded: [{ name: MLX, bytes: gibToBytes(17) }],
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.pinned[0], {
        model: MLX,
        runner: null,
        bytes: gibToBytes(44),
        source: "size_gib",
    });
    assertEquals(budget.pinnedBytes, gibToBytes(44 + 1));
    assertEquals(budget.loadedBytes, 0);
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 45));
});

Deno.test("floor — a remembered size is floored, not the row", async () => {
    const sizes = createSizeCache({ now: () => 0 });

    const control = mlxHarness({
        sizes,
        loaded: [{ name: MLX, bytes: gibToBytes(17) }],
    });

    //  Seen loaded whole at 17 GiB, then unloaded.
    await control.broker.snapshot();
    control.setLoaded([]);

    //  The cache keeps what the backend said...
    assertEquals(sizes.get(MLX)?.bytes, gibToBytes(17));

    //  ...and every count of it is floored: a forwarded load holds 44,
    //  and a gated load needs 44.
    const hold = track(control.broker, MLX);
    const held = await control.broker.snapshot();

    assertEquals(held.budget.reservedBytes, gibToBytes(44));

    hold.release();

    await reserve(control.broker, 1);

    const got = await gate(control.broker, MLX);
    const admit = control.events.at(-1);

    assert(got.admitted);
    assertEquals(admit.event, "admit");
    assertEquals(admit.bytes, gibToBytes(44));
    assertStringIncludes(admit.reason, "needs 44.0 GiB");
});

//  =====================================================================
//  A model on the MLX runner
//  =====================================================================
//  For a model on Ollama's MLX runner, a stock backend reports the
//  runner's last reading of what it holds: the weights right after a
//  load, and more as its cache fills (issue #45). That is a reading,
//  not a size, and nothing says whether a backend reports more than
//  that. So such a model is sized by its size_gib alone, and with
//  none its size is unknown wherever it would count.
//
//  Two fixture models, both on the MLX runner: MLX has a size_gib of
//  44, BARE has none. Nothing is pinned but the embedder, 1 GiB.

const BARE = "fixture-bare:27b";
const EMBEDDER = "bge-m3:latest";

const MLX_RUNNERS = new Map([[MLX, "mlx"], [BARE, "mlx"]]);

const UNSIZED_WHY = "what Ollama reports for that runner may be only " +
    "what it holds so far";

const UNSIZED_FIX = "give it size_gib in the config, sized at the " +
    "context length it is loaded with";

function onMlx(name, gib) {
    return { name, bytes: gibToBytes(gib), partial: false, runner: "mlx" };
}

function bareHarness(options = {}) {
    const { config, ...rest } = options;

    return harness({
        config: {
            catalog: {
                [MLX]: { pinned: false, size_gib: 44 },
                [BARE]: { pinned: false },
            },
            ...config,
        },
        runners: MLX_RUNNERS,
        loaded: [],
        ...rest,
    });
}

function remembered(model, gib) {
    return createSizeCache({
        rows: [{
            model,
            bytes: gibToBytes(gib),
            measuredAt: "2026-10-30T00:00:00.000Z",
        }],
    });
}

Deno.test("mlx — loaded with no size_gib, free is unknown", async () => {
    const { broker } = bareHarness({ loaded: [onMlx(BARE, 17)] });

    const { budget } = await broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.loadedBytes, 0);
    assertEquals(budget.loaded, [{
        model: BARE,
        runner: "mlx",
        bytes: null,
        source: "unknown",
    }]);
    assertEquals(budget.unknowns, [
        `'${BARE}' is loaded on Ollama's MLX runner and has no ` +
        `size_gib: ${UNSIZED_WHY}; ${UNSIZED_FIX}`,
    ]);
});

Deno.test("mlx — a job beside it waits, then hears the fix", async () => {
    const { broker, events, sleeps } = bareHarness({
        loaded: [onMlx(BARE, 17)],
    });

    //  The 17 GiB the backend reports would have let this in.
    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertEquals(got.budget.freeBytes, null);

    //  It is waited on: the model may unload within the wait.
    assert(sleeps.length > 0);
    assertEquals(kinds(events), ["job:wait", "job:refuse"]);

    assertStringIncludes(got.reason, "waited 10 s");
    assertStringIncludes(got.reason, `'${BARE}' is loaded on Ollama's MLX`);
    assertStringIncludes(got.reason, UNSIZED_WHY);
    assertStringIncludes(got.reason, UNSIZED_FIX);
});

Deno.test("mlx — the job runs once the model unloads", async () => {
    const control = bareHarness({
        loaded: [onMlx(BARE, 17)],
        onSleep: (count) => {
            if (count === 2) {
                control.setLoaded([]);
            }
        },
    });

    const got = await reserve(control.broker, 1);

    assert(got.admitted);
    assertEquals(got.waitedMs, 2000);
});

Deno.test("mlx — with size_gib it is sized as before", async () => {
    const under = bareHarness({ loaded: [onMlx(MLX, 17)] });
    const over = bareHarness({ loaded: [onMlx(MLX, 50)] });

    const low = (await under.broker.snapshot()).budget;
    const high = (await over.broker.snapshot()).budget;

    assertEquals(low.loaded, [{
        model: MLX,
        runner: "mlx",
        bytes: gibToBytes(44),
        source: "size_gib",
    }]);
    assertEquals(low.freeBytes, gibToBytes(96 - 8 - 1 - 44));

    assertEquals(high.loaded[0].bytes, gibToBytes(50));
    assertEquals(high.loaded[0].source, "loaded");
    assertEquals(high.unknowns, []);
});

Deno.test("mlx — pinned with no size_gib refuses at once", async () => {
    const pinnedBare = { catalog: { [BARE]: { pinned: true } } };

    const unloaded = bareHarness({ config: pinnedBare });
    const loaded = bareHarness({
        config: pinnedBare,
        loaded: [onMlx(BARE, 17)],
    });

    for (const control of [unloaded, loaded]) {
        const got = await reserve(control.broker, 1);

        assertEquals(got.admitted, false);

        //  A config gap: waiting cannot fill it.
        assertEquals(control.sleeps.length, 0);
        assertStringIncludes(
            got.reason,
            `pinned model '${BARE}' is on Ollama's MLX runner and has ` +
                `no size_gib: ${UNSIZED_WHY}; ${UNSIZED_FIX}`,
        );

        //  Loading it once would measure nothing, so it is not offered.
        assert(!got.reason.includes("load it once"));
    }
});

Deno.test("mlx — a pinned load with no size_gib is refused", async () => {
    const control = bareHarness({
        config: { catalog: { [BARE]: { pinned: true } } },
        sizes: remembered(BARE, 17),
    });

    await control.broker.reregister(job());

    const got = await gate(control.broker, BARE);

    //  The 17 GiB remembered from the MLX runner is not its size, so
    //  no space is held for it and its load is not let through.
    assertEquals(got.admitted, false);
    assertEquals(control.sleeps, []);
    assertEquals(
        got.reason,
        `'${BARE}' is pinned, but no space is held for it: '${BARE}' is ` +
            `on Ollama's MLX runner and has no size_gib: ${UNSIZED_WHY}; ` +
            UNSIZED_FIX,
    );
});

Deno.test("mlx — a remembered reading is not its size", async () => {
    const pinnedBare = { catalog: { [BARE]: { pinned: true } } };

    //  A row an earlier saxbyd kept from the MLX runner: 17 GiB.
    const onMlxRunner = bareHarness({
        config: pinnedBare,
        sizes: remembered(BARE, 17),
    });

    const told = (await onMlxRunner.broker.snapshot()).budget;

    assertEquals(told.pinned[0], {
        model: BARE,
        runner: "mlx",
        bytes: null,
        source: "unknown",
    });
    assertEquals(told.freeBytes, null);

    //  The same row, from a backend that names no runner: as before.
    const notTold = bareHarness({
        config: pinnedBare,
        sizes: remembered(BARE, 17),
        runners: new Map(),
    });

    const asBefore = (await notTold.broker.snapshot()).budget;

    assertEquals(asBefore.pinned[0], {
        model: BARE,
        runner: null,
        bytes: gibToBytes(17),
        source: "measured",
    });
    assertEquals(asBefore.freeBytes, gibToBytes(96 - 8 - 17 - 1));
});

Deno.test("mlx — a reading above size_gib still counts", async () => {
    const { broker } = bareHarness({
        config: { catalog: { [MLX]: { pinned: true, size_gib: 44 } } },
        sizes: remembered(MLX, 50),
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.pinned[0], {
        model: MLX,
        runner: "mlx",
        bytes: gibToBytes(50),
        source: "measured",
    });
});

Deno.test("mlx — the embedder's profile is sized the same way", async () => {
    const runners = new Map([[EMBEDDER, "mlx"]]);

    //  No size_gib in the profile, and a reading remembered from the
    //  MLX runner that must not stand in for one.
    const bare = harness({
        config: {
            semantic: {
                active: "bge-m3",
                profiles: { "bge-m3": { model: "bge-m3" } },
            },
        },
        sizes: remembered(EMBEDDER, 1),
        runners,
    });

    const got = await reserve(bare.broker, 1);

    assertEquals(got.admitted, false);
    assertEquals(bare.sleeps.length, 0);
    assertStringIncludes(
        got.reason,
        `pinned model '${EMBEDDER}' is on Ollama's MLX runner`,
    );

    //  With its profile's size_gib, 1 GiB, the fixture's usual budget.
    const sized = harness({ runners });

    assert((await reserve(sized.broker, 1)).admitted);
});

Deno.test("mlx — another runner is sized as before", async () => {
    const { broker } = bareHarness({
        loaded: [{ name: BARE, bytes: gibToBytes(17), runner: "llamacpp" }],
        runners: new Map([[BARE, "ggml"]]),
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.loaded, [{
        model: BARE,
        runner: "llamacpp",
        bytes: gibToBytes(17),
        source: "loaded",
    }]);
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 17));
});

Deno.test("mlx — a backend naming no runner is sized as before", async () => {
    const { broker } = bareHarness({
        loaded: [{ name: BARE, bytes: gibToBytes(17) }],
        runners: new Map(),
    });

    const { budget, unsized } = await broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(17));
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 17));
    assertEquals(unsized, []);
});

Deno.test("mlx — an adapter with no runner method is as before", async () => {
    //  The fixture's usual budget: 32 GiB free with Qwen loaded.
    const { broker, sleeps } = harness({ noRunnerMethod: true });

    const { budget, unsized } = await broker.snapshot();

    assertEquals(budget.runnersError, null);
    assertEquals(budget.unknowns, []);
    assertEquals(budget.freeBytes, gibToBytes(32));
    assertEquals(unsized, []);

    //  Read as "names no runner", never as a read that failed.
    const got = await reserve(broker, 1);

    assert(got.admitted);
    assertEquals(sleeps.length, 0);
});

Deno.test("mlx — the runner holding a model wins over its tag", async () => {
    //  Set to load on llama.cpp, held by the MLX runner.
    const held = bareHarness({
        loaded: [onMlx(BARE, 17)],
        runners: new Map([[BARE, "ggml"]]),
    });

    assertEquals((await held.broker.snapshot()).budget.freeBytes, null);

    //  Set to load on the MLX runner, held by llama.cpp.
    const served = bareHarness({
        loaded: [{ name: BARE, bytes: gibToBytes(17), runner: "llamacpp" }],
    });

    assertEquals(
        (await served.broker.snapshot()).budget.loadedBytes,
        gibToBytes(17),
    );
});

Deno.test("mlx — a row naming no runner hides nothing", async () => {
    //  /api/ps names no runner for the row; /api/tags says MLX. The
    //  silent row must not wipe what the inventory said.
    for (const silent of [undefined, null, ""]) {
        const row = { name: BARE, bytes: gibToBytes(17), runner: silent };

        const loose = bareHarness({ loaded: [row] });
        const pinned = bareHarness({
            config: { catalog: { [BARE]: { pinned: true } } },
            loaded: [row],
        });

        const asLoaded = (await loose.broker.snapshot()).budget;
        const asPinned = (await pinned.broker.snapshot()).budget;

        assertEquals(asLoaded.freeBytes, null);
        assertEquals(asLoaded.loaded[0].runner, "mlx");
        assertEquals(asLoaded.loaded[0].bytes, null);

        assertEquals(asPinned.freeBytes, null);
        assertEquals(asPinned.pinned[0], {
            model: BARE,
            runner: "mlx",
            bytes: null,
            source: "unknown",
        });
    }
});

Deno.test("mlx — a model outside the config is unknown too", async () => {
    const { broker } = bareHarness({
        loaded: [onMlx("fixture-stray:7b", 7)],
    });

    const { budget, unsized } = await broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], "'fixture-stray:7b' is loaded");

    //  The list names what the config can fix; a stray is not in it.
    assertEquals(unsized, [{
        model: BARE,
        runner: "mlx",
        pinned: false,
        loaded: false,
    }]);
});

Deno.test("mlx — what needs size_gib is listed before it loads", async () => {
    const control = bareHarness({
        config: {
            catalog: {
                [MLX]: { pinned: false, size_gib: 44 },
                [BARE]: { pinned: false },
                "fixture-pin:9b": { pinned: true },
                "fixture-gguf:7b": { pinned: false },
            },
        },
        runners: new Map([
            ...MLX_RUNNERS,
            ["fixture-pin:9b", "mlx"],
            ["fixture-gguf:7b", "llamacpp"],
        ]),
    });

    const atRest = await control.broker.snapshot();

    assertEquals(atRest.unsized, [
        { model: BARE, runner: "mlx", pinned: false, loaded: false },
        {
            model: "fixture-pin:9b",
            runner: "mlx",
            pinned: true,
            loaded: false,
        },
    ]);

    //  Once one loads, the list says it is refusing jobs now.
    control.setLoaded([onMlx(BARE, 17)]);

    const held = await control.broker.snapshot();

    assertEquals(held.unsized[0].loaded, true);
    assertEquals(held.unsized[1].loaded, false);
});

Deno.test("mlx — an embedder that needs size_gib is listed", async () => {
    const runners = new Map([[EMBEDDER, "mlx"]]);

    //  The active embedder is pinned without asking, so it is listed
    //  as refusing jobs whether it is loaded or not.
    const bare = harness({
        config: {
            catalog: {},
            semantic: {
                active: "bge-m3",
                profiles: { "bge-m3": { model: "bge-m3" } },
            },
        },
        loaded: [],
        runners,
    });

    assertEquals((await bare.broker.snapshot()).unsized, [{
        model: EMBEDDER,
        runner: "mlx",
        pinned: true,
        loaded: false,
    }]);

    //  With its profile's size_gib, it needs nothing.
    const sized = harness({ config: { catalog: {} }, loaded: [], runners });

    assertEquals((await sized.broker.snapshot()).unsized, []);
});

Deno.test("mlx — a forwarded load with no size_gib is unknown", async () => {
    let hold = null;

    const { broker, events } = bareHarness({
        onSleep: (count) => {
            if (count === 2) {
                hold.release();
            }
        },
    });

    hold = track(broker, BARE);

    const got = await reserve(broker, 1);

    assert(got.admitted);
    assertEquals(got.waitedMs, 2000);
    assertStringIncludes(
        events[0].reason,
        `'${BARE}' is loading on Ollama's MLX runner and has no size_gib`,
    );
    assertStringIncludes(events[0].reason, UNSIZED_FIX);
});

Deno.test("mlx — a hold's remembered bytes are not its size", async () => {
    const { broker } = bareHarness({ sizes: remembered(BARE, 17) });

    //  The path that notes a load may not ask the backend, so it has
    //  no runner in hand: the hold takes the 17 GiB that was
    //  remembered from the MLX runner...
    track(broker, BARE);

    //  ...and the decision, which does read the runners, does not
    //  count them. Counted, the 17 GiB would leave 70 GiB free.
    const { budget, holds } = await broker.snapshot();

    assertEquals(holds[0].bytes, gibToBytes(17));
    assertEquals(budget.reservedBytes, 0);
    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], `'${BARE}' is loading on`);

    const got = await reserve(broker, 60, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
});

Deno.test("mlx — a hold keeps no runner from an earlier read", async () => {
    const { broker } = bareHarness({ sizes: remembered(BARE, 17) });

    //  Asking first changes nothing: no answer is kept for the path
    //  that notes a load, and the decision reads its own.
    await broker.snapshot();

    track(broker, BARE);

    const { budget, holds } = await broker.snapshot();

    assertEquals(holds[0].bytes, gibToBytes(17));
    assertEquals(budget.reservedBytes, 0);
    assertEquals(budget.freeBytes, null);
});

Deno.test("mlx — a gated load waits, then fails with the fix", async () => {
    const { broker, events } = bareHarness();

    await reserve(broker, 1);

    const got = await gate(broker, BARE);

    assertEquals(got.admitted, false);
    assertEquals(kinds(events), ["job:admit", "load:wait", "load:refuse"]);
    assertEquals(
        got.reason,
        `waited 10 s; '${BARE}' is on Ollama's MLX runner and has no ` +
            `size_gib: ${UNSIZED_WHY}; ${UNSIZED_FIX}`,
    );
});

Deno.test("mlx — the gated load passes once the job ends", async () => {
    let reservationId = null;

    const { broker, events } = bareHarness({
        onSleep: (count, control) => {
            if (count === 1) {
                control.broker.release(reservationId);
            }
        },
    });

    reservationId = (await reserve(broker, 1)).reservation.id;

    const got = await gate(broker, BARE);

    assert(got.admitted);
    assertStringIncludes(events.at(-1).reason, "no reservation is held");
});

Deno.test("mlx — a gated load with size_gib needs its size_gib", async () => {
    const { broker, events } = bareHarness({ sizes: remembered(MLX, 17) });

    await reserve(broker, 1);

    const got = await gate(broker, MLX);

    assert(got.admitted);
    assertEquals(events.at(-1).bytes, gibToBytes(44));
});

Deno.test("mlx — a loaded model still serves its own requests", async () => {
    const control = bareHarness();

    await reserve(control.broker, 1);

    //  Loaded straight through the backend while the job runs.
    control.setLoaded([onMlx(BARE, 17)]);

    const own = await gate(control.broker, BARE);

    assert(own.admitted);
    assertEquals(own.hold, null);

    //  Any other load needs a budget, and there is none beside it.
    const other = await gate(control.broker, "other:7b");

    assertEquals(other.admitted, false);
    assertStringIncludes(other.reason, "loading 'other:7b' needs a budget");
    assertStringIncludes(other.reason, `'${BARE}' is loaded on Ollama's MLX`);
});

Deno.test("mlx — runners that cannot be read refuse jobs", async () => {
    const control = bareHarness({
        runners: new Error("Ollama returned HTTP 500 for /api/tags"),
        onSleep: (count) => {
            if (count === 2) {
                control.setRunners(MLX_RUNNERS);
            }
        },
    });

    const refused = await reserve(control.broker, 1, { timeoutMs: 0 });

    assertEquals(refused.admitted, false);
    assertStringIncludes(
        refused.reason,
        "the backend could not say which runner serves each model: " +
            "Ollama returned HTTP 500 for /api/tags",
    );

    //  It may answer on the next poll, so a job waits for it.
    const got = await reserve(control.broker, 1);

    assert(got.admitted);
    assertEquals(control.sleeps.length, 2);
});

Deno.test("mlx — the load gate refuses when runners go unread", async () => {
    const control = bareHarness();

    //  The job is admitted while the backend still answers.
    await reserve(control.broker, 1);

    control.setRunners(new Error("Ollama returned HTTP 500 for /api/tags"));
    control.advance(1000);

    //  44 GiB by size_gib, and it would fit. But with no answer on
    //  runners there is no budget to judge it by.
    const got = await gate(control.broker, MLX);

    assertEquals(got.admitted, false);
    assertEquals(kinds(control.events), [
        "job:admit",
        "load:wait",
        "load:refuse",
    ]);
    assertStringIncludes(got.reason, `loading '${MLX}' needs a budget`);
    assertStringIncludes(
        got.reason,
        "the backend could not say which runner serves each model: " +
            "Ollama returned HTTP 500 for /api/tags",
    );
});

Deno.test("mlx — the load gate goes on once runners are read", async () => {
    const control = bareHarness({
        onSleep: (count) => {
            if (count === 2) {
                control.setRunners(MLX_RUNNERS);
            }
        },
    });

    await reserve(control.broker, 1);

    control.setRunners(new Error("Ollama returned HTTP 500 for /api/tags"));
    control.advance(1000);

    const got = await gate(control.broker, MLX);

    assert(got.admitted);
    assertEquals(got.waitedMs, 2000);
    assertEquals(control.events.at(-1).bytes, gibToBytes(44));
});

Deno.test("mlx — one answer on runners serves a poll", async () => {
    const control = bareHarness();

    await control.broker.snapshot();
    await control.broker.snapshot();

    assertEquals(control.runnerReads(), 1);

    control.advance(1000);
    await control.broker.snapshot();

    assertEquals(control.runnerReads(), 2);
});

Deno.test("mlx — a size_gib added by a reload sizes the model", async () => {
    const { broker } = bareHarness({ loaded: [onMlx(BARE, 17)] });

    assertEquals((await reserve(broker, 1, { timeoutMs: 0 })).admitted, false);

    const next = testConfig({
        catalog: { [BARE]: { pinned: false, size_gib: 40 } },
    });

    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);

    const { budget, unsized } = await broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(40));
    assertEquals(budget.unknowns, []);
    assertEquals(unsized, []);
    assert((await reserve(broker, 1)).admitted);
});

//  =====================================================================
//  A semantic profile that is not the active one
//  =====================================================================
//  Only the active profile's model is pinned. Another profile's model
//  can still be loaded, and an embedder is never in the catalog, so
//  its profile is the one place its size_gib can live. While the
//  model is loaded, that size_gib is its floor.
//
//  bge-m3 is the active embedder, pinned at 1 GiB. SPARE is the model
//  of a second profile.

const SPARE = "fixture-spare:latest";

//  The config's catalog and semantic sections, with the second
//  profile as given.
function spareConfig(profile, options = {}) {
    return {
        catalog: options.catalog ?? {},
        semantic: {
            active: "bge-m3",
            profiles: {
                "bge-m3": { model: "bge-m3", size_gib: 1 },
                spare: { model: "fixture-spare", ...profile },
                ...options.profiles,
            },
        },
    };
}

function spareHarness(profile, rows, options = {}) {
    return harness({
        config: spareConfig(profile, options),
        loaded: rows,
        runners: options.runners ?? new Map([[SPARE, "mlx"]]),
        sizes: options.sizes,
    });
}

//  What a saved edit of the second profile hands the broker.
function reloadSpare(broker, profile) {
    const next = testConfig(spareConfig(profile));

    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);
}

function spareRow(gib, runner) {
    return { name: SPARE, bytes: gibToBytes(gib), partial: false, runner };
}

Deno.test("profile — its size_gib sizes its model on MLX", async () => {
    const { broker } = spareHarness({ size_gib: 2 }, [spareRow(1, "mlx")]);
    const { budget } = await broker.snapshot();

    //  Not "give it size_gib": the profile already has.
    assertEquals(budget.unknowns, []);
    assertEquals(budget.loaded, [{
        model: SPARE,
        runner: "mlx",
        bytes: gibToBytes(2),
        source: "size_gib",
    }]);
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 2));
});

Deno.test("profile — its size_gib floors any loaded model", async () => {
    const under = spareHarness({ size_gib: 2 }, [spareRow(1, "llamacpp")]);
    const over = spareHarness({ size_gib: 2 }, [spareRow(3, "llamacpp")]);

    //  Never less than the backend's number, which is all it was
    //  counted at before.
    assertEquals(
        (await under.broker.snapshot()).budget.loadedBytes,
        gibToBytes(2),
    );
    assertEquals(
        (await over.broker.snapshot()).budget.loadedBytes,
        gibToBytes(3),
    );
});

Deno.test("profile — with no size_gib an MLX model is unknown", async () => {
    const { broker } = spareHarness({}, [spareRow(1, "mlx")]);
    const { budget } = await broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], `'${SPARE}' is loaded on`);
});

Deno.test("profile — two profiles of one model keep the larger", async () => {
    for (const sizes of [[2, 5], [5, 2]]) {
        const { broker } = spareHarness(
            { size_gib: sizes[0] },
            [spareRow(1, "mlx")],
            {
                profiles: {
                    twin: { model: "fixture-spare", size_gib: sizes[1] },
                },
            },
        );

        const { budget } = await broker.snapshot();

        assertEquals(budget.loadedBytes, gibToBytes(5));
    }
});

Deno.test("profile — a model sized twice takes the larger", async () => {
    //  Nothing stops a profile from naming a catalog model, so both
    //  can give one model a size_gib. Each is a floor, and whichever
    //  of the two is larger must count, on any runner.
    for (const runner of ["mlx", "llamacpp"]) {
        for (const [catalogGib, profileGib] of [[30, 5], [5, 30]]) {
            const { broker } = spareHarness(
                { size_gib: profileGib },
                [spareRow(1, runner)],
                {
                    catalog: {
                        [SPARE]: { pinned: false, size_gib: catalogGib },
                    },
                },
            );

            const { budget } = await broker.snapshot();

            assertEquals(budget.unknowns, []);
            assertEquals(budget.loaded[0].source, "size_gib");
            assertEquals(budget.loadedBytes, gibToBytes(30));
        }
    }
});

Deno.test("profile — the catalog's size alone still floors", async () => {
    //  The profile names the model and gives no size: the catalog's
    //  floor stands, as it did before profiles were read at all.
    const { broker } = spareHarness({}, [spareRow(1, "mlx")], {
        catalog: { [SPARE]: { pinned: false, size_gib: 7 } },
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.unknowns, []);
    assertEquals(budget.loadedBytes, gibToBytes(7));
});

Deno.test("profile — a reload reads the profiles' sizes again", async () => {
    const { broker } = spareHarness({ size_gib: 2 }, [spareRow(1, "mlx")]);

    assertEquals((await broker.snapshot()).budget.loadedBytes, gibToBytes(2));

    //  A larger size_gib is the new floor at the next decision...
    reloadSpare(broker, { size_gib: 6 });

    assertEquals((await broker.snapshot()).budget.loadedBytes, gibToBytes(6));

    //  ...and one taken away leaves the MLX model with no size at all.
    reloadSpare(broker, {});

    const { budget } = await broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], `'${SPARE}' is loaded on`);
});

//  The rule stops at a loaded model. Before its model loads, a profile
//  that is not active sizes nothing: a load of it is judged by the
//  catalog alone, where an embedder has no entry. The two tests below
//  hold that line on the MLX runner, with a 1 GiB reading remembered
//  from it, so the load has a number that could be counted by mistake.

Deno.test("profile — its noted MLX load is still unknown", async () => {
    const { broker } = spareHarness({ size_gib: 2 }, [], {
        sizes: remembered(SPARE, 1),
    });

    track(broker, SPARE);

    const { budget, holds } = await broker.snapshot();

    //  The hold carries the remembered reading, and the decision does
    //  not count it: its profile's size_gib does not make the model
    //  sized before it loads.
    assertEquals(holds[0].bytes, gibToBytes(1));
    assertEquals(budget.reservedBytes, 0);
    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], `'${SPARE}' is loading on`);

    const got = await reserve(broker, 1, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
});

Deno.test("profile — its MLX model still waits at the gate", async () => {
    //  With a reading remembered from the MLX runner, and with none.
    for (const sizes of [remembered(SPARE, 1), undefined]) {
        const { broker, events } = spareHarness({ size_gib: 2 }, [], {
            sizes,
        });

        //  A job holds memory, and 86 GiB is free.
        assert((await reserve(broker, 1)).admitted);

        //  The 2 GiB its profile gives would fit many times over, and
        //  is not read: the load waits out the job like any model the
        //  catalog gives no size.
        const got = await gate(broker, SPARE);

        assertEquals(got.admitted, false);
        assertEquals(kinds(events), [
            "job:admit",
            "load:wait",
            "load:refuse",
        ]);
        assertEquals(events.at(-1).bytes, null);
        assertStringIncludes(got.reason, "waited 10 s");
    }
});

//  The reason for those waits has to be true too. The model has a
//  size_gib, on its profile, so "has no size_gib" is false and "give
//  it size_gib" names a fix already made. What is true is that the
//  size_gib does not count until the model is loaded.

const PROFILE_GAP = "the size_gib on its semantic profile counts only " +
    "once the model is loaded, because that profile is not the active one";

const NOT_SEEN = "it has not been seen loaded";

//  The runner the backend names for SPARE, and how a sentence about a
//  load of it starts: on the MLX runner, and on a backend that names
//  no runner.
const SPARE_RUNNERS = [
    [new Map([[SPARE, "mlx"]]), "on Ollama's MLX runner"],
    [new Map(), "with no known size"],
];

Deno.test("profile — a noted load says why its size is unknown", async () => {
    const reasons = [];

    for (const [runners] of SPARE_RUNNERS) {
        const { broker } = spareHarness({ size_gib: 2 }, [], { runners });

        track(broker, SPARE);

        const { budget } = await broker.snapshot();

        assertEquals(budget.freeBytes, null);
        assertEquals(budget.unknowns.length, 1);
        assert(!budget.unknowns[0].includes("has no size_gib"));
        assert(!budget.unknowns[0].includes("give it size_gib"));

        reasons.push(budget.unknowns[0]);
    }

    assertEquals(reasons, [
        `'${SPARE}' is loading on Ollama's MLX runner, where only a ` +
        `size_gib sizes a model, and ${PROFILE_GAP}`,
        `'${SPARE}' is loading with no known size: ${NOT_SEEN}, and ` +
        PROFILE_GAP,
    ]);
});

Deno.test("profile — a gated load says why its size is unknown", async () => {
    const reasons = [];

    for (const [runners] of SPARE_RUNNERS) {
        const { broker } = spareHarness({ size_gib: 2 }, [], { runners });

        assert((await reserve(broker, 1)).admitted);

        const got = await gate(broker, SPARE);

        assertEquals(got.admitted, false);

        reasons.push(got.reason);
    }

    assertEquals(reasons, [
        `waited 10 s; '${SPARE}' is on Ollama's MLX runner, where only ` +
        `a size_gib sizes a model, and ${PROFILE_GAP}`,
        `waited 10 s; '${SPARE}' has no known size: ${NOT_SEEN}, and ` +
        PROFILE_GAP,
    ]);
});

Deno.test("profile — with no size_gib the reason asks for one", async () => {
    for (const [runners, start] of SPARE_RUNNERS) {
        const { broker } = spareHarness({}, [], { runners });

        track(broker, SPARE);

        const { budget } = await broker.snapshot();

        assertStringIncludes(budget.unknowns[0], `'${SPARE}' is loading`);
        assertStringIncludes(budget.unknowns[0], start);
        assertStringIncludes(budget.unknowns[0], "has no size_gib");
        assert(!budget.unknowns[0].includes("semantic profile"));
    }
});

Deno.test("profile — once it is loaded no reason is given", async () => {
    //  The other state: listed by the backend, the model is sized by
    //  its profile, and a job beside it is judged on numbers.
    const { broker } = spareHarness({ size_gib: 2 }, [spareRow(1, "mlx")]);

    const got = await reserve(broker, 1);

    assert(got.admitted);
    assertEquals(got.budget.unknowns, []);
    assertEquals(got.budget.loadedBytes, gibToBytes(2));
});

Deno.test("profile — a catalog model it sizes is not listed", async () => {
    //  A catalog entry with no size_gib of its own, for a model a
    //  profile does size. Loaded, it is sized by the profile, so it
    //  refuses no job and needs nothing set.
    const catalog = { [SPARE]: { pinned: false } };
    const sized = { size_gib: 2 };

    const atRest = spareHarness(sized, [], { catalog });
    const held = spareHarness(sized, [spareRow(1, "mlx")], { catalog });

    assertEquals((await atRest.broker.snapshot()).unsized, []);

    const loaded = await held.broker.snapshot();

    assertEquals(loaded.unsized, []);
    assertEquals(loaded.budget.unknowns, []);
    assertEquals(loaded.budget.loadedBytes, gibToBytes(2));

    //  With no size_gib on the profile either, it is listed.
    const bare = spareHarness({}, [], { catalog });

    assertEquals((await bare.broker.snapshot()).unsized, [{
        model: SPARE,
        runner: "mlx",
        pinned: false,
        loaded: false,
    }]);

    //  Pinned, it is listed too: a pinned model reads its own entry's
    //  size_gib and no profile's, so it is refusing jobs now.
    const pinned = spareHarness(sized, [], {
        catalog: { [SPARE]: { pinned: true } },
    });

    const snapshot = await pinned.broker.snapshot();

    assertEquals(snapshot.budget.freeBytes, null);
    assertEquals(snapshot.unsized, [{
        model: SPARE,
        runner: "mlx",
        pinned: true,
        loaded: false,
    }]);
});

Deno.test("profile — a load not yet listed is not sized by it", async () => {
    let hold = null;

    const { broker, events } = spareHarness({ size_gib: 2 }, [], {
        runners: new Map(),
    });

    //  Before its model loads, a profile that is not active sizes
    //  nothing: the load is of unknown size, as it always was, and a
    //  job waits for it to finish.
    hold = track(broker, SPARE);

    const refused = await reserve(broker, 1, { timeoutMs: 0 });

    assertEquals(refused.admitted, false);
    assertStringIncludes(
        events.at(-1).reason,
        `'${SPARE}' is loading with no known size`,
    );

    hold.release();

    assert((await reserve(broker, 1)).admitted);
});

//  =====================================================================
//  A name in another case
//  =====================================================================
//  Ollama ignores case in a model's name and lists the model under
//  the spelling it was stored with, so a name the config spells one
//  way can come back from /api/ps spelled another. A size_gib then
//  still floors the model: a case difference can add a floor and can
//  never take one away.
//
//  It adds nothing else. The two spellings are not taken for one
//  model anywhere that would make the broker count less or know more,
//  so every test below that does not raise a count shows the count
//  the exact match gave before.
//
//  The config spells the model CASED; the backend lists it as LISTED.
//  Nothing pinned but the embedder, 1 GiB, unless a test says so.

const CASED = "fixture-case:7b";
const LISTED = "Fixture-Case:7B";
const SHOUTED = "FIXTURE-CASE:7B";

const CASE_HINT = `the config gives size_gib to '${CASED}', which ` +
    `differs only in case, so spell the two the same way`;

function caseHarness(entry, rows, options = {}) {
    return harness({
        config: {
            catalog: { [CASED]: { pinned: false, ...entry } },
            ...options.config,
        },
        loaded: rows,
        runners: options.runners,
        sizes: options.sizes,
    });
}

function listedRow(gib, runner) {
    return { name: LISTED, bytes: gibToBytes(gib), partial: false, runner };
}

Deno.test("case — a loaded model keeps its floor in another case", async () => {
    const { broker } = caseHarness({ size_gib: 44 }, [listedRow(17)]);
    const { budget } = await broker.snapshot();

    assertEquals(budget.loaded, [{
        model: LISTED,
        runner: null,
        bytes: gibToBytes(44),
        source: "size_gib",
    }]);
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 44));

    //  43 GiB free. At the reported 17 it read 70, and this got in.
    const got = await reserve(broker, 50, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "loaded 44.0 GiB");
});

Deno.test("case — a larger report still wins over the floor", async () => {
    const { broker } = caseHarness({ size_gib: 44 }, [listedRow(50)]);
    const { budget } = await broker.snapshot();

    assertEquals(budget.loaded[0].bytes, gibToBytes(50));
    assertEquals(budget.loaded[0].source, "loaded");
});

Deno.test("case — the largest floor of any spelling counts", async () => {
    //  Two entries Ollama reads as one model. Whichever spelling the
    //  backend lists, the row is never counted below the larger.
    //  In both orders the catalog can hold them, so neither the first
    //  entry read nor the last is what wins.
    const small = [CASED, { pinned: false, size_gib: 10 }];
    const large = [SHOUTED, { pinned: false, size_gib: 30 }];

    for (const entries of bothOrders(small, large)) {
        for (const name of [CASED, LISTED, SHOUTED]) {
            const { broker } = harness({
                config: { catalog: Object.fromEntries(entries) },
                loaded: [{ name, bytes: gibToBytes(5) }],
            });

            const { budget } = await broker.snapshot();

            assertEquals(budget.loadedBytes, gibToBytes(30));
        }
    }
});

Deno.test("case — a profile's size_gib floors in another case", async () => {
    //  The profile says "Fixture-Spare"; the backend lists SPARE.
    const { broker } = harness({
        config: {
            catalog: {},
            semantic: {
                active: "bge-m3",
                profiles: {
                    "bge-m3": { model: "bge-m3", size_gib: 1 },
                    spare: { model: "Fixture-Spare", size_gib: 2 },
                },
            },
        },
        loaded: [{ name: SPARE, bytes: gibToBytes(1) }],
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.loadedBytes, gibToBytes(2));
});

Deno.test("case — a pinned model's row is still its own row", async () => {
    //  The two spellings are not merged into one pinned model: that
    //  would count the pair once where it counted twice. The row
    //  gains the floor and nothing is taken off.
    const pinned = { pinned: true, size_gib: 30 };

    const under = caseHarness(pinned, [listedRow(17)]);
    const over = caseHarness(pinned, [listedRow(50)]);

    const low = (await under.broker.snapshot()).budget;
    const high = (await over.broker.snapshot()).budget;

    //  Pinned 30, and the row raised from 17 to the same 30.
    assertEquals(low.pinnedBytes, gibToBytes(30 + 1));
    assertEquals(low.loadedBytes, gibToBytes(30));

    //  Pinned 30, and the row at its own 50, as before.
    assertEquals(high.pinnedBytes, gibToBytes(30 + 1));
    assertEquals(high.loadedBytes, gibToBytes(50));
});

Deno.test("case — a pinned model takes any spelling's floor", async () => {
    const { broker } = harness({
        config: {
            catalog: {
                [CASED]: { pinned: true, size_gib: 10 },
                [SHOUTED]: { pinned: false, size_gib: 30 },
            },
        },
        loaded: [],
    });

    const { budget } = await broker.snapshot();
    const term = budget.pinned.find((pin) => pin.model === CASED);

    assertEquals(term.bytes, gibToBytes(30));
    assertEquals(term.source, "size_gib");
});

Deno.test("case — an MLX model is not sized by another spelling", async () => {
    //  With no size_gib under its own spelling it is unknown, as it
    //  was. Sized by the other spelling it would admit a job that was
    //  refused before. The reason says the size_gib exists.
    const { broker } = caseHarness({ size_gib: 44 }, [listedRow(17, "mlx")]);
    const { budget } = await broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.loaded, [{
        model: LISTED,
        runner: "mlx",
        bytes: null,
        source: "unknown",
        alias: CASED,
    }]);
    assertEquals(budget.unknowns, [
        `'${LISTED}' is loaded on Ollama's MLX runner and has no ` +
        `size_gib: ${UNSIZED_WHY}; ${UNSIZED_FIX}; ${CASE_HINT}`,
    ]);

    const got = await reserve(broker, 1, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, CASE_HINT);
});

Deno.test("case — a forwarded load keeps the floor too", async () => {
    //  Seen loaded at 17 GiB under the backend's spelling, which is
    //  the one this request asks for.
    const { broker } = caseHarness({ size_gib: 44 }, [], {
        sizes: remembered(LISTED, 17),
    });

    track(broker, LISTED);

    const { budget, holds } = await broker.snapshot();

    assertEquals(holds[0].bytes, gibToBytes(44));
    assertEquals(budget.reservedBytes, gibToBytes(44));
});

Deno.test("case — a gated load keeps the floor too", async () => {
    const { broker, events } = caseHarness({ size_gib: 44 }, [], {
        sizes: remembered(LISTED, 17),
    });

    await reserve(broker, 40);

    //  96 - 8 - 1 - 40 leaves 47: room for 44, and for no second one.
    const got = await gate(broker, LISTED);

    assert(got.admitted);
    assertEquals(events.at(-1).bytes, gibToBytes(44));
    assertStringIncludes(events.at(-1).reason, "needs 44.0 GiB");

    const snapshot = await broker.snapshot();

    assertEquals(snapshot.budget.reservedBytes, gibToBytes(40 + 44));
});

Deno.test("case — a load is not sized by another spelling", async () => {
    //  Never seen loaded under this spelling, so its size is unknown,
    //  as it was: the other spelling's 44 GiB would stand in for a
    //  size nothing measured.
    const noted = caseHarness({ size_gib: 44 }, []);

    track(noted.broker, LISTED);

    const { budget, holds } = await noted.broker.snapshot();

    assertEquals(holds[0].bytes, null);
    assertEquals(budget.freeBytes, null);
    assertEquals(budget.unknowns, [
        `'${LISTED}' is loading with no known size: it has not been ` +
        `seen loaded and has no size_gib; ${CASE_HINT}`,
    ]);

    const gated = caseHarness({ size_gib: 44 }, []);

    await reserve(gated.broker, 1);

    const got = await gate(gated.broker, LISTED);

    assertEquals(got.admitted, false);
    assertEquals(
        got.reason,
        `waited 10 s; '${LISTED}' has no known size: it has not been ` +
            `seen loaded and has no size_gib; ${CASE_HINT}`,
    );
});

Deno.test("case — a pinned name in another case is not pinned", async () => {
    //  CASED is pinned at 50 GiB, so a request for CASED passes the
    //  gate: its space is held. A request for LISTED is not that
    //  request. Taken for the pinned model it would pass with no
    //  check and no hold, where an exact match made it a load of its
    //  own. It is judged as one, with the pinned name's floor.
    const pinned = { pinned: true, size_gib: 50 };

    //  Seen loaded at 17 GiB under the spelling asked for.
    const seen = caseHarness(pinned, [], { sizes: remembered(LISTED, 17) });

    //  96 - 8 - 51 pinned - 1 reserved leaves 36: no room for 50.
    await reserve(seen.broker, 1);

    const sized = await gate(seen.broker, LISTED);

    assertEquals(sized.admitted, false);
    assertStringIncludes(sized.reason, `'${LISTED}' needs 50.0 GiB`);
    assert(!sized.reason.includes("is pinned"));

    //  Never seen under that spelling, its size is unknown.
    const unseen = caseHarness(pinned, []);

    await reserve(unseen.broker, 1);

    const unsized = await gate(unseen.broker, LISTED);

    assertEquals(unsized.admitted, false);
    assertStringIncludes(unsized.reason, `'${LISTED}' has no known size`);
    assertStringIncludes(unsized.reason, CASE_HINT);
    assertEquals((await unseen.broker.snapshot()).holds, []);

    //  The pinned spelling itself still passes.
    assert((await gate(unseen.broker, CASED)).admitted);
});

Deno.test("case — a hold still counts beside its other spelling", async () => {
    //  A load of CASED, 20 GiB by its size_gib, is noted while the
    //  backend lists LISTED at 17. A hold is dropped once the backend
    //  lists its model, since the row then counts in its place. A row
    //  in another case is not that: dropping the hold for it would
    //  read 20 GiB as free that an exact match kept reserved.
    const { broker } = caseHarness({ size_gib: 20 }, [listedRow(17)]);

    track(broker, CASED);

    const { budget } = await broker.snapshot();

    //  The hold, and the row raised to the same floor.
    assertEquals(budget.reservedBytes, gibToBytes(20));
    assertEquals(budget.loadedBytes, gibToBytes(20));
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 20 - 20));

    //  47 GiB free. With the hold dropped it would read 67.
    const got = await reserve(broker, 55, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "reserved 20.0 GiB");
});

Deno.test("case — a model loaded in another case is still gated", async () => {
    //  The backend would serve this from the model it holds. The gate
    //  does not take the two names for one model, so it asks for the
    //  44 GiB again, as it did before: more careful, never less.
    const { broker } = caseHarness({ size_gib: 44 }, [listedRow(44)]);

    await reserve(broker, 40);

    const got = await gate(broker, CASED);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, `'${CASED}' needs 44.0 GiB`);
});

Deno.test("case — a reload reads the floors again", async () => {
    const control = caseHarness({}, [listedRow(17)], {
        sizes: remembered(LISTED, 17),
    });

    const { broker } = control;

    assertEquals((await broker.snapshot()).budget.loadedBytes, gibToBytes(17));

    const next = testConfig({
        catalog: { [CASED]: { pinned: false, size_gib: 44 } },
    });

    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);

    //  The loaded row's floor...
    assertEquals((await broker.snapshot()).budget.loadedBytes, gibToBytes(44));

    //  ...and, once it has unloaded, the floor of a load noted by name.
    control.setLoaded([]);
    track(broker, LISTED);

    assertEquals((await broker.snapshot()).holds[0].bytes, gibToBytes(44));
});

Deno.test("case — the embedder's profile floors a load by name", async () => {
    //  The active embedder is pinned by its profile, 1 GiB, and is
    //  asked for here in another case, so it is a load like any
    //  other. Seen loaded at half a GiB under that spelling, it is
    //  held at the profile's 1.
    const SHOUTED_EMBEDDER = "BGE-M3:latest";

    const half = createSizeCache({
        rows: [{
            model: SHOUTED_EMBEDDER,
            bytes: gibToBytes(0.5),
            measuredAt: "2026-10-30T00:00:00.000Z",
        }],
    });

    const seen = harness({ loaded: [], sizes: half });

    track(seen.broker, SHOUTED_EMBEDDER);

    assertEquals(
        (await seen.broker.snapshot()).holds[0].bytes,
        gibToBytes(1),
    );

    //  Never seen, its size is unknown, and the reason names the
    //  spelling the profile uses.
    const unseen = harness({ loaded: [] });

    track(unseen.broker, SHOUTED_EMBEDDER);

    const { budget } = await unseen.broker.snapshot();

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(
        budget.unknowns[0],
        `the config gives size_gib to '${EMBEDDER}', which differs only`,
    );
});

Deno.test("case — a name is never its own other spelling", async () => {
    //  The embedder is pinned by its profile, which gives no size_gib,
    //  and a catalog entry of the very same name gives one. On the MLX
    //  runner the pinned model is unknown, and the catalog's entry is
    //  no other spelling of it: there is none to name.
    const { broker } = harness({
        config: {
            catalog: { [EMBEDDER]: { pinned: false, size_gib: 5 } },
            semantic: {
                active: "bge-m3",
                profiles: { "bge-m3": { model: "bge-m3" } },
            },
        },
        loaded: [],
        runners: new Map([[EMBEDDER, "mlx"]]),
    });

    const { budget } = await broker.snapshot();

    assertEquals(budget.pinned, [{
        model: EMBEDDER,
        runner: "mlx",
        bytes: null,
        source: "unknown",
    }]);
    assert(!budget.unknowns[0].includes("differs only in case"));
});

//  =====================================================================
//  One name listed twice
//  =====================================================================
//  A tag may hold a build per runner, and the backend lists each
//  loaded build as a row of its own, under the one name. Each row
//  holds its own memory, so each is counted from the row itself. A
//  lookup by name would count both at the last row's bytes and judge
//  both by the last row's runner. Nothing pinned here but the
//  embedder, 1 GiB, so free is 96 - 8 - 1 - loaded.

const TWIN = "fixture-twin:1b";

function twinRow(gib, runner) {
    const row = { name: TWIN, bytes: gibToBytes(gib), partial: false };

    if (runner !== undefined) {
        row.runner = runner;
    }

    return row;
}

//  The same two rows in both orders: the answer must not depend on
//  which one the backend lists last.
function bothOrders(first, second) {
    return [[first, second], [second, first]];
}

function twinHarness(rows, entry = {}, options = {}) {
    return harness({
        config: { catalog: { [TWIN]: { pinned: false, ...entry } } },
        loaded: rows,
        ...options,
    });
}

Deno.test("twin — two rows of one name are both counted", async () => {
    //  No runner named, as from a backend that names none.
    for (const rows of bothOrders(twinRow(40), twinRow(5))) {
        const { broker } = twinHarness(rows);
        const { budget } = await broker.snapshot();

        assertEquals(budget.loadedBytes, gibToBytes(45));
        assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 45));
        assertEquals(budget.unknowns, []);

        //  42 GiB free. Counted at the last row twice, it would read
        //  77 or 7.
        const got = await reserve(broker, 60, { timeoutMs: 0 });

        assertEquals(got.admitted, false);
        assertStringIncludes(got.reason, "loaded 45.0 GiB");
    }
});

Deno.test("twin — each row is floored on its own", async () => {
    for (const rows of bothOrders(twinRow(40), twinRow(5))) {
        const { broker } = twinHarness(rows, { size_gib: 10 });
        const { budget } = await broker.snapshot();

        //  40 stays 40; 5 is raised to the floor of 10.
        assertEquals(budget.loadedBytes, gibToBytes(50));
    }
});

Deno.test("twin — an MLX row is unknown whichever is last", async () => {
    const pairs = bothOrders(twinRow(40, "mlx"), twinRow(5, "llamacpp"));

    for (const rows of pairs) {
        const { broker } = twinHarness(rows);
        const { budget, unsized } = await broker.snapshot();

        assertEquals(budget.freeBytes, null);

        //  The llama.cpp row is still counted; the MLX one is not a size.
        assertEquals(budget.loadedBytes, gibToBytes(5));
        assertEquals(
            budget.loaded.map((term) => [term.runner, term.bytes]).sort(),
            [["llamacpp", gibToBytes(5)], ["mlx", null]],
        );
        assertEquals(budget.unknowns.length, 1);
        assertStringIncludes(
            budget.unknowns[0],
            `'${TWIN}' is loaded on Ollama's MLX runner and has no size_gib`,
        );

        //  The name as a whole is judged by its MLX row.
        assertEquals(unsized, [{
            model: TWIN,
            runner: "mlx",
            pinned: false,
            loaded: true,
        }]);

        const got = await reserve(broker, 1, { timeoutMs: 0 });

        assertEquals(got.admitted, false);
    }
});

Deno.test("twin — each row is judged by its own runner", async () => {
    const pairs = bothOrders(twinRow(40, "mlx"), twinRow(5, "llamacpp"));

    for (const rows of pairs) {
        const { broker } = twinHarness(rows, { size_gib: 10 });
        const { budget } = await broker.snapshot();

        assertEquals(budget.unknowns, []);
        assertEquals(budget.loadedBytes, gibToBytes(40 + 10));
    }
});

//  A pinned name listed twice. The pinned term is one model at full
//  size, so it is sized from the larger row, and the other row is
//  counted as loaded, the way the second row of any other name is.
//  Counted once, at the last row listed, the pair below read as 5 GiB
//  or as 40 by the order the backend gave them in.

function pinnedTwin(budget) {
    return budget.pinned.find((pin) => pin.model === TWIN);
}

Deno.test("twin — every row of a pinned name is counted", async () => {
    for (const rows of bothOrders(twinRow(40), twinRow(5))) {
        const { broker } = twinHarness(rows, { pinned: true });
        const { budget } = await broker.snapshot();

        assertEquals(pinnedTwin(budget), {
            model: TWIN,
            runner: null,
            bytes: gibToBytes(40),
            source: "loaded",
        });
        assertEquals(budget.loaded, [{
            model: TWIN,
            runner: null,
            bytes: gibToBytes(5),
            source: "loaded",
        }]);

        //  The embedder's 1 GiB is pinned too.
        assertEquals(budget.pinnedBytes, gibToBytes(40 + 1));
        assertEquals(budget.loadedBytes, gibToBytes(5));
        assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 45));
        assertEquals(budget.unknowns, []);

        //  42 GiB free. Counted at one row it read 82 or 47, and this
        //  job got in either way.
        const got = await reserve(broker, 45, { timeoutMs: 0 });

        assertEquals(got.admitted, false);
        assertStringIncludes(got.reason, "pinned 41.0 GiB - loaded 5.0 GiB");
    }
});

Deno.test("twin — a pinned name's rows are each floored", async () => {
    for (const rows of bothOrders(twinRow(40), twinRow(5))) {
        const { broker } = twinHarness(rows, { pinned: true, size_gib: 10 });
        const { budget } = await broker.snapshot();

        //  40 stays 40; 5 is raised to the floor of 10. The same 50
        //  the two rows count at when the name is not pinned.
        assertEquals(pinnedTwin(budget).bytes, gibToBytes(40));
        assertEquals(budget.loaded, [{
            model: TWIN,
            runner: null,
            bytes: gibToBytes(10),
            source: "size_gib",
        }]);
        assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 50));
    }
});

Deno.test("twin — a third row of a pinned name counts too", async () => {
    const rows = [twinRow(10), twinRow(30), twinRow(20)];
    const { broker } = twinHarness(rows, { pinned: true });
    const { budget } = await broker.snapshot();

    assertEquals(pinnedTwin(budget).bytes, gibToBytes(30));
    assertEquals(
        budget.loaded.map((term) => term.bytes),
        [gibToBytes(10), gibToBytes(20)],
    );
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 60));
});

Deno.test("twin — a pinned name's rows keep their own runners", async () => {
    const pairs = bothOrders(twinRow(40, "mlx"), twinRow(5, "llamacpp"));

    for (const rows of pairs) {
        const { broker } = twinHarness(rows, { pinned: true, size_gib: 10 });
        const { budget } = await broker.snapshot();

        //  With a size_gib the MLX row is sized like any other.
        assertEquals(budget.unknowns, []);
        assertEquals(pinnedTwin(budget), {
            model: TWIN,
            runner: "mlx",
            bytes: gibToBytes(40),
            source: "loaded",
        });
        assertEquals(budget.loaded, [{
            model: TWIN,
            runner: "llamacpp",
            bytes: gibToBytes(10),
            source: "size_gib",
        }]);
    }
});

Deno.test("twin — a pinned name's smaller MLX row is sized too", async () => {
    //  The other way round: the larger row is llama.cpp's and backs
    //  the pinned term, and the smaller, counted as loaded, is the
    //  MLX one. It has the name's size_gib, so it is sized by it.
    const pairs = bothOrders(twinRow(40, "llamacpp"), twinRow(5, "mlx"));

    for (const rows of pairs) {
        const { broker } = twinHarness(rows, { pinned: true, size_gib: 10 });
        const { budget } = await broker.snapshot();

        assertEquals(budget.unknowns, []);
        assertEquals(pinnedTwin(budget).bytes, gibToBytes(40));
        assertEquals(budget.loaded, [{
            model: TWIN,
            runner: "mlx",
            bytes: gibToBytes(10),
            source: "size_gib",
        }]);
    }
});

Deno.test("twin — a reload that pins the name splits its rows", async () => {
    const { broker } = twinHarness([twinRow(40), twinRow(5)]);

    assertEquals((await broker.snapshot()).budget.loadedBytes, gibToBytes(45));

    const next = testConfig({ catalog: { [TWIN]: { pinned: true } } });

    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);

    //  The same 45 GiB, now 40 pinned and 5 loaded, and no row twice.
    const { budget } = await broker.snapshot();

    assertEquals(pinnedTwin(budget).bytes, gibToBytes(40));
    assertEquals(budget.loaded.map((term) => term.bytes), [gibToBytes(5)]);
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 45));
});

Deno.test("twin — a pinned name loaded once still counts once", async () => {
    const { broker } = twinHarness([twinRow(40)], { pinned: true });
    const { budget } = await broker.snapshot();

    assertEquals(pinnedTwin(budget).bytes, gibToBytes(40));
    assertEquals(budget.loaded, []);
    assertEquals(budget.freeBytes, gibToBytes(96 - 8 - 1 - 40));
});

Deno.test("twin — a pinned name keeps MLX if its rows disagree", async () => {
    const pairs = bothOrders(twinRow(40, "mlx"), twinRow(5, "llamacpp"));

    for (const rows of pairs) {
        const { broker, sleeps } = twinHarness(rows, { pinned: true });
        const { budget } = await broker.snapshot();
        const term = budget.pinned.find((pin) => pin.model === TWIN);

        assertEquals(term, {
            model: TWIN,
            runner: "mlx",
            bytes: null,
            source: "unknown",
        });

        //  The smaller row is counted as loaded, by its own runner,
        //  and free stays unknown whichever row that is.
        assertEquals(budget.loaded.length, 1);
        assertEquals(budget.loaded[0].model, TWIN);
        assertEquals(budget.freeBytes, null);

        const got = await reserve(broker, 1);

        assertEquals(got.admitted, false);
        assertEquals(sleeps.length, 0);
        assertStringIncludes(got.reason, `pinned model '${TWIN}' is on Ollama`);
    }
});

//  =====================================================================
//  Reads overtaken by a hold's release
//  =====================================================================
//  A hold ends at the first byte, when the backend has the model. An
//  answer that was on its way when the hold ended may be from before
//  the model was listed, so the model would count nowhere. The broker
//  notes the ledger's release count before a read and reads again
//  when it moved (issue #40, path 2).

//  The issue's reproduction: job J holds 10 GiB and a 40 GiB load is
//  held, with nothing pinned and nothing loaded (88 GiB of room). The
//  load's hold ends while the backend is being read for a 50 GiB job,
//  and the answer in hand is from before the model was listed. With
//  one read the job is admitted: 100 GiB against 88.
Deno.test("settle — a hold released mid-read is read again", async () => {
    const BIG = { name: "big:40b", bytes: gibToBytes(40) };

    let hold = null;

    const control = harness({
        config: {
            catalog: { "big:40b": { pinned: false, size_gib: 40 } },
            semantic: undefined,
        },
        loaded: [],
        onResidency: (_count, control) => {
            if (!hold) {
                return;
            }

            hold.release();
            hold = null;
            control.setLoaded([BIG]);
        },
    });

    await reserve(control.broker, 10);

    hold = (await gate(control.broker, "big:40b")).hold;

    const readsBefore = control.residencyReads();
    const got = await reserve(control.broker, 50, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "38.0 GiB free");
    assertEquals(control.residencyReads(), readsBefore + 2);
});

Deno.test("settle — the gate reads again too", async () => {
    let hold = null;

    const control = harness({
        onResidency: (_count, control) => {
            if (!hold) {
                return;
            }

            hold.release();
            hold = null;
            control.setLoaded([QWEN, VOXTRAL]);
        },
    });

    //  32 free - 20 reserved = 12; voxtral takes 10 of it.
    await reserve(control.broker, 20);

    hold = (await gate(control.broker, "voxtral:32k")).hold;

    //  other:7b is 5 GiB. With voxtral's hold gone and its load not yet
    //  listed, 12 GiB would read as free; read again, 2 GiB does.
    const got = await gate(control.broker, "other:7b");

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "'other:7b' needs 5.0 GiB");
});

Deno.test("settle — a read overtaken every time is unknown", async () => {
    const control = harness({
        onResidency: (_count, control) => {
            track(control.broker, "other:7b").release();
        },
    });

    const got = await reserve(control.broker, 1, { timeoutMs: 0 });

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertStringIncludes(got.reason, "reads in a row");
    assertEquals(control.residencyReads(), 3);
});

//  =====================================================================
//  Reloading the config
//  =====================================================================

Deno.test("reconfigure — a new pin shrinks the budget", async () => {
    const { broker } = harness();
    const first = await reserve(broker, 10);

    assert(first.admitted);

    //  voxtral:32k is 10 GiB in the catalog and not loaded.
    const next = testConfig();

    next.catalog["voxtral:32k"] = { pinned: true, size_gib: 10 };
    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);

    const { budget, jobs } = await broker.snapshot();

    //  32 free - 10 reserved - 10 newly pinned.
    assertEquals(budget.freeBytes, gibToBytes(12));
    assertEquals(jobs.length, 1);
    assertEquals(jobs[0].id, first.reservation.id);
});

Deno.test("reconfigure — a load is sized from the new catalog", async () => {
    const { broker } = harness();

    await reserve(broker, 1);

    const before = await broker.gateLoad("new:9b", { requestId: "req_1" });

    assertEquals(before.admitted, false);

    const next = testConfig();

    next.catalog["new:9b"] = { pinned: false, size_gib: 9 };
    next.upstream_url = "http://ollama.test";

    broker.reconfigure(next);

    const after = await broker.gateLoad("new:9b", { requestId: "req_2" });

    assert(after.admitted);
});

Deno.test("reconfigure — the new backend address is used", async () => {
    const asked = [];
    const askedRunners = [];

    const broker = createBroker({
        config: testConfig(),
        probe: null,
        backend: {
            canonicalName,
            fetchResidency: (url) => {
                asked.push(url);

                return Promise.resolve([]);
            },
            fetchRunners: (url) => {
                askedRunners.push(url);

                return Promise.resolve(new Map());
            },
        },
        upstreamUrl: "http://old.test",
        isAlive: () => Promise.resolve(true),
        sizes: createSizeCache({}),
    });

    await broker.snapshot();

    broker.reconfigure({ ...testConfig(), upstream_url: "http://new.test" });

    await broker.snapshot();

    assertEquals(asked, ["http://old.test", "http://new.test"]);

    //  The runners in hand came from the old address, so they are
    //  asked for again at once, not after the reuse window.
    assertEquals(askedRunners, ["http://old.test", "http://new.test"]);
});
