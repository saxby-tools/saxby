import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
    gibToBytes,
    isSharedMemoryCeiling,
    WIRED_LIMIT_KEY,
} from "@saxby/core";
import {
    createCeilingResolver,
    describeBootCeiling,
    describeCeilingGap,
    describeMarginGap,
    findCeilingFault,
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
        ceilingFromConfig: true,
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
        ceilingFromConfig: true,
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

//  Numbers that cannot be a ceiling. The formula turns each into an
//  unknown (budget.test.js), so what matters here is that the number
//  gets there: with the config in its place, a job would run against
//  a ceiling no reading stands behind.
const BROKEN = [NaN, Infinity, 1.93e25, 2 ** 46 + 1, -Infinity, 0, -1];

Deno.test("ceiling — a broken measurement keeps the config out", () => {
    for (const bytes of BROKEN) {
        const broken = reading(bytes, "nvidia-smi memory.total");

        for (const gib of [0.5, 4, 24, 1024]) {
            const got = resolveCeiling(broken, { ceiling_gib: gib }, LOWERS);
            const where = `measured ${bytes}, ceiling_gib ${gib}`;

            assertEquals(got.ceilingBytes, bytes, where);
            assertEquals(got.ceilingSource, "nvidia-smi memory.total", where);
            assert(findCeilingFault(got.ceilingBytes) !== null, where);
        }
    }
});

Deno.test("ceiling — a broken config never beats a measurement", () => {
    //  JSON reads 1e999 as Infinity, and the schema asks only for a
    //  number above 0. The card was read, so the card counts.
    for (const gib of [Infinity, 65537]) {
        const got = resolveCeiling(CARD, { ceiling_gib: gib }, LOWERS);

        assertEquals(got.ceilingBytes, gibToBytes(4), `ceiling_gib ${gib}`);
    }
});

Deno.test("ceiling — a broken config stands in for nothing", () => {
    //  Held to the kept total it would come out as the total itself,
    //  and a kept total is never the ceiling on its own.
    const last = { bytes: gibToBytes(4), source: "nvidia-smi memory.total" };

    for (const gib of [Infinity, 65537]) {
        for (const kept of [null, last]) {
            const got = resolveCeiling(
                FAILED,
                { ceiling_gib: gib },
                LOWERS,
                kept,
            );
            const where = `ceiling_gib ${gib}, kept ${kept?.bytes}`;

            assert(findCeilingFault(got.ceilingBytes) !== null, where);
            assertStringIncludes(
                got.ceilingSource,
                "memory.ceiling_gib, because",
            );
        }
    }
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
//  resolveCeiling(): what the config stands in for
//  =====================================================================
//  A reading gave no ceiling and memory.ceiling_gib is set. On a probe
//  the config may lower, the config is held to the last total that
//  probe measured.

//  What the card read as, the last time a reading worked.
const LAST_4 = { bytes: gibToBytes(4), source: "nvidia-smi memory.total" };

Deno.test("ceiling — a config above the last total is held to it", () => {
    //  A 4 GiB card with 24 typed in the config. Without the kept
    //  total, the 24 counted whenever a reading failed.
    assertEquals(
        resolveCeiling(FAILED, { ceiling_gib: 24 }, LOWERS, LAST_4),
        {
            ceilingBytes: gibToBytes(4),
            ceilingSource: "nvidia-smi memory.total as last read, " +
                "4.0 GiB, because /usr/bin/nvidia-smi gave no answer in " +
                "5 s, tried twice; memory.ceiling_gib is 24.0 GiB, and " +
                "the config can only lower a measured ceiling",
            ceilingTransient: false,
            ceilingBlocked: false,
        },
    );
});

Deno.test("ceiling — a config below the last total stands in as set", () => {
    assertEquals(
        resolveCeiling(FAILED, { ceiling_gib: 3 }, LOWERS, LAST_4),
        {
            ceilingBytes: gibToBytes(3),
            ceilingSource: "memory.ceiling_gib, because " +
                "/usr/bin/nvidia-smi gave no answer in 5 s, tried twice",
            ceilingTransient: false,
            ceilingBlocked: false,
            ceilingFromConfig: true,
        },
    );
});

Deno.test("ceiling — with nothing ever measured, the config stands in", () => {
    //  As before the kept total existed: a card Saxby has never read
    //  has only the config to go by.
    const got = resolveCeiling(FAILED, { ceiling_gib: 24 }, LOWERS, null);

    assertEquals(got.ceilingBytes, gibToBytes(24));
    assertEquals(
        got.ceilingSource,
        "memory.ceiling_gib, because /usr/bin/nvidia-smi gave no answer " +
            "in 5 s, tried twice",
    );
});

Deno.test("ceiling — the kept total is never a ceiling by itself", () => {
    //  With no memory.ceiling_gib, an unknown reading stays unknown,
    //  whatever was measured before. A kept total could have outlived
    //  the card it was read from.
    const kinds = [FAILED, MISMATCH, BLOCKED, NO_GPU];

    for (const kind of kinds) {
        const got = resolveCeiling(kind, {}, LOWERS, LAST_4);

        assertEquals(got.ceilingBytes, null, kind.ceilingSource);
    }
});

Deno.test("ceiling — a stale kept total can only lower, never raise", () => {
    //  The whole case for keeping a total at all. Before one was
    //  kept, a reading that looked and failed counted the config's
    //  number when memory.ceiling_gib was set, and stayed unknown
    //  when it was not. For every such reading, every config value
    //  and every kept total, right or stale, the result is never
    //  above the config's number, and is still unknown wherever the
    //  config is not set. So the kept total is never a ceiling by
    //  itself. A blocked reading is not in this list: it never got
    //  the config's number, and two tests below are about it.
    const kinds = [FAILED, MISMATCH, NO_GPU];
    const configs = [undefined, 0.5, 3, 4, 4.1, 24, 1024];

    const kept = [0.25, 1, 4, 8, 96, 4096].map((gib) => ({
        bytes: gibToBytes(gib),
        source: "nvidia-smi memory.total",
    }));

    let checked = 0;

    for (const kind of kinds) {
        for (const gib of configs) {
            for (const last of kept) {
                const memory = gib === undefined ? {} : { ceiling_gib: gib };
                const held = resolveCeiling(kind, memory, LOWERS, last);
                const where = `${kind.ceilingSource} / ${gib} / ${last.bytes}`;

                checked += 1;

                if (gib === undefined) {
                    assertEquals(held.ceilingBytes, null, where);
                    continue;
                }

                const configBytes = gibToBytes(gib);

                assertEquals(held.ceilingBytes <= configBytes, true, where);
                assertEquals(
                    held.ceilingBytes,
                    Math.min(configBytes, last.bytes),
                    where,
                );
            }
        }
    }

    assertEquals(checked, kinds.length * configs.length * kept.length);
});

Deno.test("ceiling — a blocked reading is not filled from the config", () => {
    //  A stuck nvidia-smi, nothing ever measured, and 24 in the config
    //  for a 4 GiB card. A probe that looked might have measured the
    //  4, so not looking must not count the 24.
    assertEquals(resolveCeiling(BLOCKED, { ceiling_gib: 24 }, LOWERS, null), {
        ceilingBytes: null,
        ceilingSource: `${BLOCKED.ceilingSource}; memory.ceiling_gib does ` +
            "not stand in for a reading that could not be made",
        ceilingTransient: false,
        ceilingBlocked: true,
    });
});

Deno.test("ceiling — a blocked reading is unknown, kept total or not", () => {
    //  An unknown is never free memory. For every config value and
    //  every kept total, a reading that could not be made counts
    //  nothing: not the config, not the smaller of the two. The total
    //  in hand may be another card's.
    const configs = [undefined, 0.5, 3, 4, 4.1, 24, 1024];

    const kept = [null, 0.25, 1, 4, 8, 24, 96, 4096].map((gib) => {
        if (gib === null) {
            return null;
        }

        return { bytes: gibToBytes(gib), source: "nvidia-smi memory.total" };
    });

    for (const gib of configs) {
        for (const last of kept) {
            const memory = gib === undefined ? {} : { ceiling_gib: gib };
            const got = resolveCeiling(BLOCKED, memory, LOWERS, last);
            const where = `ceiling_gib ${gib}, kept ${last?.bytes}`;

            assertEquals(got.ceilingBytes, null, where);
            assertEquals(got.ceilingBlocked, true, where);
        }
    }
});

Deno.test("ceiling — a blocked reading is unknown for any probe", () => {
    //  Only the NVIDIA probe sets the mark today. The rule does not
    //  wait to be told which probe it is.
    const got = resolveCeiling(
        BLOCKED,
        { ceiling_gib: 24 },
        MEASURED_WINS,
        LAST_4,
    );

    assertEquals(got.ceilingBytes, null);
    assertEquals(got.ceilingBlocked, true);
});

Deno.test("ceiling — on macOS a kept total changes nothing", () => {
    //  The macOS probe's ceiling is not one the config may lower, so
    //  a total passed in for it is not used: the config stands in as
    //  set, as it always has there.
    const unset = reading(null, `${WIRED_LIMIT_KEY} could not be read`);
    const last = { bytes: gibToBytes(64), source: WIRED_LIMIT_KEY };

    const got = resolveCeiling(unset, { ceiling_gib: 96 }, MEASURED_WINS, last);

    assertEquals(got.ceilingBytes, gibToBytes(96));
    assertStringIncludes(got.ceilingSource, "memory.ceiling_gib, because");
});

Deno.test("ceiling — a chip held to its last total is still a chip", () => {
    const last = { bytes: gibToBytes(120), source: CHIP_SOURCE };
    const unread = reading(null, "/sys/class/drm could not be read");
    const got = resolveCeiling(unread, { ceiling_gib: 128 }, LOWERS, last);

    assertEquals(got.ceilingBytes, gibToBytes(120));
    assertEquals(isSharedMemoryCeiling(got.ceilingSource), true);
});

//  =====================================================================
//  createCeilingResolver(): what a broker remembers
//  =====================================================================

Deno.test("ceiling — a resolver holds the config to what it measured", () => {
    const resolve = createCeilingResolver({ ceiling_gib: 24 }, LOWERS);

    //  Nothing measured yet: the config stands in, as it always did.
    assertEquals(resolve(FAILED).ceilingBytes, gibToBytes(24));

    //  A reading works, and the card's own total counts.
    assertEquals(resolve(CARD).ceilingBytes, gibToBytes(4));

    //  From then on a reading that looks and fails is held to it.
    assertEquals(resolve(FAILED).ceilingBytes, gibToBytes(4));
    assertEquals(resolve(MISMATCH).ceilingBytes, gibToBytes(4));

    //  One that could not look counts nothing, total in hand or not.
    assertEquals(resolve(BLOCKED).ceilingBytes, null);

    //  And the total is still there for the next one that looks.
    assertEquals(resolve(FAILED).ceilingBytes, gibToBytes(4));
});

Deno.test("ceiling — a resolver keeps the latest total, not the first", () => {
    const resolve = createCeilingResolver({ ceiling_gib: 24 }, LOWERS);
    const bigger = reading(gibToBytes(16), "nvidia-smi memory.total");

    resolve(CARD);
    resolve(bigger);

    assertEquals(resolve(FAILED).ceilingBytes, gibToBytes(16));

    //  And a smaller card read later lowers it again.
    resolve(CARD);

    assertEquals(resolve(FAILED).ceilingBytes, gibToBytes(4));
});

Deno.test("ceiling — a resolver with no config keeps nothing in play", () => {
    const resolve = createCeilingResolver({}, LOWERS);

    assertEquals(resolve(CARD).ceilingBytes, gibToBytes(4));
    assertEquals(resolve(FAILED).ceilingBytes, null);
    assertEquals(resolve(BLOCKED).ceilingBytes, null);
});

Deno.test("ceiling — a resolver never keeps a total that is no number", () => {
    const resolve = createCeilingResolver({ ceiling_gib: 24 }, LOWERS);

    resolve(CARD);

    for (const bytes of BROKEN) {
        resolve(reading(bytes, "nvidia-smi memory.total"));
    }

    //  Still held to the last real total.
    assertEquals(resolve(FAILED).ceilingBytes, gibToBytes(4));
});

Deno.test("ceiling — a resolver hands over the last number there was", () => {
    //  What a pinned load is held to while the ceiling is unknown: the
    //  smaller of the config and the last total measured.
    const cases = [
        [undefined, [], null],
        [undefined, [CARD], gibToBytes(4)],
        [24, [], gibToBytes(24)],
        [24, [CARD], gibToBytes(4)],
        [3, [CARD], gibToBytes(3)],
        [Infinity, [], null],
        [Infinity, [CARD], gibToBytes(4)],
        [24, [CARD, reading(Infinity, "smi")], gibToBytes(4)],
    ];

    for (const [gib, before, expected] of cases) {
        const memory = gib === undefined ? {} : { ceiling_gib: gib };

        for (const unread of [FAILED, BLOCKED, NO_GPU]) {
            const resolve = createCeilingResolver(memory, LOWERS);

            for (const earlier of before) {
                resolve(earlier);
            }

            assertEquals(
                resolve(unread).lastCeilingBytes,
                expected,
                `ceiling_gib ${gib}, after ${before.length} readings`,
            );
        }
    }
});

Deno.test("ceiling — the reading in hand is a number there is", () => {
    //  A ceiling_gib that rounds to 0 bytes: the schema takes anything
    //  above 0. It is the smaller of the two, so it is what counts,
    //  and the formula throws it out. The ceiling is then unknown on a
    //  reading that measured, the first one here, and that total is
    //  the last number there is.
    const resolve = createCeilingResolver({ ceiling_gib: 1e-12 }, LOWERS);
    const got = resolve(CARD);

    assert(findCeilingFault(got.ceilingBytes) !== null);
    assertEquals(got.lastCeilingBytes, gibToBytes(4));
});

Deno.test("ceiling — a resolver for macOS hands over none", () => {
    const resolve = createCeilingResolver({ ceiling_gib: 64 }, MEASURED_WINS);
    const unset = reading(null, `${WIRED_LIMIT_KEY} could not be read`);

    assertEquals(resolve(MAC).lastCeilingBytes, null);
    assertEquals(resolve(unset).lastCeilingBytes, null);
});

Deno.test("ceiling — a resolver for macOS uses no kept total", () => {
    const resolve = createCeilingResolver({ ceiling_gib: 120 }, MEASURED_WINS);
    const unset = reading(null, `${WIRED_LIMIT_KEY} could not be read`);

    assertEquals(resolve(MAC).ceilingBytes, gibToBytes(96));

    //  As before this branch: the config stands in at what it is set to.
    assertEquals(resolve(unset).ceilingBytes, gibToBytes(120));
});

Deno.test("ceiling — the reviewer's case, with nothing ever measured", () => {
    //  A 4 GiB card, 24 in the config. The first nvidia-smi sticks
    //  past SIGKILL, so every reading after it is blocked. Before the
    //  fix each of these counted 24.
    const resolve = createCeilingResolver({ ceiling_gib: 24 }, LOWERS);

    const stuck = reading(
        null,
        "/usr/bin/nvidia-smi gave no answer in 5 s and is still running " +
            "after SIGKILL",
        { ceilingBlocked: true },
    );

    assertEquals(resolve(stuck).ceilingBytes, null);
    assertEquals(resolve(BLOCKED).ceilingBytes, null);
    assertEquals(resolve(BLOCKED).ceilingBlocked, true);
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

Deno.test("ceiling — a number read wrong is not told the setting", () => {
    //  The formula has thrown the number out by the time the boot line
    //  is written, and marked it (budget.js, checkCeiling). Whether
    //  the config gave it decides what the line says to do.
    const thrownOut = {
        ceilingBytes: null,
        ceilingSource: "a ceiling of NaN bytes is not a number",
        ceilingBroken: true,
    };

    assertEquals(
        describeBootCeiling(thrownOut),
        "unknown (a ceiling of NaN bytes is not a number); that reading " +
            "is wrong, and memory.ceiling_gib does not replace it, so " +
            "every job is refused until it reads right",
    );
    assertEquals(
        describeBootCeiling({ ...thrownOut, ceilingFromConfig: true }),
        "unknown (a ceiling of NaN bytes is not a number); set " +
            "memory.ceiling_gib to what the GPU holds before using " +
            "saxby reserve",
    );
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
