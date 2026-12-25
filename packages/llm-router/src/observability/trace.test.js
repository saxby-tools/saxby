import { assertEquals, assertMatch } from "@std/assert";
import { initTracing, startTrace } from "./trace.js";

//  =====================================================================
//  The request id
//  =====================================================================
//  The id is stored on the request's decision_log row and on its
//  memory_events rows, and it is the join between them. At 16 bits,
//  five thousand ids could not all differ: about 190 pairs would
//  match. At 64 bits they always do.

const REQUEST_ID = /^req_[0-9a-f]{16}$/;
const MANY_IDS = 5000;

Deno.test("trace — a request id is req_ and 16 hex characters", () => {
    assertMatch(startTrace("chat").id, REQUEST_ID);
});

Deno.test("trace — five thousand request ids are all different", () => {
    const ids = new Set();

    for (let i = 0; i < MANY_IDS; i++) {
        ids.add(startTrace("chat").id);
    }

    assertEquals(ids.size, MANY_IDS);
});

//  =====================================================================
//  The AUDIO line
//  =====================================================================
//  The level is module state, and `deno test` gives each test file its
//  own copy, so turning verbose on here changes no other file. One
//  test holds both levels, in order, because nothing here can turn
//  verbose off again: with no flag initTracing reads the environment,
//  which the test task does not allow.

const AUDIO_LINE = /^\[req_[0-9a-f]{16}\] AUDIO {3}moved first messages=2$/;

function printedBy(fn) {
    const original = console.log;
    const lines = [];

    console.log = (line) => lines.push(line);

    try {
        fn();
    } finally {
        console.log = original;
    }

    return lines;
}

Deno.test("trace — a reorder is printed when verbose, as a count", () => {
    const quiet = printedBy(() => startTrace("chat").audio(2));

    assertEquals(quiet, []);

    initTracing(["--verbose"]);

    const verbose = printedBy(() => startTrace("chat").audio(2));

    assertEquals(verbose.length, 1);
    assertMatch(verbose[0], AUDIO_LINE);
});
