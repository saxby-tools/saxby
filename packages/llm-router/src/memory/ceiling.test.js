import { assertEquals, assertStringIncludes } from "@std/assert";
import {
    gibToBytes,
    isSharedMemoryCeiling,
    WIRED_LIMIT_KEY,
} from "@saxby/core";
import {
    describeBootCeiling,
    describeCeilingGap,
    describeMarginGap,
    resolveCeiling,
} from "./ceiling.js";

//  =====================================================================
//  Fixtures
//  =====================================================================
//  Readings as the probes write them. None was read from a machine.

const MIB = 2 ** 20;

//  Whether the probe lets memory.ceiling_gib lower its ceiling.
const LOWERS = true;
const MEASURED_WINS = false;

function reading(ceilingBytes, ceilingSource, extra = {}) {
    return {
        ceilingBytes,
        ceilingSource,
        usedBytes: null,
        usedSource: "fixture",
        ...extra,
    };
}

//  A 4 GiB NVIDIA card, the size of a Quadro T2000.
const CARD = reading(gibToBytes(4), "nvidia-smi memory.total");

const CHIP_SOURCE = "amdgpu card0 mem_info_gtt_total (shared memory)";
const CHIP = reading(gibToBytes(120), CHIP_SOURCE);

//  A Mac with the wired limit set.
const MAC = reading(gibToBytes(96), WIRED_LIMIT_KEY);

//  A ceiling nobody set: nothing on the machine says what it is.
const NO_GPU = reading(null, "no NVIDIA driver and no AMD device was found");

//  A reading that looked and failed: slow twice.
const FAILED = reading(
    null,
    "/usr/bin/nvidia-smi gave no answer in 5 s, tried twice",
    { ceilingTransient: true },
);

//  One that looked and failed in a way that will not pass by itself:
//  a driver updated with no reboot since.
const MISMATCH = reading(
    null,
    '/usr/bin/nvidia-smi exited 255: "Failed to initialize NVML: ' +
        'Driver/library version mismatch", tried twice',
    { ceilingTransient: true },
);

//  One that could not look: a stuck nvidia-smi is in the way.
const BLOCKED = reading(
    null,
    "/usr/bin/nvidia-smi was not started: the one before it gave no " +
        "answer and is still running after SIGKILL",
    { ceilingBlocked: true },
);

//  =====================================================================
//  resolveCeiling(): one of the two is missing
//  =====================================================================

Deno.test("ceiling — with no config, the measurement stands", () => {
    assertEquals(resolveCeiling(CARD, {}, LOWERS), {
        ceilingBytes: gibToBytes(4),
        ceilingSource: "nvidia-smi memory.total",
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — with neither, it is unknown", () => {
    assertEquals(resolveCeiling(NO_GPU, {}, LOWERS), {
        ceilingBytes: null,
        ceilingSource: "no NVIDIA driver and no AMD device was found",
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — a failed reading stays marked as one", () => {
    const got = resolveCeiling(FAILED, {}, LOWERS);

    assertEquals(got.ceilingBytes, null);
    assertEquals(got.ceilingTransient, true);
    assertEquals(got.ceilingBlocked, false);
});

Deno.test("ceiling — a blocked reading stays marked as one", () => {
    const got = resolveCeiling(BLOCKED, {}, LOWERS);

    assertEquals(got.ceilingBytes, null);
    assertEquals(got.ceilingBlocked, true);
    assertEquals(got.ceilingTransient, false);
});

Deno.test("ceiling — the config fills an unknown", () => {
    assertEquals(resolveCeiling(NO_GPU, { ceiling_gib: 16 }, LOWERS), {
        ceilingBytes: gibToBytes(16),
        ceilingSource: "memory.ceiling_gib, because no NVIDIA driver " +
            "and no AMD device was found",
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — the config fills a failed reading too", () => {
    const got = resolveCeiling(FAILED, { ceiling_gib: 3 }, LOWERS);

    //  Known now, so there is nothing to try again.
    assertEquals(got.ceilingBytes, gibToBytes(3));
    assertEquals(got.ceilingTransient, false);
    assertStringIncludes(got.ceilingSource, "memory.ceiling_gib, because");
    assertStringIncludes(got.ceilingSource, "gave no answer in 5 s");
});

//  =====================================================================
//  resolveCeiling(): both are known
//  =====================================================================

Deno.test("ceiling — a lower config lowers a measured ceiling", () => {
    assertEquals(resolveCeiling(CARD, { ceiling_gib: 3 }, LOWERS), {
        ceilingBytes: gibToBytes(3),
        ceilingSource: "memory.ceiling_gib at 3.0 GiB, below the " +
            "4.0 GiB from nvidia-smi memory.total",
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — a higher config never raises one", () => {
    //  A box that set 24 before its card could be measured: the card's
    //  4 counts, and the source says what became of the 24.
    assertEquals(resolveCeiling(CARD, { ceiling_gib: 24 }, LOWERS), {
        ceilingBytes: gibToBytes(4),
        ceilingSource: "nvidia-smi memory.total; memory.ceiling_gib is " +
            "24.0 GiB, and the config can only lower a measured ceiling",
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — a config equal to the measurement adds no note", () => {
    assertEquals(resolveCeiling(CARD, { ceiling_gib: 4 }, LOWERS), {
        ceilingBytes: gibToBytes(4),
        ceilingSource: "nvidia-smi memory.total",
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — the result is never above the measurement", () => {
    const configs = [0.5, 1, 3.9, 4, 4.1, 8, 96, 1024];

    for (const gib of configs) {
        const got = resolveCeiling(CARD, { ceiling_gib: gib }, LOWERS);
        const expected = Math.min(gibToBytes(gib), CARD.ceilingBytes);

        assertEquals(got.ceilingBytes, expected, `ceiling_gib ${gib}`);
    }
});

Deno.test("ceiling — sizes that round alike are given in bytes", () => {
    //  A 3911 MiB card shows as 3.8 GiB, and 3.8 typed into the config
    //  is 20 MiB less. "3.8 GiB, below the 3.8 GiB" explains nothing.
    const card = reading(3911 * MIB, "nvidia-smi memory.total");
    const got = resolveCeiling(card, { ceiling_gib: 3.8 }, LOWERS);

    assertEquals(got.ceilingBytes, gibToBytes(3.8));
    assertEquals(
        got.ceilingSource,
        `memory.ceiling_gib at ${gibToBytes(3.8)} bytes, below the ` +
            `${3911 * MIB} bytes from nvidia-smi memory.total`,
    );
});

Deno.test("ceiling — a non-finite measurement is not what counts", () => {
    //  Not this function's to refuse, but the smaller of the two must
    //  not come out as the larger.
    const broken = reading(Infinity, "nvidia-smi memory.total");
    const got = resolveCeiling(broken, { ceiling_gib: 4 }, LOWERS);

    assertEquals(got.ceilingBytes, gibToBytes(4));
});

//  =====================================================================
//  resolveCeiling(): a probe whose measurement wins (macOS)
//  =====================================================================

Deno.test("ceiling — on macOS a lower config changes nothing", () => {
    //  As before this rule existed. The source stays the sysctl key,
    //  to the letter: PyTorch's cap is set only when it is.
    assertEquals(resolveCeiling(MAC, { ceiling_gib: 64 }, MEASURED_WINS), {
        ceilingBytes: gibToBytes(96),
        ceilingSource: WIRED_LIMIT_KEY,
        ceilingTransient: false,
        ceilingBlocked: false,
    });
});

Deno.test("ceiling — on macOS a higher config changes nothing", () => {
    const got = resolveCeiling(MAC, { ceiling_gib: 120 }, MEASURED_WINS);

    assertEquals(got.ceilingBytes, gibToBytes(96));
    assertEquals(got.ceilingSource, WIRED_LIMIT_KEY);
});

Deno.test("ceiling — on macOS the config still fills an unknown", () => {
    const unset = reading(null, `${WIRED_LIMIT_KEY} is 0, the macOS default`);
    const got = resolveCeiling(unset, { ceiling_gib: 96 }, MEASURED_WINS);

    assertEquals(got.ceilingBytes, gibToBytes(96));
    assertStringIncludes(got.ceilingSource, "memory.ceiling_gib, because");
});

//  =====================================================================
//  resolveCeiling(): what `saxby reserve` reads from the source
//  =====================================================================

Deno.test("ceiling — a chip is still known as one when lowered", () => {
    //  The systemd-run limiter caps system RAM only on a shared-memory
    //  chip, and the source is all it is told.
    const lowered = resolveCeiling(CHIP, { ceiling_gib: 96 }, LOWERS);
    const kept = resolveCeiling(CHIP, { ceiling_gib: 128 }, LOWERS);
    const plain = resolveCeiling(CHIP, {}, LOWERS);

    assertEquals(lowered.ceilingBytes, gibToBytes(96));
    assertEquals(isSharedMemoryCeiling(lowered.ceilingSource), true);
    assertEquals(kept.ceilingBytes, gibToBytes(120));
    assertEquals(isSharedMemoryCeiling(kept.ceilingSource), true);
    assertEquals(isSharedMemoryCeiling(plain.ceilingSource), true);
});

Deno.test("ceiling — a card is never taken for a chip", () => {
    const sources = [
        resolveCeiling(CARD, {}, LOWERS),
        resolveCeiling(CARD, { ceiling_gib: 3 }, LOWERS),
        resolveCeiling(CARD, { ceiling_gib: 24 }, LOWERS),
        resolveCeiling(NO_GPU, { ceiling_gib: 16 }, LOWERS),
    ].map((got) => got.ceilingSource);

    for (const source of sources) {
        assertEquals(isSharedMemoryCeiling(source), false, source);
    }
});

//  =====================================================================
//  describeCeilingGap()
//  =====================================================================

Deno.test("ceiling — a failed reading's refusal says try again", () => {
    assertEquals(
        describeCeilingGap(resolveCeiling(FAILED, {}, LOWERS)),
        "the memory ceiling could not be read this time (try again; if " +
            "it keeps failing, set memory.ceiling_gib): " +
            "/usr/bin/nvidia-smi gave no answer in 5 s, tried twice",
    );
});

Deno.test("ceiling — a failure that will not pass is told the setting", () => {
    //  A driver updated with no reboot fails the same way every time.
    //  "Try again" alone would send that operator round in circles;
    //  memory.ceiling_gib is what gets a job running before the reboot.
    const gap = describeCeilingGap(resolveCeiling(MISMATCH, {}, LOWERS));

    assertStringIncludes(gap, "if it keeps failing, set memory.ceiling_gib");
    assertStringIncludes(gap, "Driver/library version mismatch");
});

Deno.test("ceiling — a blocked reading is not told to try again", () => {
    //  The next job will not read the card either, so "try again"
    //  would not be true.
    const gap = describeCeilingGap(resolveCeiling(BLOCKED, {}, LOWERS));

    assertEquals(
        gap,
        "the memory ceiling cannot be read until a stuck program is gone " +
            "or saxbyd restarts: /usr/bin/nvidia-smi was not started: " +
            "the one before it gave no answer and is still running after " +
            "SIGKILL",
    );
    assertEquals(gap.includes("try again"), false);
});

Deno.test("ceiling — a ceiling nobody set is not 'try again'", () => {
    assertEquals(
        describeCeilingGap(resolveCeiling(NO_GPU, {}, LOWERS)),
        "the memory ceiling is unknown: no NVIDIA driver and no AMD " +
            "device was found",
    );
});

Deno.test("ceiling — terms with no mark read as a ceiling nobody set", () => {
    //  What budget.js is handed by a caller older than the mark.
    assertEquals(
        describeCeilingGap({ ceilingSource: "iogpu.wired_limit_mb is 0" }),
        "the memory ceiling is unknown: iogpu.wired_limit_mb is 0",
    );
});

//  =====================================================================
//  describeBootCeiling()
//  =====================================================================

Deno.test("ceiling — the boot line gives the number and its source", () => {
    assertEquals(
        describeBootCeiling(resolveCeiling(CARD, {}, LOWERS)),
        "4.0 GiB (nvidia-smi memory.total)",
    );
});

Deno.test("ceiling — the boot line names both numbers when they differ", () => {
    assertEquals(
        describeBootCeiling(resolveCeiling(CARD, { ceiling_gib: 24 }, LOWERS)),
        "4.0 GiB (nvidia-smi memory.total; memory.ceiling_gib is " +
            "24.0 GiB, and the config can only lower a measured ceiling)",
    );
    assertEquals(
        describeBootCeiling(resolveCeiling(CARD, { ceiling_gib: 3 }, LOWERS)),
        "3.0 GiB (memory.ceiling_gib at 3.0 GiB, below the 4.0 GiB " +
            "from nvidia-smi memory.total)",
    );
});

Deno.test("ceiling — the boot line says what to set when unknown", () => {
    assertEquals(
        describeBootCeiling(resolveCeiling(NO_GPU, {}, LOWERS)),
        "unknown (no NVIDIA driver and no AMD device was found); set " +
            "memory.ceiling_gib before using saxby reserve",
    );
});

Deno.test("ceiling — a failed reading at boot says what comes next", () => {
    const line = describeBootCeiling(resolveCeiling(FAILED, {}, LOWERS));

    //  Read again for every job, and the setting is named for the
    //  failure that does not pass. It is not the "unknown" line: that
    //  one says to set it before anything else.
    assertEquals(
        line,
        "not read this time (/usr/bin/nvidia-smi gave no answer in 5 s, " +
            "tried twice); it is read again for every job, and if it " +
            "keeps failing, set memory.ceiling_gib",
    );
    assertEquals(line.startsWith("unknown"), false);
});

Deno.test("ceiling — a blocked reading at boot says when it is read", () => {
    const line = describeBootCeiling(resolveCeiling(BLOCKED, {}, LOWERS));

    assertEquals(
        line,
        "not read (/usr/bin/nvidia-smi was not started: the one before " +
            "it gave no answer and is still running after SIGKILL); it " +
            "is read again once the stuck program is gone, or after a " +
            "restart",
    );
    assertEquals(line.includes("for every job"), false);
});

//  =====================================================================
//  describeMarginGap()
//  =====================================================================

function budget(ceilingGib, marginGib) {
    return {
        ceilingBytes: ceilingGib === null ? null : gibToBytes(ceilingGib),
        marginBytes: gibToBytes(marginGib),
    };
}

Deno.test("ceiling — the default margin on a small card is named", () => {
    assertEquals(
        describeMarginGap(budget(4, 8)),
        "memory.margin_gib (8.0 GiB) is at or above the memory ceiling " +
            "(4.0 GiB), which leaves no room for any job; set " +
            "memory.margin_gib below the ceiling",
    );
});

Deno.test("ceiling — a margin equal to the ceiling is named too", () => {
    assertStringIncludes(
        describeMarginGap(budget(8, 8)),
        "set memory.margin_gib below the ceiling",
    );
});

Deno.test("ceiling — a margin under the ceiling is no gap", () => {
    assertEquals(describeMarginGap(budget(96, 8)), null);
    assertEquals(describeMarginGap(budget(4, 0.5)), null);
});

Deno.test("ceiling — with no ceiling there is no margin to judge", () => {
    assertEquals(describeMarginGap(budget(null, 8)), null);
});
