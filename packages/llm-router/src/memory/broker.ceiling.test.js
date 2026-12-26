import { assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes, NvidiaMemoryProbe, WIRED_LIMIT_KEY } from "@saxby/core";
import { createBroker } from "./broker.js";
import { createSizeCache } from "./sizes.js";

//  =====================================================================
//  Harness
//  =====================================================================
//  The broker with a made-up probe, to see what ceiling a job is
//  judged by. A small machine: nothing pinned, nothing loaded, and a
//  margin of 0.5 GiB, so the ceiling is the only term that moves.
//  ceiling.test.js has the rule itself; these show it reaches a
//  decision. Nothing here reads a machine or starts a program.

const WRAPPER = 4242;

//  A 4 GiB NVIDIA card, the size of a Quadro T2000.
const CARD = {
    ceilingBytes: gibToBytes(4),
    ceilingSource: "nvidia-smi memory.total",
    usedBytes: gibToBytes(0.3),
    usedSource: "nvidia-smi memory.used",
};

//  A Mac with the wired limit set.
const MAC = {
    ceilingBytes: gibToBytes(96),
    ceilingSource: WIRED_LIMIT_KEY,
    usedBytes: gibToBytes(24),
    usedSource: "vm_stat wired",
};

//  The broker uses one reading for a second. A test that needs a
//  fresh one moves the clock on by more than that.
const PAST_REUSE_MS = 2000;

/**
 * A broker over one reading, or over `readings`, one per look, the
 * last repeated. `lowers` is what a Linux GPU probe says of itself:
 * memory.ceiling_gib may lower its ceiling. `probe` replaces all of
 * that with a probe of the test's own.
 */
function harness(options) {
    const { reading, readings, probe, memory = {}, lowers = false } = options;

    let ms = 0;
    let looks = 0;

    const sleeps = [];
    const sequence = readings ?? [reading];

    const fixtureProbe = {
        read: () => {
            const next = sequence[Math.min(looks, sequence.length - 1)];

            looks += 1;

            return Promise.resolve(next);
        },
    };

    if (lowers) {
        fixtureProbe.configLowersCeiling = true;
    }

    const broker = createBroker({
        config: {
            catalog: options.catalog ?? {},
            memory: {
                margin_gib: 0.5,
                wait_timeout_s: 10,
                heartbeat_interval_s: 10,
                ...memory,
            },
        },
        probe: probe ?? fixtureProbe,
        //  A backend with nothing loaded unless the test says so,
        //  which names no runner.
        backend: {
            canonicalName: (name) => name,
            fetchResidency: () => Promise.resolve(options.loaded ?? []),
        },
        upstreamUrl: "http://ollama.test",
        isAlive: () => Promise.resolve(true),
        sizes: createSizeCache({ now: () => ms }),
        now: () => ms,
        sleep: (wait) => {
            ms += wait;
            sleeps.push(wait);

            return Promise.resolve();
        },
    });

    return {
        broker,
        sleeps,
        //  Moves the clock past the broker's reuse of a reading, so
        //  the next decision looks again.
        later: () => {
            ms += PAST_REUSE_MS;
        },
    };
}

function reserve(broker, gib) {
    return broker.reserve({
        bytes: gibToBytes(gib),
        pid: WRAPPER,
        label: "job",
    });
}

//  =====================================================================
//  The smaller of the config and the measurement
//  =====================================================================

Deno.test("broker — with no config, the card's total counts", async () => {
    const { broker } = harness({ reading: CARD, lowers: true });

    //  4 less the margin leaves 3.5.
    const got = await reserve(broker, 3);

    assertEquals(got.admitted, true);
    assertEquals(got.budget.ceilingBytes, gibToBytes(4));
    assertEquals(got.budget.ceilingSource, "nvidia-smi memory.total");
});

Deno.test("broker — a lower ceiling_gib admits less", async () => {
    const { broker } = harness({
        reading: CARD,
        memory: { ceiling_gib: 3 },
        lowers: true,
    });

    //  3 less the margin leaves 2.5: the same job no longer fits.
    const got = await reserve(broker, 3);

    assertEquals(got.admitted, false);
    assertEquals(got.budget.ceilingBytes, gibToBytes(3));
    assertStringIncludes(got.reason, "can never fit");
    assertStringIncludes(got.reason, "leaves 2.5 GiB");
    assertEquals(
        got.budget.ceilingSource,
        "memory.ceiling_gib at 3.0 GiB, below the 4.0 GiB from " +
            "nvidia-smi memory.total",
    );
});

Deno.test("broker — a higher ceiling_gib admits nothing more", async () => {
    const { broker } = harness({
        reading: CARD,
        memory: { ceiling_gib: 24 },
        lowers: true,
    });

    //  Under 24 this would fit. Under the card's 4 it never can.
    const got = await reserve(broker, 8);

    assertEquals(got.admitted, false);
    assertEquals(got.budget.ceilingBytes, gibToBytes(4));
    assertStringIncludes(got.reason, "can never fit");
    assertStringIncludes(got.budget.ceilingSource, "24.0 GiB");
    assertStringIncludes(got.budget.ceilingSource, "can only lower");
});

Deno.test("broker — the report names both numbers", async () => {
    const { broker } = harness({
        reading: CARD,
        memory: { ceiling_gib: 24 },
        lowers: true,
    });

    //  What the boot line and GET /saxby/v1/reservations are given.
    const { budget } = await broker.snapshot();

    assertEquals(budget.ceilingBytes, gibToBytes(4));
    assertEquals(
        budget.ceilingSource,
        "nvidia-smi memory.total; memory.ceiling_gib is 24.0 GiB, and " +
            "the config can only lower a measured ceiling",
    );
});

//  =====================================================================
//  macOS: the measurement wins, as before
//  =====================================================================

Deno.test("broker — a probe that does not say so is not lowered", async () => {
    const { broker } = harness({
        reading: MAC,
        memory: { margin_gib: 8, ceiling_gib: 64 },
    });

    //  88 GiB of room under the measured 96; under 64 it would be 56.
    const got = await reserve(broker, 60);

    assertEquals(got.admitted, true);

    //  The reserve reply carries these two, and PyTorch's cap is set
    //  only when the source is the sysctl key, as a ratio of this
    //  number.
    assertEquals(got.budget.ceilingBytes, gibToBytes(96));
    assertEquals(got.budget.ceilingSource, WIRED_LIMIT_KEY);
});

//  =====================================================================
//  A reading that failed, and a margin with no room under it
//  =====================================================================

const SMI_FAILED = "/usr/bin/nvidia-smi gave no answer in 5 s, tried twice";

//  What the NVIDIA probe reports when both of its tries failed.
const FAILED_READING = {
    ceilingBytes: null,
    ceilingSource: SMI_FAILED,
    usedBytes: null,
    usedSource: SMI_FAILED,
    ceilingTransient: true,
};

const NOBODY_SET = {
    ceilingBytes: null,
    ceilingSource: "no NVIDIA driver and no AMD device was found",
    usedBytes: null,
    usedSource: "/proc/meminfo could not be read",
};

Deno.test("broker — a failed reading is refused with 'try again'", async () => {
    const { broker, sleeps } = harness({
        reading: FAILED_READING,
        lowers: true,
    });

    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertStringIncludes(
        got.reason,
        "try again; if it keeps failing, set memory.ceiling_gib",
    );
    assertStringIncludes(got.reason, SMI_FAILED);

    //  At once: the probe has tried twice, so nothing is waited on.
    assertEquals(sleeps, []);
});

Deno.test("broker — an unset ceiling is not told to try again", async () => {
    const { broker } = harness({ reading: NOBODY_SET, lowers: true });
    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "the memory ceiling is unknown");
    assertEquals(got.reason.includes("try again"), false);
});

Deno.test("broker — ceiling_gib fills in for a failed reading", async () => {
    const { broker } = harness({
        reading: FAILED_READING,
        memory: { ceiling_gib: 3 },
        lowers: true,
    });

    //  The operator's number stands in, and the source says why.
    const got = await reserve(broker, 2);

    assertEquals(got.admitted, true);
    assertEquals(got.budget.ceilingBytes, gibToBytes(3));
    assertEquals(
        got.budget.ceilingSource,
        `memory.ceiling_gib, because ${SMI_FAILED}`,
    );
});

Deno.test("broker — the default margin on a 4 GiB card is named", async () => {
    const { broker, sleeps } = harness({
        reading: CARD,
        memory: { margin_gib: 8 },
        lowers: true,
    });

    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "1.0 GiB can never fit");
    assertStringIncludes(got.reason, "memory.margin_gib (8.0 GiB)");
    assertStringIncludes(got.reason, "set memory.margin_gib");
    assertEquals(sleeps, []);
});

//  =====================================================================
//  What the config stands in for when a reading gives no ceiling
//  =====================================================================
//  A 4 GiB card with 24 typed in the config. While readings work the
//  card's 4 counts. These are the states where one does not.

const TOO_HIGH = { ceiling_gib: 24 };

Deno.test("broker — a failed reading is held to the last total", async () => {
    const { broker, later } = harness({
        readings: [CARD, FAILED_READING],
        memory: TOO_HIGH,
        lowers: true,
    });

    //  The first look works, as at boot.
    assertEquals((await broker.snapshot()).budget.ceilingBytes, gibToBytes(4));

    later();

    //  The next fails. The config's 24 does not count in full.
    const got = await reserve(broker, 8);

    assertEquals(got.admitted, false);
    assertEquals(got.budget.ceilingBytes, gibToBytes(4));
    assertStringIncludes(got.reason, "can never fit");
    assertEquals(
        got.budget.ceilingSource,
        `nvidia-smi memory.total as last read, 4.0 GiB, because ${SMI_FAILED}` +
            "; memory.ceiling_gib is 24.0 GiB, and the config can only " +
            "lower a measured ceiling",
    );

    //  A job the card can hold is still let in: held down, not shut.
    assertEquals((await reserve(broker, 3)).admitted, true);
});

Deno.test("broker — never measured, the config stands in as set", async () => {
    //  The part that is as it was before any total was kept: a card
    //  Saxby has never read has only the config to go by, and a
    //  config that is too high counts in full. The boot line names
    //  the reason, and the first reading that works ends it.
    const { broker } = harness({
        reading: FAILED_READING,
        memory: TOO_HIGH,
        lowers: true,
    });

    const got = await reserve(broker, 8);

    assertEquals(got.admitted, true);
    assertEquals(got.budget.ceilingBytes, gibToBytes(24));
});

Deno.test("broker — with no config, a kept total admits nothing", async () => {
    const { broker, later } = harness({
        readings: [CARD, FAILED_READING],
        lowers: true,
    });

    await broker.snapshot();
    later();

    //  The card read 4 GiB a moment ago, and that is not taken for
    //  its size now: an unknown is never free memory.
    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertEquals(got.budget.ceilingBytes, null);
});

//  ---------------------------------------------------------------------
//  A stuck nvidia-smi: the case a review found
//  ---------------------------------------------------------------------
//  The real NVIDIA probe, handed what its runner gives back while a
//  program is stuck past SIGKILL (nvidia.test.js pins those results
//  against the runner). Before the one-at-a-time rule a fresh
//  nvidia-smi was started at every reading, and here it would have
//  answered "4096, 312". So counting the config's 24 while not
//  looking admitted an 8 GiB job the old code refused.

function runResult(fields) {
    return {
        code: -1,
        stdout: "",
        stderr: "",
        problem: null,
        transient: false,
        stuck: false,
        ...fields,
    };
}

const ANSWERED = runResult({ code: 0, stdout: "4096, 312\n" });

const GOT_STUCK = runResult({
    problem: "gave no answer in 5 s and is still running after SIGKILL",
    transient: true,
    stuck: true,
});

const NOT_STARTED = runResult({
    problem: "was not started: the one before it gave no answer and is " +
        "still running after SIGKILL",
    transient: true,
    stuck: true,
});

//  The NVIDIA probe over a runner that gives `results`, one per run,
//  the last repeated.
function nvidiaProbe(results, runs = []) {
    const run = () => {
        const next = results[Math.min(runs.length, results.length - 1)];

        runs.push(next);

        return Promise.resolve(next);
    };

    return {
        configLowersCeiling: NvidiaMemoryProbe.configLowersCeiling,
        read: () => NvidiaMemoryProbe.read(run),
    };
}

Deno.test("broker — a stuck nvidia-smi keeps the config out", async () => {
    //  The reviewer's case: the very first nvidia-smi sticks, so
    //  nothing was ever measured.
    const runs = [];

    const { broker, later, sleeps } = harness({
        probe: nvidiaProbe([GOT_STUCK, NOT_STARTED], runs),
        memory: TOO_HIGH,
    });

    for (const round of [1, 2, 3]) {
        const got = await reserve(broker, 8);

        assertEquals(got.admitted, false, `round ${round}`);
        assertEquals(got.budget.ceilingBytes, null, `round ${round}`);
        assertStringIncludes(
            got.reason,
            "cannot be read until a stuck program is gone or saxbyd restarts",
        );
        assertStringIncludes(
            got.reason,
            "memory.ceiling_gib does not stand in for a reading that " +
                "could not be made",
        );
        assertEquals(got.reason.includes("try again"), false);

        later();
    }

    //  Nothing at all is admitted against a card nobody looked at.
    assertEquals((await reserve(broker, 1)).admitted, false);

    //  Refused at once each time, and one run per reading: nothing is
    //  started beside the stuck one, and nothing is "tried twice".
    assertEquals(sleeps, []);
    assertEquals(runs.length, 4);
});

Deno.test("broker — stuck after a good reading, nothing gets in", async () => {
    const { broker, later } = harness({
        probe: nvidiaProbe([ANSWERED, GOT_STUCK, NOT_STARTED]),
        memory: TOO_HIGH,
    });

    //  The boot's reading works: 4 GiB, with the config's 24 named.
    const boot = await broker.snapshot();

    assertEquals(boot.budget.ceilingBytes, gibToBytes(4));

    for (const round of [1, 2]) {
        later();

        //  Not the config's 24, and not the 4 read a moment ago: the
        //  card was not looked at, so nothing says what is there now.
        const big = await reserve(broker, 8);
        const small = await reserve(broker, 3);

        assertEquals(big.admitted, false, `round ${round}`);
        assertEquals(big.budget.ceilingBytes, null, `round ${round}`);
        assertEquals(small.admitted, false, `round ${round}`);
        assertStringIncludes(
            small.reason,
            "cannot be read until a stuck program is gone or saxbyd restarts",
        );
    }
});

Deno.test("broker — a card swapped under a stuck nvidia-smi", async () => {
    //  The second review's case. A 24 GiB card is read, and 24 is what
    //  the config says, rightly. The card is swapped for a 4 GiB one,
    //  and an nvidia-smi hangs across the swap and outlives SIGKILL. A
    //  fresh nvidia-smi would answer "4096, 10", and before the
    //  one-at-a-time rule one was started at every reading. So the
    //  total in hand is the old card's, and counting it, or the
    //  config, admits jobs the old code measured and refused.
    const BIG_CARD = runResult({ code: 0, stdout: "24576, 10\n" });
    const SMALL_CARD = runResult({ code: 0, stdout: "4096, 10\n" });
    const runs = [];

    const { broker, later } = harness({
        probe: nvidiaProbe(
            [BIG_CARD, GOT_STUCK, NOT_STARTED, NOT_STARTED, SMALL_CARD],
            runs,
        ),
        memory: { ceiling_gib: 24 },
    });

    //  1. The 24 GiB card, read at boot.
    const boot = await broker.snapshot();

    assertEquals(boot.budget.ceilingBytes, gibToBytes(24));

    //  2 to 4. The swap, with the stuck program in the way. Nothing is
    //  looked at, so nothing is admitted: not 20 GiB, not 8.
    for (const gib of [20, 20, 8]) {
        later();

        const got = await reserve(broker, gib);

        assertEquals(got.admitted, false, `${gib} GiB while blocked`);
        assertEquals(got.budget.ceilingBytes, null, `${gib} GiB`);
        assertStringIncludes(
            got.reason,
            "cannot be read until a stuck program is gone or saxbyd restarts",
        );
    }

    //  5. The stuck one exits, and the card that is there is read.
    later();

    const after = await reserve(broker, 8);

    assertEquals(after.admitted, false);
    assertEquals(after.budget.ceilingBytes, gibToBytes(4));
    assertStringIncludes(after.reason, "can never fit");
    assertEquals((await reserve(broker, 3)).admitted, true);

    //  One program per reading: none was started beside the stuck one.
    assertEquals(runs.length, 5);
});

Deno.test("broker — stuck with no config, nothing is admitted", async () => {
    const { broker, later } = harness({
        probe: nvidiaProbe([ANSWERED, GOT_STUCK, NOT_STARTED]),
    });

    assertEquals((await reserve(broker, 3)).admitted, true);

    later();

    //  The safe way round: the old code would have looked again and
    //  admitted against a real 4 GiB.
    const got = await reserve(broker, 1);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "cannot be read until a stuck program");
});

//  ---------------------------------------------------------------------
//  A chat request, while nvidia-smi is stuck
//  ---------------------------------------------------------------------
//  The cost of never filling a blocked reading is not the jobs' alone.
//  docs/memory-broker.md says what a request meets.

const CHAT = "fixture-chat:1b";

const CHAT_CATALOG = { [CHAT]: { size_gib: 1 } };

function loadChat(broker) {
    return broker.gateLoad(CHAT, { requestId: "req_chat" });
}

Deno.test("broker — stuck beside a job, a chat load is refused", async () => {
    //  A 1 GiB job is let in while the card answers. Then nvidia-smi
    //  sticks. The config is right for the card, and does not help.
    const { broker, later, sleeps } = harness({
        catalog: CHAT_CATALOG,
        probe: nvidiaProbe([ANSWERED, GOT_STUCK, NOT_STARTED]),
        memory: { ceiling_gib: 4 },
    });

    assertEquals((await reserve(broker, 1)).admitted, true);

    later();

    const got = await loadChat(broker);

    assertEquals(got.admitted, false);
    assertEquals(got.code, "memory_unavailable");
    assertStringIncludes(got.reason, `loading '${CHAT}' needs a budget`);
    assertStringIncludes(got.reason, "cannot be read until a stuck program");

    //  At once, not after the wait.
    assertEquals(sleeps, []);
});

Deno.test("broker — stuck, a loaded model and an idle box pass", async () => {
    const stuck = () => nvidiaProbe([ANSWERED, GOT_STUCK, NOT_STARTED]);

    //  Loaded already: nothing to judge.
    const busy = harness({
        catalog: CHAT_CATALOG,
        loaded: [{ name: CHAT, bytes: gibToBytes(1) }],
        probe: stuck(),
    });

    assertEquals((await reserve(busy.broker, 1)).admitted, true);
    busy.later();
    assertEquals((await loadChat(busy.broker)).admitted, true);

    //  No job holds memory: nothing is checked.
    const idle = harness({ catalog: CHAT_CATALOG, probe: stuck() });

    await idle.broker.snapshot();
    idle.later();
    assertEquals((await loadChat(idle.broker)).admitted, true);
});

//  ---------------------------------------------------------------------
//  A pinned model's load, while the card cannot be read
//  ---------------------------------------------------------------------
//  A job can hold more than the budget has: one that registers again
//  after saxbyd restarts is counted with no check. A request for a
//  pinned model then waits, since its space is in use. On a 4 GiB card
//  with a 1 GiB model pinned, a 3 GiB job is 0.5 GiB too many.

const PINNED = "fixture-pinned:1b";

const PINNED_CATALOG = { [PINNED]: { pinned: true, size_gib: 1 } };

async function overBudget(options) {
    const control = harness({ catalog: PINNED_CATALOG, ...options });

    //  The boot's reading.
    await control.broker.snapshot();

    await control.broker.reregister({
        id: "running",
        bytes: gibToBytes(3),
        pid: WRAPPER,
        childPid: null,
        label: "job",
    });

    control.later();

    return control;
}

function loadPinned(broker) {
    return broker.gateLoad(PINNED, { requestId: "req_fixture" });
}

Deno.test("broker — a pinned load waits on, nvidia-smi stuck", async () => {
    //  With the config set and without: the last total read holds it.
    for (const memory of [{}, TOO_HIGH, { ceiling_gib: 3 }]) {
        const { broker } = await overBudget({
            probe: nvidiaProbe([ANSWERED, GOT_STUCK, NOT_STARTED]),
            memory,
        });

        const got = await loadPinned(broker);

        assertEquals(got.admitted, false, JSON.stringify(memory));
        assertStringIncludes(got.reason, "waited 10 s");
        assertStringIncludes(got.reason, "is pinned, but the budget is over");
        assertStringIncludes(got.reason, "last known ceiling");
    }
});

Deno.test("broker — stuck from the start, the config holds it", async () => {
    //  Nothing was ever measured. memory.ceiling_gib does not stand in
    //  as a ceiling, and the load is still not let go past it.
    const { broker } = await overBudget({
        probe: nvidiaProbe([GOT_STUCK, NOT_STARTED]),
        memory: { ceiling_gib: 4 },
    });

    const got = await loadPinned(broker);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "last known ceiling 4.0 GiB");
    assertEquals((await broker.snapshot()).budget.ceilingBytes, null);
});

Deno.test("broker — a config of 0 bytes does not let a load go", async () => {
    //  A review's case. nvidia-smi is stuck at boot, and the card is
    //  read for the first time by the load itself. The config rounds
    //  to 0 bytes, so no ceiling counts, though the card was just
    //  read. The first look has to hold the load: by the second the
    //  total has been kept, and the load would be gone.
    const { broker } = await overBudget({
        probe: nvidiaProbe([GOT_STUCK, ANSWERED]),
        memory: { ceiling_gib: 1e-12 },
    });

    const got = await loadPinned(broker);

    assertEquals(got.admitted, false);
    assertStringIncludes(got.reason, "last known ceiling 4.0 GiB");

    //  And no job is let in against such a config: it is unknown.
    const job = await reserve(broker, 0.1);

    assertEquals(job.admitted, false);
    assertStringIncludes(job.reason, "a ceiling of 0 bytes is not above 0");
});

Deno.test("broker — a failed reading does not let a load go", async () => {
    const { broker } = await overBudget({
        readings: [CARD, FAILED_READING],
        lowers: true,
    });

    assertEquals((await loadPinned(broker)).admitted, false);
});

Deno.test("broker — a pinned load goes when the last total fits", async () => {
    //  The same stuck program, with room: 4 - 0.5 - 1 leaves 2.5.
    const { broker, later } = harness({
        catalog: PINNED_CATALOG,
        probe: nvidiaProbe([ANSWERED, GOT_STUCK, NOT_STARTED]),
    });

    assertEquals((await reserve(broker, 2)).admitted, true);

    later();

    assertEquals((await loadPinned(broker)).admitted, true);
});

Deno.test("broker — on macOS an unread ceiling holds no load", async () => {
    //  As before the Linux rules: with no ceiling, nothing is over.
    const { broker } = await overBudget({
        readings: [CARD, NOBODY_SET],
        memory: {},
    });

    assertEquals((await loadPinned(broker)).admitted, true);
});
