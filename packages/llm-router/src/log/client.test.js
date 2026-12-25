import { assert, assertEquals, assertThrows } from "@std/assert";
import { validateConfig } from "@saxby/core";
import { createPromptHasher, identifyClient } from "./client.js";

function identify(headers, config = {}) {
    const lower = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );

    return identifyClient((name) => lower[name.toLowerCase()], config);
}

const AIOHTTP = "Python/3.11 aiohttp/3.13.5";

Deno.test("client — Open WebUI's user headers name the app", () => {
    const found = identify({
        "User-Agent": AIOHTTP,
        "X-OpenWebUI-User-Id": "u1",
    });

    assertEquals(found.id, "open-webui");
    assertEquals(found.source, "app_header");
});

Deno.test("client — Open WebUI's JWT mode names the app too", () => {
    const found = identify({
        "User-Agent": AIOHTTP,
        "X-OpenWebUI-User-Jwt": "a.b.c",
    });

    assertEquals(found.id, "open-webui");
});

Deno.test("client — X-Title names the client, lowercased", () => {
    const found = identify({
        "User-Agent": "OpenAI/JS 7.20.0",
        "X-Title": "OpenClaw",
    });

    assertEquals(found.signature, "openclaw");
    assertEquals(found.source, "app_header");
    assertEquals(found.userAgent, "OpenAI/JS 7.20.0");
});

Deno.test("client — a title is reduced to a signature's shape", () => {
    const found = identify({
        "User-Agent": "OpenAI/JS 7.20.0",
        "X-Title": "  My Agent (dev) ",
    });

    assertEquals(found.signature, "my-agent-dev");
});

Deno.test("client — a blank X-Title is no name, User-Agent applies", () => {
    const found = identify({
        "User-Agent": "OpenAI/JS 7.20.0",
        "X-Title": "   ",
    });

    assertEquals(found.signature, "openai");
    assertEquals(found.source, "user_agent");
});

Deno.test("client — client_names keys on the X-Title signature", () => {
    const found = identify(
        { "User-Agent": "OpenAI/JS 7.20.0", "X-Title": "OpenClaw" },
        { client_names: { openclaw: "OpenClaw" } },
    );

    assertEquals(found.id, "OpenClaw");
});

Deno.test("client — X-Title beats Open WebUI's presence headers", () => {
    const found = identify({
        "User-Agent": AIOHTTP,
        "X-OpenWebUI-User-Id": "u1",
        "X-Title": "My Pipeline",
    });

    assertEquals(found.signature, "my-pipeline");
});

Deno.test("client — without app headers, the User-Agent decides", () => {
    const found = identify({ "User-Agent": "OpenAI/JS 7.20.0" });

    assertEquals(found.id, "openai");
    assertEquals(found.source, "user_agent");
});

Deno.test("client — client_names renames a signature", () => {
    const found = identify(
        { "User-Agent": "OpenAI/JS 7.20.0" },
        { client_names: { openai: "openclaw" } },
    );

    assertEquals(found.id, "openclaw");
    assertEquals(found.signature, "openai");
});

//  ---------------------------------------------------------------------
//  Names every object answers to
//  ---------------------------------------------------------------------
//  A signature comes from a header, and `client_names` is a plain
//  object. Read as a plain property, `constructor` finds the function
//  every object inherits, the client id becomes that function, and
//  the decision log cannot bind it: the whole batch holding the row
//  was dropped, other clients' rows with it.

Deno.test("client — a User-Agent named for a built-in keeps its name", () => {
    const found = identify(
        { "User-Agent": "constructor/1.0" },
        { client_names: {} },
    );

    assertEquals(found.signature, "constructor");
    assertEquals(found.id, "constructor");
});

Deno.test("client — an X-Title named for a built-in keeps its name", () => {
    const found = identify(
        { "User-Agent": "OpenAI/JS 7.20.0", "X-Title": "Constructor" },
        { client_names: {} },
    );

    assertEquals(found.signature, "constructor");
    assertEquals(found.id, "constructor");
});

Deno.test("client — every id is text, whatever the headers say", () => {
    const names = ["constructor", "__proto__", "prototype", "valueof"];

    for (const name of names) {
        const byAgent = identify({ "User-Agent": `${name}/1.0` }, {});
        const byTitle = identify({ "X-Title": name }, { client_names: {} });

        assertEquals(typeof byAgent.id, "string", name);
        assertEquals(typeof byTitle.id, "string", name);
    }
});

//  ---------------------------------------------------------------------
//  The config takes every signature as a key
//  ---------------------------------------------------------------------
//  client_routes and client_defaults are keyed by signature, and the
//  config's check on a key lives in core, away from the patterns here
//  that make one. These hold the two together: whatever a header gives
//  must be a key the config accepts, or that client can have no route.

function routeFor(signature) {
    return {
        global_default_model: "model-a",
        catalog: { "model-a": { name: "model-a", max_context: 4096 } },
        personas: {},
        client_routes: { [signature]: "model-a" },
    };
}

const HEADER_SETS = [
    { "User-Agent": "OpenClaw/2026.6.11 (darwin)" },
    { "User-Agent": "python-httpx/0.27.0" },
    { "User-Agent": "node" },
    { "User-Agent": "x-/1.0" },
    { "User-Agent": "Go_http.client-/2" },
    { "User-Agent": "1password/8" },
    { "User-Agent": "" },
    { "X-Title": "3D Studio" },
    { "X-Title": "7zip" },
    { "X-Title": "_internal" },
    { "X-Title": ".hidden" },
    { "X-Title": "--My Agent (dev)--" },
    { "X-Title": "9" },
    { "X-Title": "Café Ünïcode" },
    { "X-OpenWebUI-User-Id": "u1" },
    { "Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop" },
    { "Origin": "moz-extension://1b2c3d4e-0000-4000-8000-123456789abc" },
];

Deno.test("client — every signature is a key the config accepts", () => {
    for (const headers of HEADER_SETS) {
        const found = identify(headers);
        const parsed = validateConfig(routeFor(found.signature));

        assertEquals(
            Object.keys(parsed.client_routes),
            [found.signature],
            JSON.stringify(headers),
        );
    }
});

//  The one signature a client can have and the config cannot key on:
//  the validator leaves the name out of every map, so the config
//  refuses it and says so.
Deno.test("client — a signature of `constructor` can have no route", () => {
    const found = identify({ "User-Agent": "constructor/1.0" });

    const error = assertThrows(() => validateConfig(routeFor(found.signature)));

    assert(error.message.includes("client_routes.constructor"));
});

//  RFC 4231, test case 2: HMAC-SHA-256 with a short key.
const CHROME =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/142.0";

Deno.test("client — a browser extension is named by its origin", () => {
    const found = identify({
        "User-Agent": CHROME,
        "Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    });

    assertEquals(found.signature, "ext-abcdefghijklmnopabcdefghijklmnop");
    assertEquals(found.source, "origin");
    assertEquals(found.userAgent, CHROME);
});

Deno.test("client — a Firefox extension id keeps a legal signature", () => {
    const found = identify({
        "User-Agent": CHROME,
        "Origin": "moz-extension://1b2c3d4e-0000-4000-8000-123456789abc",
    });

    assertEquals(
        found.signature,
        "ext-1b2c3d4e-0000-4000-8000-123456789abc",
    );
});

Deno.test("client — an extension's origin beats its X-Title", () => {
    const found = identify({
        "User-Agent": CHROME,
        "Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "X-Title": "Grammar Check",
    });

    assertEquals(found.signature, "ext-abcdefghijklmnopabcdefghijklmnop");
    assertEquals(found.source, "origin");
});

Deno.test("client — client_names renames an extension", () => {
    const found = identify(
        {
            "User-Agent": CHROME,
            "Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        },
        {
            client_names: {
                "ext-abcdefghijklmnopabcdefghijklmnop": "grammar-check",
            },
        },
    );

    assertEquals(found.id, "grammar-check");
});

Deno.test("client — a web page's origin names nothing", () => {
    const found = identify({
        "User-Agent": CHROME,
        "Origin": "https://example.com",
    });

    assertEquals(found.signature, "mozilla");
    assertEquals(found.source, "user_agent");
});

Deno.test("hash — matches the published HMAC-SHA-256 vector", async () => {
    const hash = await createPromptHasher(new TextEncoder().encode("Jefe"));

    assertEquals(
        await hash("what do ya want for nothing?"),
        "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
});

Deno.test("hash — an empty or missing prompt still hashes", async () => {
    const hash = await createPromptHasher(new Uint8Array(32));

    assertEquals(await hash(""), await hash(null));
});
