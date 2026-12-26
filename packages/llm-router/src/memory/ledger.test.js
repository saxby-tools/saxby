import { assertEquals } from "@std/assert";
import { createLedger } from "./ledger.js";

const GIB = 2 ** 30;

function clock(startMs = 0) {
    let ms = startMs;

    return {
        now: () => ms,
        advance: (by) => {
            ms += by;
        },
    };
}

function job(overrides = {}) {
    return { bytes: GIB, label: "sleep", pid: 4242, ...overrides };
}

Deno.test("ledger — jobs and holds are listed apart", () => {
    const ledger = createLedger();

    ledger.addJob(job({ bytes: 2 * GIB }));
    ledger.addHold({ bytes: GIB, model: "voxtral:32k", requestId: "r1" });

    assertEquals(ledger.jobs().length, 1);
    assertEquals(ledger.holds().length, 1);
    assertEquals(ledger.holds()[0].bytes, GIB);
});

Deno.test("ledger — a hold may have no known size", () => {
    const ledger = createLedger();

    ledger.addHold({ bytes: null, model: "never-seen:1b", requestId: "r1" });

    assertEquals(ledger.holds()[0].bytes, null);
});

Deno.test("ledger — a hold alone is not a job", () => {
    const ledger = createLedger();

    ledger.addHold({ bytes: GIB, model: "voxtral:32k", requestId: "r1" });

    assertEquals(ledger.hasJobs(), false);
});

Deno.test("ledger — removing an entry drops it", () => {
    const ledger = createLedger();
    const entry = ledger.addJob(job());

    assertEquals(ledger.remove(entry.id)?.id, entry.id);
    assertEquals(ledger.list(), []);
    assertEquals(ledger.hasJobs(), false);
});

Deno.test("ledger — removing a hold counts as a release", () => {
    const ledger = createLedger();
    const hold = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });
    const entry = ledger.addJob(job());

    ledger.remove(entry.id);

    assertEquals(ledger.holdReleases(), 0);

    ledger.remove(hold.id);

    assertEquals(ledger.holdReleases(), 1);
});

Deno.test("ledger — removing an unknown id returns null", () => {
    assertEquals(createLedger().remove("ghost"), null);
});

Deno.test("ledger — a heartbeat stamps the time and the child", () => {
    const time = clock(1000);
    const ledger = createLedger(time.now);
    const entry = ledger.addJob(job());

    time.advance(10_000);

    const beat = ledger.heartbeat(entry.id, 4243);

    assertEquals(beat?.childPid, 4243);
    assertEquals(beat?.lastHeartbeatAt, new Date(11_000).toISOString());
});

Deno.test("ledger — a heartbeat without a child keeps the known one", () => {
    const ledger = createLedger();
    const entry = ledger.addJob(job({ childPid: 4243 }));

    assertEquals(ledger.heartbeat(entry.id)?.childPid, 4243);
});

Deno.test("ledger — an unknown heartbeat returns null", () => {
    assertEquals(createLedger().heartbeat("ghost"), null);
});

Deno.test("ledger — a hold cannot be heartbeated", () => {
    const ledger = createLedger();
    const hold = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });

    assertEquals(ledger.heartbeat(hold.id), null);
});

Deno.test("ledger — a shared hold counts once, outlives one release", () => {
    const ledger = createLedger();
    const hold = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });
    const first = hold.holders[0];

    assertEquals(ledger.findHold("m")?.id, hold.id);

    const second = ledger.retainHold(hold.id, "r2", GIB);

    assertEquals(hold.holders.length, 2);
    assertEquals(ledger.holds().length, 1);

    assertEquals(ledger.releaseHold(hold.id, first), null);
    assertEquals(ledger.holds().length, 1);
    assertEquals(ledger.holdReleases(), 0);

    assertEquals(ledger.releaseHold(hold.id, second)?.id, hold.id);
    assertEquals(ledger.holds(), []);
    assertEquals(ledger.holdReleases(), 1);
    assertEquals(ledger.findHold("m"), null);
});

Deno.test("ledger — each holder is one request, oldest first", () => {
    const time = clock(1000);
    const ledger = createLedger(time.now);
    const hold = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });

    time.advance(500);

    assertEquals(ledger.retainHold(hold.id, "r2", GIB), {
        requestId: "r2",
        sinceMs: 1500,
        gone: false,
    });
    assertEquals(hold.holders.map((holder) => holder.requestId), ["r1", "r2"]);
    assertEquals(hold.holders[0].sinceMs, 1000);

    //  The hold keeps the id of the request that opened it.
    assertEquals(hold.requestId, "r1");
});

//  A release that lands twice must not take another request's share:
//  the hold would end with that request still waiting on the load.
Deno.test("ledger — a holder lets go once, and only of its own", () => {
    const ledger = createLedger();
    const hold = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });
    const first = hold.holders[0];

    ledger.retainHold(hold.id, "r2", GIB);

    assertEquals(ledger.releaseHold(hold.id, first), null);
    assertEquals(ledger.releaseHold(hold.id, first), null);

    assertEquals(ledger.holds().length, 1);
    assertEquals(hold.holders.map((holder) => holder.requestId), ["r2"]);
    assertEquals(ledger.holdReleases(), 0);
});

Deno.test("ledger — a holder of a hold that is gone lets go of nothing", () => {
    const ledger = createLedger();
    const old = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });
    const holder = old.holders[0];

    ledger.remove(old.id);

    const next = ledger.addHold({ bytes: GIB, model: "m", requestId: "r2" });

    assertEquals(ledger.releaseHold(old.id, holder), null);
    assertEquals(ledger.releaseHold(next.id, holder), null);
    assertEquals(ledger.holds().length, 1);
    assertEquals(ledger.holdReleases(), 1);
});

//  A hold counts at the largest size any of its requests was sized
//  at, and at no known size once one of them had none. It is never
//  counted below what the later request's own hold would have been.
Deno.test("ledger — a shared hold takes its largest request's size", () => {
    const ledger = createLedger();
    const hold = ledger.addHold({
        bytes: 2 * GIB,
        model: "m",
        requestId: "r1",
    });

    ledger.retainHold(hold.id, "r2", GIB);

    assertEquals(ledger.holds()[0].bytes, 2 * GIB);

    ledger.retainHold(hold.id, "r3", 3 * GIB);

    assertEquals(ledger.holds()[0].bytes, 3 * GIB);

    ledger.retainHold(hold.id, "r4", null);

    assertEquals(ledger.holds()[0].bytes, null);

    ledger.retainHold(hold.id, "r5", 4 * GIB);

    assertEquals(ledger.holds()[0].bytes, null);
});

//  Unknown hides the number from a job and must not lose it: what is
//  known still counts where only the known terms are summed.
Deno.test("ledger — a hold keeps the largest size it ever knew", () => {
    const ledger = createLedger();

    const unsized = ledger.addHold({
        bytes: null,
        model: "m",
        requestId: "r1",
    });

    assertEquals(unsized.knownBytes, 0);

    ledger.retainHold(unsized.id, "r2", 2 * GIB);

    assertEquals(unsized.bytes, null);
    assertEquals(unsized.knownBytes, 2 * GIB);

    ledger.retainHold(unsized.id, "r3", GIB);
    ledger.retainHold(unsized.id, "r4", null);

    assertEquals(unsized.bytes, null);
    assertEquals(unsized.knownBytes, 2 * GIB);

    const sized = ledger.addHold({ bytes: GIB, model: "n", requestId: "r5" });

    assertEquals(sized.knownBytes, GIB);
});

//  Marking a holder gone releases nothing. It is only what the sweep
//  reads to tell a hold left behind from one still waited on.
Deno.test("ledger — a holder marked gone still holds", () => {
    const ledger = createLedger();
    const hold = ledger.addHold({ bytes: GIB, model: "m", requestId: "r1" });

    assertEquals(hold.holders[0].gone, false);

    ledger.markGone(hold.holders[0]);

    assertEquals(hold.holders[0].gone, true);
    assertEquals(ledger.holds().length, 1);
    assertEquals(ledger.holdReleases(), 0);
});

Deno.test("ledger — only holds can be shared", () => {
    const ledger = createLedger();
    const entry = ledger.addJob(job());

    assertEquals(ledger.retainHold(entry.id, "r1", GIB), null);
    assertEquals(ledger.releaseHold(entry.id, { requestId: "r1" }), null);
    assertEquals(ledger.retainHold("ghost", "r1", GIB), null);
    assertEquals(entry.bytes, GIB);
    assertEquals(ledger.findHold("sleep"), null);
});

Deno.test("ledger — a re-registered job keeps its id", () => {
    const ledger = createLedger();
    const entry = ledger.addJob(job({ id: "kept-id" }));

    assertEquals(entry.id, "kept-id");
    assertEquals(ledger.get("kept-id")?.pid, 4242);
});

Deno.test("ledger — entries list oldest first", () => {
    const time = clock();
    const ledger = createLedger(time.now);

    const second = ledger.addJob(job({ id: "b" }));

    time.advance(-500);

    const first = ledger.addJob(job({ id: "a" }));

    assertEquals(ledger.list().map((entry) => entry.id), [
        first.id,
        second.id,
    ]);
});
