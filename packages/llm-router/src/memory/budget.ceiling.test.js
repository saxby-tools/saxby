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
