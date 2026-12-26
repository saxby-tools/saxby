import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { observeResponse } from "./stream.js";

const encoder = new TextEncoder();

const USAGE_FRAME = 'data: {"usage":{"prompt_tokens":12,' +
    '"completion_tokens":3}}\n\n';

function sseBody(frames) {
    return new ReadableStream({
        start(controller) {
            for (const frame of frames) {
                controller.enqueue(encoder.encode(frame));
            }

            controller.close();
        },
    });
}

//  Records which handlers fired, in order.
function recorder() {
    const calls = [];

    return {
        calls,
        handlers: {
            onFirstByte: () => calls.push("firstByte"),
            onUsage: (usage) => calls.push(`usage:${usage.promptTokens}`),
            onEnd: () => calls.push("end"),
            onCancel: () => calls.push("cancel"),
        },
    };
}

async function drain(stream) {
    const reader = stream.getReader();

    while (!(await reader.read()).done) {
        //  Read to the end.
    }
}

Deno.test("stream — a finished stream ends, never cancels", async () => {
    const { calls, handlers } = recorder();
    const body = sseBody(['data: {"choices":[]}\n\n', USAGE_FRAME]);

    await drain(observeResponse(body, handlers));

    assertEquals(calls, ["firstByte", "usage:12", "end"]);
});

Deno.test("stream — a client leaving mid-stream cancels", async () => {
    const { calls, handlers } = recorder();

    //  An upstream that never ends, like a model still generating.
    const body = new ReadableStream({
        pull(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[]}\n\n'));
        },
    });

    const reader = observeResponse(body, handlers).getReader();

    await reader.read();
    await reader.cancel("client disconnected");

    assertEquals(calls.includes("cancel"), true);
    assertEquals(calls.includes("end"), false);
});

Deno.test("stream — an upstream failing mid-stream cancels", async () => {
    const { calls, handlers } = recorder();

    let sent = false;

    const body = new ReadableStream({
        pull(controller) {
            if (!sent) {
                sent = true;
                controller.enqueue(encoder.encode('data: {"choices":[]}\n'));
                return;
            }

            controller.error(new Error("upstream reset"));
        },
    });

    const reader = observeResponse(body, handlers).getReader();

    await reader.read();
    await reader.read().catch(() => {});

    assertEquals(calls.includes("cancel"), true);
    assertEquals(calls.includes("end"), false);
});

//  =====================================================================
//  Token counts
//  =====================================================================
//  A backend's usage block is read as it came, and nothing says its
//  counts are whole numbers. The decision log keeps them in INTEGER
//  columns of a STRICT table, written by the same update that closes
//  the row. A count SQLite refuses takes that whole update with it:
//  the outcome and the timing are lost, and the row reads as a request
//  that never finished. So a count is passed on only when it is a
//  whole number, zero or more. Anything else is not recorded.

//  One SSE frame with the usage block written out as JSON text, since
//  JSON.stringify cannot write every number a backend can send.
function usageFrame(promptTokens, completionTokens) {
    return `data: {"usage":{"prompt_tokens":${promptTokens},` +
        `"completion_tokens":${completionTokens}}}\n\n`;
}

//  What the observer hands to onUsage for a body, and which of onEnd
//  and onCancel followed.
async function observe(body) {
    const seen = { usage: null, ended: false, cancelled: false };

    const observed = observeResponse(body, {
        onUsage: (usage) => {
            seen.usage = usage;
        },
        onEnd: () => {
            seen.ended = true;
        },
        onCancel: () => {
            seen.cancelled = true;
        },
    });

    await drain(observed);

    return seen;
}

//  The decision log's closing update in small: the outcome and both
//  counts in one statement, on a STRICT table with the column types
//  the log gives them (log/schema.js). SQLite refuses the statement
//  whole, so a refused count would throw here.
function closeRowWith(usage) {
    const db = new DatabaseSync(":memory:");

    db.exec(`
        CREATE TABLE decision_log (
            outcome           TEXT,
            prompt_tokens     INTEGER,
            completion_tokens INTEGER
        ) STRICT
    `);

    db.exec("INSERT INTO decision_log DEFAULT VALUES");

    try {
        db.prepare(`
            UPDATE decision_log SET
                outcome           = ?,
                prompt_tokens     = ?,
                completion_tokens = ?
        `).run("completed", usage.promptTokens, usage.completionTokens);

        return { ...db.prepare("SELECT * FROM decision_log").get() };
    } finally {
        db.close();
    }
}

//  JSON text for a count that is not one. The first six are numbers
//  to JSON: a fraction, a negative, two too large to be a count, one
//  past what a double holds exactly, and one that parses to Infinity.
const NOT_COUNTS = [
    "12.5",
    "-3",
    "1e300",
    "9007199254740992",
    "1e999",
    "-0.5",
    '"12"',
    '"many"',
    '""',
    "true",
    "null",
    "{}",
    "[12]",
];

Deno.test("usage — whole numbers are passed on as they came", async () => {
    const cases = [
        ["12", "3", 12, 3],
        ["0", "0", 0, 0],
        ["12.0", "3e2", 12, 300],
        ["9007199254740991", "1", Number.MAX_SAFE_INTEGER, 1],
    ];

    for (const [prompt, completion, promptTokens, completionTokens] of cases) {
        const seen = await observe(sseBody([usageFrame(prompt, completion)]));

        assertEquals(seen.usage, { promptTokens, completionTokens }, prompt);
    }
});

Deno.test("usage — what is not a whole number is not recorded", async () => {
    for (const text of NOT_COUNTS) {
        const asPrompt = await observe(sseBody([usageFrame(text, "3")]));
        const asCompletion = await observe(sseBody([usageFrame("12", text)]));

        //  The other count is a real one, and is kept.
        assertEquals(
            asPrompt.usage,
            { promptTokens: null, completionTokens: 3 },
            text,
        );
        assertEquals(
            asCompletion.usage,
            { promptTokens: 12, completionTokens: null },
            text,
        );
    }
});

Deno.test("usage — whatever is reported, the log row can close", async () => {
    for (const text of NOT_COUNTS) {
        const seen = await observe(sseBody([usageFrame(text, text)]));

        assertEquals(seen.ended, true, text);
        assertEquals(seen.cancelled, false, text);

        assertEquals(
            closeRowWith(seen.usage),
            {
                outcome: "completed",
                prompt_tokens: null,
                completion_tokens: null,
            },
            text,
        );
    }
});

Deno.test("usage — a real count beside a bad one is stored", async () => {
    const seen = await observe(sseBody([usageFrame("12.5", "3")]));

    assertEquals(closeRowWith(seen.usage), {
        outcome: "completed",
        prompt_tokens: null,
        completion_tokens: 3,
    });
});

Deno.test("usage — a non-streaming body gets the same rule", async () => {
    const body = sseBody([
        '{"choices":[],"usage":{"prompt_tokens":"many",',
        '"completion_tokens":7}}',
    ]);

    const seen = await observe(body);

    assertEquals(seen.usage, { promptTokens: null, completionTokens: 7 });
    assertEquals(seen.ended, true);
});

Deno.test("usage — a block that is no object gives no counts", async () => {
    for (const usage of ['"none"', "7", "true", "[]"]) {
        const seen = await observe(sseBody([`data: {"usage":${usage}}\n\n`]));

        assertEquals(
            seen.usage,
            { promptTokens: null, completionTokens: null },
            usage,
        );
        assertEquals(seen.ended, true, usage);
    }
});
