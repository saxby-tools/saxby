import { assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes } from "@saxby/core";
import { computeBudget, decideLoad, decideReservation } from "./budget.js";

//  =====================================================================
//  Fixture
//  =====================================================================
//  A Linux laptop with one 4 GiB card: nothing pinned, nothing loaded.
//  The two refusals here are the ones such a machine meets first, a
//  reading that failed and a margin sized for a bigger machine. They
//  sit apart from budget.test.js, whose fixture is a 96 GiB Mac.

const SMI_FAILED = "/usr/bin/nvidia-smi gave no answer in 5 s, tried twice";

function terms(overrides = {}) {
    return {
        ceilingBytes: gibToBytes(4),
        ceilingSource: "nvidia-smi memory.total",
        ceilingTransient: false,
        marginBytes: gibToBytes(0.5),
        pinned: [],
        loaded: [],
        reservedBytes: 0,
        unknownLoads: [],
        residencyError: null,
        runnersError: null,
        usedBytes: null,
        usedSource: "nvidia-smi memory.used",
        ...overrides,
    };
}

const FAILED_READING = {
    ceilingBytes: null,
    ceilingSource: SMI_FAILED,
    ceilingTransient: true,
};

const NOBODY_SET = {
    ceilingBytes: null,
    ceilingSource: "no NVIDIA driver and no AMD device was found",
    ceilingTransient: false,
};

const SMALL_MODEL = {
    model: "fixture:3b",
    pinned: false,
    bytes: gibToBytes(2),
    source: "size_gib",
    runner: null,
};

//  =====================================================================
//  A ceiling reading that failed
//  =====================================================================

Deno.test("budget — a failed reading refuses a job with 'try again'", () => {
    const budget = computeBudget(terms(FAILED_READING));
    const got = decideReservation(budget, gibToBytes(1));

    assertEquals(got.fits, false);
    assertEquals(
        got.reason,
        "1.0 GiB wanted, but free memory is unknown: the memory ceiling " +
            "could not be read this time (try again; if it keeps failing, " +
            `set memory.ceiling_gib): ${SMI_FAILED}`,
    );
});

Deno.test("budget — a failed reading admits nothing", () => {
    //  An unknown is never free memory, whatever made it unknown.
    const budget = computeBudget(terms(FAILED_READING));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.roomBytes, null);
    assertEquals(decideReservation(budget, 1).fits, false);
});

Deno.test("budget — a failed reading is refused at once", () => {
    //  The probe has tried twice already. A wait would hold the job,
    //  and every model load behind it, for the same failing read.
    const budget = computeBudget(terms(FAILED_READING));

    assertEquals(decideReservation(budget, gibToBytes(1)).neverFits, true);
    assertEquals(decideLoad(budget, SMALL_MODEL).neverFits, true);
});

Deno.test("budget — a failed reading refuses a load the same way", () => {
    const budget = computeBudget(terms(FAILED_READING));
    const got = decideLoad(budget, SMALL_MODEL);

    assertEquals(got.fits, false);
    assertStringIncludes(got.reason, "try again; if it keeps failing");
    assertStringIncludes(got.reason, SMI_FAILED);
});

Deno.test("budget — a blocked reading is refused, and not 'try again'", () => {
    const stuck = "/usr/bin/nvidia-smi was not started: the one before " +
        "it gave no answer and is still running after SIGKILL";

    const budget = computeBudget(terms({
        ceilingBytes: null,
        ceilingSource: stuck,
        ceilingTransient: false,
        ceilingBlocked: true,
    }));

    const got = decideReservation(budget, gibToBytes(1));

    assertEquals(got.fits, false);
    assertEquals(got.neverFits, true);
    assertEquals(
        got.reason,
        "1.0 GiB wanted, but free memory is unknown: the memory ceiling " +
            "cannot be read until a stuck program is gone or saxbyd " +
            `restarts: ${stuck}`,
    );
    assertEquals(got.reason.includes("try again"), false);
});

Deno.test("budget — a ceiling nobody set is not told to try again", () => {
    const budget = computeBudget(terms(NOBODY_SET));
    const got = decideReservation(budget, gibToBytes(1));

    assertEquals(
        got.reason,
        "1.0 GiB wanted, but free memory is unknown: the memory ceiling " +
            "is unknown: no NVIDIA driver and no AMD device was found",
    );
    assertEquals(got.reason.includes("try again"), false);
});

//  =====================================================================
//  A pinned model's load, while the ceiling is unknown
//  =====================================================================
//  A pinned model's load is let through on an unknown budget, unless
//  the terms that are known are over. On Linux the ceiling is one term
//  that can go missing for a while, so they are held to the last one
//  there was a number for.

const PINNED = {
    model: "fixture-pinned:1b",
    bytes: gibToBytes(1),
    source: "size_gib",
    runner: null,
};

const STUCK = {
    ceilingBytes: null,
    ceilingSource: "nvidia-smi was not started",
    ceilingBlocked: true,
};

//  4 GiB less the margin and the pinned model leaves 2.5, and a job
//  that registered again after a restart holds 3.
const OVER = { pinned: [PINNED], reservedBytes: gibToBytes(3) };

function loadPinned(overrides) {
    const budget = computeBudget(terms(overrides));

    return decideLoad(budget, { ...PINNED, pinned: true });
}

Deno.test("budget — a pinned load still waits with no ceiling read", () => {
    const got = loadPinned({
        ...OVER,
        ...STUCK,
        lastCeilingBytes: gibToBytes(4),
    });

    assertEquals(got.fits, false);

    //  Waited on: the job may end.
    assertEquals(got.neverFits, false);
    assertEquals(
        got.reason,
        "'fixture-pinned:1b' is pinned, but the budget is over by at " +
            "least 0.5 GiB, so its space is not free; that counts only " +
            "what is known (last known ceiling 4.0 GiB - margin 0.5 GiB " +
            "- pinned 1.0 GiB - loaded 0.0 GiB - reserved 3.0 GiB), and " +
            "free memory is unknown: the memory ceiling cannot be read " +
            "until a stuck program is gone or saxbyd restarts: " +
            "nvidia-smi was not started",
    );
});

Deno.test("budget — for any kind of unknown ceiling", () => {
    const broken = {
        ceilingBytes: Infinity,
        ceilingSource: "nvidia-smi memory.total",
    };

    for (const unread of [STUCK, FAILED_READING, NOBODY_SET, broken]) {
        const got = loadPinned({
            ...OVER,
            ...unread,
            lastCeilingBytes: gibToBytes(4),
        });

        assertEquals(got.fits, false, unread.ceilingSource);
        assertStringIncludes(got.reason, "last known ceiling 4.0 GiB");
    }
});

Deno.test("budget — a pinned load that fits the last ceiling goes", () => {
    const got = loadPinned({
        ...STUCK,
        pinned: [PINNED],
        reservedBytes: gibToBytes(2.5),
        lastCeilingBytes: gibToBytes(4),
    });

    assertEquals(got.fits, true);
});

Deno.test("budget — with no number at all nothing is over", () => {
    assertEquals(loadPinned({ ...OVER, ...STUCK }).fits, true);
    assertEquals(
        loadPinned({ ...OVER, ...STUCK, lastCeilingBytes: null }).fits,
        true,
    );
});

Deno.test("budget — the last ceiling is never a ceiling", () => {
    //  It holds a pinned load back and does nothing else: no job and
    //  no other load is let in against it, and free stays unknown.
    const budget = computeBudget(terms({
        ...STUCK,
        lastCeilingBytes: gibToBytes(4),
    }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.roomBytes, null);
    assertEquals(decideReservation(budget, 1).fits, false);
    assertEquals(decideLoad(budget, SMALL_MODEL).fits, false);
});

Deno.test("budget — a ceiling that is known is the one that counts", () => {
    //  A card swapped for a bigger one: the last ceiling is the old
    //  card's, and it holds nothing back once the new one is read.
    const got = loadPinned({
        ...OVER,
        ceilingBytes: gibToBytes(24),
        lastCeilingBytes: gibToBytes(4),
    });

    assertEquals(got.fits, true);
});

//  =====================================================================
//  A margin at or above the ceiling
//  =====================================================================

const MARGIN_GAP = "memory.margin_gib (8.0 GiB) is at or above the " +
    "memory ceiling (4.0 GiB), which leaves no room for any job; set " +
    "memory.margin_gib below the ceiling";

//  The default margin, as a config with no `memory` block has it.
const DEFAULT_MARGIN = { marginBytes: gibToBytes(8) };

Deno.test("budget — the default margin on a 4 GiB card is named", () => {
    const budget = computeBudget(terms(DEFAULT_MARGIN));
    const got = decideReservation(budget, gibToBytes(1));

    assertEquals(got.fits, false);
    assertEquals(got.neverFits, true);
    assertEquals(got.reason, `1.0 GiB can never fit: ${MARGIN_GAP}`);
});

Deno.test("budget — the smallest job gets the same answer", () => {
    //  Nothing fits under such a margin, so the reason must not read
    //  as if a smaller job might.
    const budget = computeBudget(terms(DEFAULT_MARGIN));
    const got = decideReservation(budget, 1);

    assertEquals(got.fits, false);
    assertStringIncludes(got.reason, "set memory.margin_gib");
});

Deno.test("budget — a model load is told about the margin too", () => {
    const budget = computeBudget(terms(DEFAULT_MARGIN));
    const got = decideLoad(budget, SMALL_MODEL);

    assertEquals(got.fits, false);
    assertEquals(
        got.reason,
        `'fixture:3b' needs 2.0 GiB and can never fit: ${MARGIN_GAP}`,
    );
});

Deno.test("budget — a margin equal to the ceiling is named", () => {
    const budget = computeBudget(terms({ marginBytes: gibToBytes(4) }));
    const got = decideReservation(budget, gibToBytes(1));

    assertStringIncludes(got.reason, "memory.margin_gib (4.0 GiB)");
    assertStringIncludes(got.reason, "set memory.margin_gib");
});

Deno.test("budget — the budget's numbers are not changed by it", () => {
    //  Named, not turned into an unknown: free is still a number, and
    //  the report still shows it.
    const budget = computeBudget(terms(DEFAULT_MARGIN));

    assertEquals(budget.unknowns, []);
    assertEquals(budget.freeBytes, gibToBytes(-4));
    assertEquals(budget.roomBytes, gibToBytes(-4));
});

Deno.test("budget — a margin with room under it is not blamed", () => {
    //  3.5 GiB of room. A job too big for it is told the room, as
    //  before, since the margin is not what stands in its way.
    const budget = computeBudget(terms());
    const got = decideReservation(budget, gibToBytes(6));

    assertEquals(
        got.reason,
        "6.0 GiB can never fit: the ceiling less the margin and the " +
            "pinned models leaves 3.5 GiB",
    );
    assertEquals(decideReservation(budget, gibToBytes(3)).fits, true);
});

Deno.test("budget — a pinned model that fills the room is not it", () => {
    //  The margin leaves 3.5, and a pinned model takes it. That is
    //  the pinned model's doing, and the old sentence says so.
    const budget = computeBudget(terms({
        pinned: [{
            model: "fixture-pinned:7b",
            bytes: gibToBytes(4),
            source: "size_gib",
            runner: null,
        }],
    }));

    const got = decideReservation(budget, gibToBytes(1));

    assertStringIncludes(got.reason, "leaves -0.5 GiB");
    assertEquals(got.reason.includes("memory.margin_gib"), false);
});
