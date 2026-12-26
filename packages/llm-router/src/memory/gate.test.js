import { assertEquals, assertStringIncludes } from "@std/assert";
import {
    admitLoad,
    createLoadHold,
    OUTCOME_ABANDONED,
    OUTCOME_ADMITTED,
    OUTCOME_REFUSED,
} from "./gate.js";

//  =====================================================================
//  The gate between a route and the broker
//  =====================================================================
//  The broker's decisions are tested in broker.test.js. These pin what
//  the routes share: each answer maps to one outcome, a refusal
//  carries the body every route sends, and a hold releases once.

function fakeBroker(verdict) {
    const calls = [];

    const broker = {
        gateLoad: (model, context) => {
            calls.push({ model, context });

            return Promise.resolve(verdict);
        },
    };

    return { broker, calls };
}

Deno.test("gate — an admitted load carries its hold", async () => {
    const hold = { release: () => {} };
    const { broker, calls } = fakeBroker({ admitted: true, hold });

    const gate = await admitLoad(broker, "voxtral:32k", {
        requestId: "req_1",
    });

    assertEquals(gate.outcome, OUTCOME_ADMITTED);
    assertEquals(gate.hold, hold);
    assertEquals(calls[0].model, "voxtral:32k");
    assertEquals(calls[0].context.requestId, "req_1");
});

Deno.test("gate — a load admitted with no hold says so", async () => {
    const { broker } = fakeBroker({ admitted: true, hold: null });

    const gate = await admitLoad(broker, "voxtral:32k", {
        requestId: "req_1",
    });

    assertEquals(gate.outcome, OUTCOME_ADMITTED);
    assertEquals(gate.hold, null);
});

Deno.test("gate — a refusal carries the reason and the body", async () => {
    const { broker } = fakeBroker({
        admitted: false,
        code: "memory_unavailable",
        reason: "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free",
    });

    const gate = await admitLoad(broker, "voxtral:32k", {
        requestId: "req_1",
    });

    assertEquals(gate.outcome, OUTCOME_REFUSED);
    assertEquals(gate.reason, "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free");
    assertEquals(gate.body.error.code, "memory_unavailable");
    assertEquals(gate.body.error.type, "server_error");
    assertStringIncludes(gate.body.error.message, "running job");
    assertStringIncludes(gate.body.error.message, "needs 10.0 GiB");
});

Deno.test("gate — a client that left is abandoned, not refused", async () => {
    const { broker } = fakeBroker({ admitted: false, code: "abandoned" });

    const gate = await admitLoad(broker, "voxtral:32k", {
        requestId: "req_1",
    });

    assertEquals(gate.outcome, OUTCOME_ABANDONED);
});

Deno.test("hold — releases once, however often it is asked", () => {
    let released = 0;
    const hold = createLoadHold();

    hold.take({ release: () => released++ });

    hold.release();
    hold.release();
    hold.release();

    assertEquals(released, 1);
});

Deno.test("hold — an empty hold releases nothing", () => {
    const hold = createLoadHold();

    hold.release();

    hold.take(null);
    hold.release();
});

//  The broker's sweep collects only a hold whose request is over, and
//  it knows a request is over from the promise the route was handed.
//  Every hold a request takes must be shown it, the gate's and the
//  fast path's alike.
Deno.test("hold — each hold taken is shown the request's end", () => {
    const ended = Promise.resolve();
    const shown = [];
    const hold = createLoadHold(ended);

    function handle() {
        return {
            release: () => {},
            watch: (promise) => shown.push(promise),
        };
    }

    hold.take(null);

    assertEquals(shown, []);
    assertEquals(hold.taken(), false);

    hold.take(handle());

    assertEquals(shown.length, 1);
    assertEquals(shown[0], ended);
    assertEquals(hold.taken(), true);
});

//  With no server there is no such promise: a test that calls the
//  route by hand, or a caller that has none. The hold is kept and
//  released as before, and the broker never takes it for left behind.
Deno.test("hold — with no end to show, a hold is only kept", () => {
    let released = 0;
    let shown = 0;
    const hold = createLoadHold();

    hold.take({ release: () => released++, watch: () => shown++ });
    hold.release();

    assertEquals(shown, 0);
    assertEquals(released, 1);
});

//  Deno rejects `completed` when a response was not sent, and a
//  rejection nobody handles ends the process. The broker handles it
//  for a hold it is shown. A request for a pinned model takes none,
//  so nothing but this file is left to. Deno's test runner fails on
//  an unhandled rejection, which is the whole of this test. The same
//  under a real server is in routes/client-leaves.test.js.
Deno.test("hold — an end that fails is handled with no hold", async () => {
    const hold = createLoadHold(Promise.reject(new Error("not sent")));

    hold.take(null);

    //  An unhandled rejection is reported a turn later.
    await new Promise((resolve) => setTimeout(resolve, 0));

    assertEquals(hold.taken(), false);
});
