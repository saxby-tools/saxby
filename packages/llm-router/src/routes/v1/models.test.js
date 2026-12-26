import { assertEquals } from "@std/assert";
import { Hono } from "@hono/hono";
import { registerModelsRoutes } from "./models.js";

//  =====================================================================
//  The model list
//  =====================================================================
//  Served by Hono in memory, against a fixture catalog. /v1/models is
//  what a client's model picker reads, and /v1/models/<name> is how
//  some clients check a name before they use it. The name is the
//  caller's, so the catalog has to be asked for it as an own key.

const CONFIG = {
    catalog: {
        "plain-model": { name: "plain-model", max_context: 32768 },
        "voxtral:32k": { name: "voxtral:32k", max_context: 32768 },
    },
};

function app() {
    const server = new Hono();

    server.use("*", async (c, next) => {
        c.set("config", CONFIG);
        await next();
    });

    registerModelsRoutes(server);

    return server;
}

async function get(path) {
    const res = await app().request(path);

    return { status: res.status, answer: await res.json() };
}

Deno.test("models — the list is saxby and each catalog model", async () => {
    const got = await get("/v1/models");

    assertEquals(got.status, 200);
    assertEquals(got.answer.object, "list");
    assertEquals(got.answer.data.map((model) => model.id), [
        "saxby",
        "saxby/plain-model",
        "saxby/voxtral:32k",
    ]);
});

Deno.test("models — a name is read as the chat route reads it", async () => {
    const cases = {
        "/v1/models/saxby": "saxby",
        "/v1/models/saxby/plain-model": "saxby/plain-model",
        "/v1/models/plain-model": "saxby/plain-model",
        "/v1/models/saxby/voxtral:32k": "saxby/voxtral:32k",
    };

    for (const [path, id] of Object.entries(cases)) {
        const got = await get(path);

        assertEquals(got.status, 200, path);
        assertEquals(got.answer.id, id, path);
        assertEquals(got.answer.object, "model", path);
    }
});

Deno.test("models — a model the catalog does not hold is a 404", async () => {
    for (const name of ["missing-model", "saxby/missing-model"]) {
        const got = await get(`/v1/models/${name}`);

        assertEquals(got.status, 404, name);
        assertEquals(
            got.answer.error.message,
            "Model 'missing-model' not found",
            name,
        );
    }
});

//  Every object inherits these names. Read as plain properties of the
//  catalog they are all there, and each was a 200 for a model that
//  does not exist.
Deno.test("models — a name every object inherits is a 404 too", async () => {
    const inherited = [
        "constructor",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "__proto__",
    ];

    for (const name of inherited) {
        for (const path of [`/v1/models/${name}`, `/v1/models/saxby/${name}`]) {
            const got = await get(path);

            assertEquals(got.status, 404, path);
            assertEquals(
                got.answer.error.message,
                `Model '${name}' not found`,
                path,
            );
        }
    }
});
