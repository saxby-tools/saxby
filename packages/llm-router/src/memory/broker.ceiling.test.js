import { assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes, WIRED_LIMIT_KEY } from "@saxby/core";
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

/**
 * A broker over one reading. `lowers` is what a Linux GPU probe says
 * of itself: memory.ceiling_gib may lower its ceiling.
 */
function harness({ reading, memory = {}, lowers = false }) {
    let ms = 0;

    const sleeps = [];
    const probe = { read: () => Promise.resolve(reading) };

    if (lowers) {
        probe.configLowersCeiling = true;
    }

    const broker = createBroker({
        config: {
            catalog: {},
            memory: {
                margin_gib: 0.5,
                wait_timeout_s: 10,
                heartbeat_interval_s: 10,
                ...memory,
            },
        },
        probe,
        //  A backend with nothing loaded, which names no runner.
        backend: {
            canonicalName: (name) => name,
            fetchResidency: () => Promise.resolve([]),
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

    return { broker, sleeps };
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
