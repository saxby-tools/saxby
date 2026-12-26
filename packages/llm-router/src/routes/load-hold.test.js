import { assertEquals } from "@std/assert";
import { Hono } from "@hono/hono";
import { registerCatchAll } from "./catch-all.js";
import { registerChatRoutes } from "./v1/chat.js";

//  =====================================================================
//  A load hold across a request's life, in both routes
//  =====================================================================
//  The broker counts a load it has forwarded until the backend lists
//  the model (memory/broker.js). These pin what each route that
//  forwards a load owes that count:
//
//    - the hold is shown the request's end, the `completed` promise
//      Deno.serve hands a handler and Hono passes on as `c.env`. The
//      broker's sweep collects only a hold whose request is over, and
//      this is how it knows. Without it a hold some path forgot to
//      release would stay until saxbyd stops.
//    - the hold is freed at the response's first byte, however long
//      the response then runs.
//    - the hold is freed when the client leaves before the backend
//      has answered.
//    - showing the hold the request's end costs no await. With no job
//      held, the job check and the load note still share one turn of
//      the event loop, so no job can be admitted between them
//      (routes/v1/chat.js says why).
//
//  The broker is faked. Its own rules are in memory/broker.test.js.

const CONFIG = {
    upstream_url: "http://ollama.test",
    catalog: { "voxtral:32k": { name: "voxtral:32k", max_context: 32768 } },
    personas: {},
    client_names: {},
};

const CHAT_PATH = "/v1/chat/completions";

const CHAT_BODY = {
    model: "saxby/voxtral:32k",
    messages: [{ role: "user", content: "hello" }],
};

const CATCH_ALL_PATH = "/api/generate";
const CATCH_ALL_BODY = { model: "voxtral:32k" };

const ROUTES = [
    { name: "chat", path: CHAT_PATH, body: CHAT_BODY },
    { name: "catch-all", path: CATCH_ALL_PATH, body: CATCH_ALL_BODY },
];

function fakeBroker(options = {}) {
    const calls = { watched: [], released: 0 };

    function handle() {
        return {
            release: () => calls.released++,
            watch: (ended) => calls.watched.push(ended),
        };
    }

    const broker = {
        hasJobs: () => options.hasJobs ?? false,
        gateLoad: () => Promise.resolve({ admitted: true, hold: handle() }),
        trackLoad: () => handle(),
    };

    return { broker, calls };
}

function app(broker) {
    const server = new Hono();

    server.use("*", async (c, next) => {
        c.set("config", CONFIG);
        c.set("log", null);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);
    registerCatchAll(server);

    return server;
}

//  `env` is what Deno.serve would hand the handler as its info.
function post(server, route, env, signal) {
    return server.request(route.path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
        signal,
    }, env);
}

function stubFetch(answer) {
    const original = globalThis.fetch;

    globalThis.fetch = answer;

    return () => {
        globalThis.fetch = original;
    };
}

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

//  A broker that queues a microtask when it is asked whether a job is
//  held. Anything awaited before the load is noted, or before the
//  hold is shown the request's end, lets that microtask run first.
function turnBroker() {
    const seen = { noted: [], shown: [] };

    let sameTurn = false;

    const broker = {
        hasJobs: () => {
            sameTurn = true;

            queueMicrotask(() => {
                sameTurn = false;
            });

            return false;
        },
        trackLoad: () => {
            seen.noted.push(sameTurn);

            return {
                release: () => {},
                watch: () => seen.shown.push(sameTurn),
            };
        },
    };

    return { broker, seen };
}

//  A backend whose answer the test writes a piece at a time.
function slowAnswer() {
    let feed = null;

    const body = new ReadableStream({
        start(controller) {
            feed = controller;
        },
    });

    return {
        response: new Response(body),
        send: (text) => feed.enqueue(new TextEncoder().encode(text)),
        end: () => feed.close(),
    };
}

for (const route of ROUTES) {
    for (const hasJobs of [false, true]) {
        const hold = hasJobs ? "the gate's hold" : "the fast path's hold";
        const shown = `${route.name} — ${hold} is shown the request's end`;

        Deno.test(shown, async () => {
            const restore = stubFetch(() =>
                Promise.resolve(Response.json({ choices: [] }))
            );

            const { broker, calls } = fakeBroker({ hasJobs });
            const completed = new Promise(() => {});

            try {
                const res = await quietly(() =>
                    post(app(broker), route, { completed })
                );

                await res.text();

                assertEquals(res.status, 200);
                assertEquals(calls.watched.length, 1);
                assertEquals(calls.watched[0], completed);
            } finally {
                restore();
            }
        });
    }

    const turn = `${route.name} — the job check and the note share a turn`;

    Deno.test(turn, async () => {
        const restore = stubFetch(() =>
            Promise.resolve(Response.json({ choices: [] }))
        );

        const { broker, seen } = turnBroker();
        const completed = new Promise(() => {});

        try {
            const res = await quietly(() =>
                post(app(broker), route, { completed })
            );

            await res.text();

            assertEquals(res.status, 200);
            assertEquals(seen.noted, [true]);
            assertEquals(seen.shown, [true]);
        } finally {
            restore();
        }
    });

    //  A response that streams for an hour must not keep the hold: once
    //  the first byte is back the backend lists the model, and its size
    //  counts as loaded.
    const freed = `${route.name} — the first byte frees the hold`;

    Deno.test(freed, async () => {
        const answer = slowAnswer();
        const restore = stubFetch(() => Promise.resolve(answer.response));
        const { broker, calls } = fakeBroker();

        try {
            const res = await quietly(() => post(app(broker), route));
            const reader = res.body.getReader();

            assertEquals(calls.released, 0);

            answer.send("first");
            await reader.read();

            assertEquals(calls.released, 1);

            answer.send("second");
            await reader.read();

            answer.end();
            await reader.read();

            assertEquals(calls.released, 1);
        } finally {
            restore();
        }
    });
}

//  The chat route hands the client's signal to its upstream call, so a
//  client that leaves ends that call, and the hold with it. The
//  catch-all's upstream call goes on until the backend answers, and
//  its hold goes on with it.
Deno.test("chat — a client that leaves early frees its hold", async () => {
    let asked = 0;

    const restore = stubFetch((_url, init) => {
        asked++;

        return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
                reject(new DOMException("The client left", "AbortError"));
            });
        });
    });

    const { broker, calls } = fakeBroker();
    const client = new AbortController();

    try {
        const pending = quietly(() =>
            post(app(broker), ROUTES[0], undefined, client.signal)
        );

        //  Long enough for the request to reach the backend and wait.
        while (asked === 0) {
            await new Promise((resolve) => setTimeout(resolve, 1));
        }

        assertEquals(calls.released, 0);

        client.abort();

        const res = await pending;

        assertEquals(res.status, 499);
        assertEquals(calls.released, 1);
    } finally {
        restore();
    }
});
