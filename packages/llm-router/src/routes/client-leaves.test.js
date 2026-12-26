import { assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes } from "@saxby/core";
import { Hono } from "@hono/hono";
import { createBroker } from "../memory/broker.js";
import { createSizeCache } from "../memory/sizes.js";
import { registerCatchAll } from "./catch-all.js";
import { registerChatRoutes } from "./v1/chat.js";

//  =====================================================================
//  A client that drops its connection in the middle of an answer
//  =====================================================================
//  Both routes that forward a load read `completed`, the promise
//  Deno.serve settles when it is done with a request
//  (memory/gate.js). Deno REJECTS it when the response was not sent
//  in full, and a rejection nobody handles ends the process. So a
//  client that left could stop saxbyd for every other client, and
//  empty the broker's ledger with a job still running.
//
//  A made-up promise would only show what the code does with one. So
//  these run the real routes and the real broker under a real
//  Deno.serve, wired as main.js wires them, with a backend on another
//  port of this machine. The client speaks HTTP/2 with no TLS, which
//  Deno.serve takes on the same port: there, a client that drops its
//  connection makes `completed` reject every time. Over HTTP/1.1 it
//  does so only now and then.

const PINNED = "fixture-pinned:1b";
const LOADS = "fixture-loads:1b";

const CATALOG = {
    [PINNED]: { name: PINNED, max_context: 4096, pinned: true, size_gib: 1 },
    [LOADS]: { name: LOADS, max_context: 4096, pinned: false, size_gib: 1 },
};

const MEMORY = {
    margin_gib: 8,
    wait_timeout_s: 0,
    heartbeat_interval_s: 10,
};

const LOOPBACK = { hostname: "127.0.0.1", port: 0, onListen: () => {} };

const TEN_MINUTES_MS = 10 * 60 * 1000;

const ENDED_SENT = "sent";
const ENDED_NOT_SENT = "not sent";

const ROUTES = [
    {
        name: "chat",
        path: "/v1/chat/completions",
        body: (model) => ({
            model: `saxby/${model}`,
            stream: true,
            messages: [{ role: "user", content: "hello" }],
        }),
    },
    {
        name: "catch-all",
        path: "/api/generate",
        body: (model) => ({ model }),
    },
];

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(isTrue) {
    while (!isTrue()) {
        await sleep(1);
    }
}

//  Deno prints the chat route's cut-off stream itself, as an
//  AbortError, and not through this console. That line in the test
//  output is expected.
async function quietly(fn) {
    const log = console.log;
    const warn = console.warn;

    console.log = () => {};
    console.warn = () => {};

    try {
        return await fn();
    } finally {
        console.log = log;
        console.warn = warn;
    }
}

//  A backend that sends the start of an answer and then nothing, so
//  the client always leaves in the middle of one.
function startBackend() {
    return Deno.serve(LOOPBACK, async (req) => {
        await req.text();

        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
            },
        });

        return new Response(body, {
            headers: { "Content-Type": "text/event-stream" },
        });
    });
}

function startBroker(config) {
    let skewMs = 0;

    const broker = createBroker({
        config,
        probe: null,
        backend: {
            canonicalName: (name) => name,
            fetchResidency: () => Promise.resolve([]),
            fetchRunners: () => Promise.resolve(new Map()),
        },
        upstreamUrl: config.upstream_url,
        isAlive: () => Promise.resolve(true),
        sizes: createSizeCache({}),
        now: () => Date.now() + skewMs,
    });

    return {
        broker,
        advance: (ms) => {
            skewMs += ms;
        },
    };
}

//  The broker as a route that forgot to free its hold would leave it:
//  everything is the broker's own but the release, which is lost.
function forgetReleases(broker) {
    return {
        ...broker,
        trackLoad: (model, context) => {
            const hold = broker.trackLoad(model, context);

            return { release: () => {}, watch: hold.watch };
        },
    };
}

//  saxbyd's routes under Deno.serve. `ends` lists how the server said
//  each request ended.
//
//  To handle a promise is what keeps its rejection from ending the
//  process, so the test must not handle the one the routes are given.
//  It listens to the server's own promise, and hands the routes one
//  that settles with it and that nobody else touches.
function startSaxbyd(config, broker) {
    const app = new Hono();
    const ends = [];

    app.use("*", async (c, next) => {
        c.set("config", config);
        c.set("log", null);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(app);
    registerCatchAll(app);

    const server = Deno.serve(LOOPBACK, (req, info) => {
        info.completed.then(
            () => ends.push(ENDED_SENT),
            () => ends.push(ENDED_NOT_SENT),
        );

        const completed = info.completed.then(() => {});

        return app.fetch(req, { completed });
    });

    return { server, ends };
}

//  Asks for a model, reads the first piece of the answer, and drops
//  the connection.
async function askAndLeave(server, route, model) {
    const client = Deno.createHttpClient({ http1: false, http2: true });
    const leave = new AbortController();
    const url = `http://127.0.0.1:${server.addr.port}${route.path}`;

    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body(model)),
        signal: leave.signal,
        client,
    });

    const reader = res.body.getReader();
    const first = await reader.read();

    leave.abort();
    await reader.read().catch(() => {});
    client.close();

    return new TextDecoder().decode(first.value);
}

//  Collects the rejections nobody handled, and keeps them from ending
//  the test run the way they would end saxbyd.
function catchUnhandled() {
    const unhandled = [];

    function onUnhandled(event) {
        event.preventDefault();
        unhandled.push(String(event.reason));
    }

    globalThis.addEventListener("unhandledrejection", onUnhandled);

    return {
        unhandled,
        stop: () => {
            globalThis.removeEventListener("unhandledrejection", onUnhandled);
        },
    };
}

async function leaveMidAnswer(route, model, options = {}) {
    const backend = startBackend();

    const config = {
        upstream_url: `http://127.0.0.1:${backend.addr.port}`,
        catalog: CATALOG,
        personas: {},
        client_names: {},
        memory: MEMORY,
    };

    const { broker, advance } = startBroker(config);
    const forRoutes = options.forgetful ? forgetReleases(broker) : broker;
    const { server, ends } = startSaxbyd(config, forRoutes);
    const { unhandled, stop } = catchUnhandled();

    try {
        const first = await quietly(async () => {
            const text = await askAndLeave(server, route, model);

            await until(() => ends.length > 0);

            //  An unhandled rejection is reported a turn later.
            await sleep(10);

            return text;
        });

        assertStringIncludes(first, "data: 1");

        //  Without this the test would pass for the wrong reason on a
        //  Deno that resolves the promise here.
        assertEquals(ends, [ENDED_NOT_SENT]);

        return { broker, advance, unhandled };
    } finally {
        stop();
        await server.shutdown();
        await backend.shutdown();
    }
}

for (const route of ROUTES) {
    //  A pinned model takes no hold, so the broker, which handles the
    //  promise of every hold it is shown, never sees this one.
    const pinned = `${route.name} — a client that leaves can't stop saxbyd`;

    Deno.test(pinned, async () => {
        const { broker, unhandled } = await leaveMidAnswer(route, PINNED);

        assertEquals(unhandled, []);
        assertEquals((await broker.snapshot()).holds, []);
    });

    //  A rejected `completed` means the request is over, the same as a
    //  resolved one. A hold no route freed must not wait forever on a
    //  client that left.
    const lost = `${route.name} — a hold left by a lost client is collected`;

    Deno.test(lost, async () => {
        const { broker, advance, unhandled } = await leaveMidAnswer(
            route,
            LOADS,
            { forgetful: true },
        );

        const { holds, budget } = await broker.snapshot();

        assertEquals(unhandled, []);
        assertEquals(holds.length, 1);
        assertEquals(holds[0].holders[0].gone, true);
        assertEquals(budget.reservedBytes, gibToBytes(1));

        advance(TEN_MINUTES_MS);
        await broker.sweep();

        assertEquals((await broker.snapshot()).holds, []);
    });
}
