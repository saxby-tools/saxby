import { assert, assertEquals, assertThrows } from "@std/assert";
import {
    describeCatalogEmbedders,
    describeDeadClientNames,
    hostTimeZone,
    validateConfig,
} from "./schema.js";

function config(overrides = {}) {
    return {
        global_default_model: "model-a",
        catalog: { "model-a": { name: "model-a", max_context: 4096 } },
        personas: {},
        ...overrides,
    };
}

function messageFor(raw) {
    const error = assertThrows(() => validateConfig(raw));

    return error.message;
}

Deno.test("config — a valid config passes", () => {
    validateConfig(config());
});

Deno.test("config — a misspelled field is named plainly", () => {
    const message = messageFor(config({ listen_prot: 11435 }));

    assert(message.includes("unknown field 'listen_prot'"));
    assert(!message.includes("Expected never"));
});

Deno.test("config — every problem is listed, with its path", () => {
    const message = messageFor(config({
        listen_port: 80,
        catalog: { "model-a": { name: "model-a" } },
    }));

    assert(message.includes("listen_port: Port must be > 1023"));
    assert(message.includes("catalog.model-a.max_context"));
});

Deno.test("config — a model missing from the catalog is named", () => {
    const message = messageFor(config({ global_default_model: "ghost" }));

    assert(message.includes("global_default_model 'ghost'"));
});

//  =====================================================================
//  Names the validator leaves out
//  =====================================================================
//  The validator drops a key named `constructor`, `prototype` or
//  `__proto__` from every map, as a guard of its own. The entry then
//  passed validation and was gone from the config, with nothing said:
//  a client route that routed nothing, a persona no /command reached.

//  A map as the config parser builds it, where `__proto__` is a key
//  like any other. An object literal would set the prototype instead.
function mapWith(key, value) {
    return JSON.parse(`{ ${JSON.stringify(key)}: ${JSON.stringify(value)} }`);
}

const RESERVED = ["constructor", "prototype", "__proto__"];

Deno.test("config — a reserved name is refused, never dropped", () => {
    const model = { name: "model-b", max_context: 4096 };
    const profile = { model: "embed-model", dim: 3, threshold: 0.6 };

    for (const key of RESERVED) {
        const cases = [
            ["catalog", {
                catalog: { ...mapWith(key, model), "model-a": model },
            }],
            ["personas", {
                personas: mapWith(key, { default_model: "model-a" }),
            }],
            ["client_names", { client_names: mapWith(key, "friendly") }],
            ["client_routes", { client_routes: mapWith(key, "model-a") }],
            [
                "client_defaults",
                { client_defaults: mapWith(key, { reasoning_effort: "none" }) },
            ],
            [
                "semantic.profiles",
                {
                    semantic: {
                        active: "real",
                        profiles: { ...mapWith(key, profile), real: profile },
                    },
                },
            ],
        ];

        for (const [path, overrides] of cases) {
            const message = messageFor(config(overrides));

            assert(
                message.includes(`${path}.${key}: '${key}' cannot be a name`),
                `${path}.${key}: ${message}`,
            );
        }
    }
});

Deno.test("config — every reserved name in a file is listed", () => {
    const message = messageFor(config({
        client_names: mapWith("constructor", "friendly"),
        client_routes: mapWith("prototype", "model-a"),
    }));

    assert(message.includes("client_names.constructor"));
    assert(message.includes("client_routes.prototype"));
});

//  =====================================================================
//  Fields named for a built-in
//  =====================================================================
//  The validator asks whether a field is known with `key in entries`,
//  and every plain object answers to `constructor`, `toString` and
//  their kin. A field of that name passed as known and was then left
//  out: the one kind of unknown field that did not stop the boot.

const BUILT_IN_FIELDS = [
    "constructor",
    "__proto__",
    "toString",
    "valueOf",
    "hasOwnProperty",
];

Deno.test("config — a field named for a built-in is unknown too", () => {
    const profile = { model: "embed-model", dim: 3, threshold: 0.6 };

    for (const field of BUILT_IN_FIELDS) {
        const stray = mapWith(field, true);

        const cases = [
            [field, stray],
            [`catalog.model-a.${field}`, {
                catalog: {
                    "model-a": { name: "model-a", max_context: 4096, ...stray },
                },
            }],
            [`personas.coder.${field}`, {
                personas: { coder: { default_model: "model-a", ...stray } },
            }],
            [`memory.${field}`, { memory: stray }],
            [`message_prefix.${field}`, { message_prefix: stray }],
            [`client_defaults.leantype.${field}`, {
                client_defaults: { leantype: stray },
            }],
            [`trusted_proxies.0.${field}`, {
                trusted_proxies: [{
                    kind: "tailscale-serve",
                    host: "box.example.ts.net",
                    ...stray,
                }],
            }],
            [`semantic.${field}`, {
                semantic: {
                    active: "real",
                    profiles: { real: profile },
                    ...stray,
                },
            }],
            [`semantic.profiles.real.${field}`, {
                semantic: {
                    active: "real",
                    profiles: { real: { ...profile, ...stray } },
                },
            }],
        ];

        for (const [path, overrides] of cases) {
            const message = messageFor(config(overrides));

            assert(
                message.includes(`unknown field '${path}'`),
                `${path}: ${message}`,
            );
        }
    }
});

//  The comparison that finds such a field must not turn on a config
//  that says nothing wrong: every default, and a field a caller in
//  code leaves undefined.
Deno.test("config — a field left out or undefined is not unknown", () => {
    validateConfig(config({ semantic: undefined, log_path: undefined }));

    validateConfig(config({
        memory: {},
        message_prefix: {},
        client_names: {},
        trusted_proxies: [],
        allowed_hosts: ["compose-service"],
        catalog: {
            "model-a": {
                name: "model-a",
                max_context: 4096,
                capabilities: ["TAG_CODER"],
            },
        },
        personas: {
            coder: { default_model: "model-a", exemplars: ["refactor"] },
        },
    }));
});

Deno.test("config — prompt text is not logged unless asked for", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.log_prompts, false);
});

Deno.test("config — proxied callers are not logged unless asked for", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.log_proxy_users, false);
});

Deno.test("config — log_proxy_users takes true", () => {
    const parsed = validateConfig(config({ log_proxy_users: true }));

    assertEquals(parsed.log_proxy_users, true);
});

Deno.test("config — user headers are not forwarded unless asked for", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.forward_user_headers, false);
});

Deno.test("config — forward_user_headers takes true", () => {
    const parsed = validateConfig(config({ forward_user_headers: true }));

    assertEquals(parsed.forward_user_headers, true);
});

//  =====================================================================
//  Listening
//  =====================================================================

Deno.test("config — the bind defaults to loopback", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.listen_host, "127.0.0.1");
    assertEquals(parsed.allowed_hosts, []);
});

Deno.test("config — any listen_host is accepted as written", () => {
    for (const host of ["0.0.0.0", "::", "10.0.0.5", "localhost"]) {
        const parsed = validateConfig(config({ listen_host: host }));

        assertEquals(parsed.listen_host, host, host);
    }
});

Deno.test("config — an empty listen_host is refused", () => {
    const message = messageFor(config({ listen_host: "" }));

    assert(message.includes("listen_host must not be empty"));
});

Deno.test("config — allowed_hosts is a list of names", () => {
    const parsed = validateConfig(
        config({ allowed_hosts: ["saxby", "host.containers.internal"] }),
    );

    assertEquals(parsed.allowed_hosts, ["saxby", "host.containers.internal"]);
});

Deno.test("config — a non-string in allowed_hosts is named", () => {
    const message = messageFor(config({ allowed_hosts: ["saxby", 11435] }));

    assert(message.includes("allowed_hosts.1"));
});

//  =====================================================================
//  Memory broker fields
//  =====================================================================

function pinnedModel(fields = {}) {
    return {
        catalog: {
            "model-a": { name: "model-a", max_context: 4096, ...fields },
        },
    };
}

Deno.test("config — a missing memory section gets every default", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.memory, {
        margin_gib: 8,
        wait_timeout_s: 120,
        heartbeat_interval_s: 10,
    });
});

Deno.test("config — a partial memory section keeps the rest", () => {
    const parsed = validateConfig(config({ memory: { margin_gib: 4 } }));

    assertEquals(parsed.memory.margin_gib, 4);
    assertEquals(parsed.memory.heartbeat_interval_s, 10);
});

Deno.test("config — models are not pinned unless they say so", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.catalog["model-a"].pinned, false);
});

Deno.test("config — a pinned model with a size passes", () => {
    const parsed = validateConfig(
        config(pinnedModel({ pinned: true, size_gib: 25.6 })),
    );

    assertEquals(parsed.catalog["model-a"].pinned, true);
    assertEquals(parsed.catalog["model-a"].size_gib, 25.6);
});

Deno.test("config — a size of zero is refused", () => {
    const message = messageFor(config(pinnedModel({ size_gib: 0 })));

    assert(message.includes("catalog.model-a.size_gib"));
});

Deno.test("config — a heartbeat under one second is refused", () => {
    const message = messageFor(
        config({ memory: { heartbeat_interval_s: 0 } }),
    );

    assert(message.includes("memory.heartbeat_interval_s"));
});

Deno.test("config — a misspelled memory field is named", () => {
    const message = messageFor(config({ memory: { margin: 8 } }));

    assert(message.includes("unknown field 'memory.margin'"));
});

Deno.test("config — an embedder profile may carry a size", () => {
    const parsed = validateConfig(config({
        semantic: {
            active: "bge-m3",
            profiles: {
                "bge-m3": {
                    model: "bge-m3",
                    dim: 1024,
                    threshold: 0.6,
                    size_gib: 0.7,
                },
            },
        },
    }));

    assertEquals(parsed.semantic.profiles["bge-m3"].size_gib, 0.7);
});

//  `profiles` is a plain object, and `constructor` is a key every one
//  answers to. Read as a plain property it passed for a profile, and
//  saxbyd then tried to embed with a function for a profile. An empty
//  name was never looked up at all, and saxbyd stopped at boot on the
//  profile it did not find.
Deno.test("config — semantic.active must name a profile in the file", () => {
    for (const active of ["missing", "constructor", "toString", ""]) {
        const message = messageFor(config({
            semantic: {
                active,
                profiles: {
                    real: { model: "embed-model", dim: 3, threshold: 0.6 },
                },
            },
        }));

        assert(
            message.includes(
                `semantic.active '${active}' is not one of semantic.profiles`,
            ),
            active,
        );
    }
});

//  =====================================================================
//  Trusted proxies
//  =====================================================================

function proxy(fields = {}) {
    return {
        trusted_proxies: [{
            kind: "tailscale-serve",
            host: "box.example.ts.net",
            ...fields,
        }],
    };
}

Deno.test("config — no proxy is trusted unless one is named", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.trusted_proxies, []);
});

Deno.test("config — a Tailscale Serve proxy passes", () => {
    const parsed = validateConfig(config(proxy()));

    assertEquals(parsed.trusted_proxies, [{
        kind: "tailscale-serve",
        host: "box.example.ts.net",
    }]);
});

Deno.test("config — an unknown proxy kind is refused", () => {
    const message = messageFor(config(proxy({ kind: "caddy" })));

    assert(message.includes("trusted_proxies.0.kind"));
    assert(message.includes("tailscale-serve"));
});

Deno.test("config — a proxy host with a scheme or port is refused", () => {
    const hosts = [
        "https://box.example.ts.net",
        "box.example.ts.net:11435",
        "",
    ];

    for (const host of hosts) {
        const message = messageFor(config(proxy({ host })));

        assert(message.includes("trusted_proxies.0.host"), host);
    }
});

Deno.test("config — a proxy with no host is refused", () => {
    const message = messageFor(config({
        trusted_proxies: [{ kind: "tailscale-serve" }],
    }));

    assert(message.includes("trusted_proxies.0.host"));
});

//  =====================================================================
//  Client signatures
//  =====================================================================
//  A key in client_defaults or client_routes is a signature as the
//  router's log/client.js spells one. The check takes every shape a
//  header can give and no other, and says which rule a key broke: a
//  key starting with a digit was once refused as "not lowercase". A
//  client_names key is held to the same rule by a warning ("Client
//  names", below).

const SIGNATURE_CHARACTERS = "a client signature holds only lowercase " +
    "letters, digits, '_', '.' and '-'";

const SIGNATURE_ENDS = "no client has this signature";

//  What a header can give. A User-Agent's first word starts with a
//  letter and may end with a hyphen. An X-Title may start with a
//  digit, an underscore or a dot, and never ends with a hyphen.
const SIGNATURES = [
    "leantype",
    "python-httpx",
    "a",
    "x-",
    "node.js",
    "3d-studio",
    "7zip",
    "_internal",
    ".hidden",
    "9",
    "ext-1b2c3d4e-0000-4000-8000-123456789abc",
];

//  The right characters in a shape no header gives.
const NEVER_SIGNATURES = ["-lead", "-", "3d-", "_x-", ".-"];

Deno.test("config — every shape a signature takes may be a key", () => {
    for (const key of SIGNATURES) {
        const parsed = validateConfig(config({
            client_defaults: { [key]: { reasoning_effort: "none" } },
            client_routes: { [key]: "model-a" },
        }));

        assertEquals(Object.keys(parsed.client_defaults), [key]);
        assertEquals(Object.keys(parsed.client_routes), [key]);
    }
});

Deno.test("config — a shape no header gives is refused for that", () => {
    for (const key of NEVER_SIGNATURES) {
        const defaults = messageFor(config({
            client_defaults: { [key]: { reasoning_effort: "none" } },
        }));

        const routes = messageFor(config({
            client_routes: { [key]: "model-a" },
        }));

        for (const message of [defaults, routes]) {
            assert(message.includes(SIGNATURE_ENDS), `${key}: ${message}`);

            //  Its characters are fine, and the message must not say
            //  otherwise.
            assert(!message.includes(SIGNATURE_CHARACTERS), key);
        }
    }
});

Deno.test("config — a wrong character is refused for that alone", () => {
    for (const key of ["LeanType", "lean type", "leantype/1.0", ""]) {
        const message = messageFor(config({
            client_routes: { [key]: "model-a" },
        }));

        assert(message.includes(SIGNATURE_CHARACTERS), key);
        assert(!message.includes(SIGNATURE_ENDS), key);
    }
});

//  =====================================================================
//  Client names
//  =====================================================================
//  A friendly name is looked up by signature. Under a key no client
//  can have it is never used, and the log goes on showing the
//  signature. Through v0.9.10 such a key passed with nothing said.
//  It still passes: a name that never applied is harmless, and a
//  config that ran before an upgrade must run after it. It is warned
//  about, by the rule that refuses the same key in the two maps
//  above, where a route or a default that never applies is not
//  harmless.

const NEVER_USED = "No client matches this key, so its name is never " +
    "used and the log shows the client's own signature. Write the key " +
    "as the signature, or take the entry out.";

function namesConfig(names) {
    return validateConfig(config({ client_names: names }));
}

Deno.test("config — no client is renamed unless one is set", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.client_names, {});
    assertEquals(describeDeadClientNames(parsed), []);
});

Deno.test("config — every shape a signature takes may be named", () => {
    for (const key of SIGNATURES) {
        const parsed = namesConfig({ [key]: "friendly" });

        assertEquals(parsed.client_names, { [key]: "friendly" });
        assertEquals(describeDeadClientNames(parsed), [], key);
    }
});

Deno.test("config — a name no client can have still loads", () => {
    //  Refusing it would stop a deploy over a label in the log.
    for (const key of ["OpenClaw", "open claw", "", ...NEVER_SIGNATURES]) {
        const parsed = namesConfig({ [key]: "my-agent" });

        assertEquals(parsed.client_names, { [key]: "my-agent" });
    }
});

Deno.test("config — a name no client can match is warned of", () => {
    for (const key of ["OpenClaw", "OpenClaw/2026.6.11", "open claw", ""]) {
        const parsed = namesConfig({ [key]: "my-agent" });

        assertEquals(describeDeadClientNames(parsed), [
            `client_names.${key}: ${SIGNATURE_CHARACTERS}, such as ` +
            `'leantype'. ${NEVER_USED}`,
        ]);
    }
});

Deno.test("config — a name in a shape no header gives is warned of", () => {
    for (const key of NEVER_SIGNATURES) {
        const warnings = describeDeadClientNames(
            namesConfig({ [key]: "my-agent" }),
        );

        assertEquals(warnings.length, 1, key);

        assert(
            warnings[0].startsWith(`client_names.${key}: ${SIGNATURE_ENDS}`),
            `${key}: ${warnings[0]}`,
        );

        //  Its characters are fine, and the warning must not say
        //  otherwise.
        assert(!warnings[0].includes(SIGNATURE_CHARACTERS), key);
        assert(warnings[0].endsWith(NEVER_USED), key);
    }
});

Deno.test("config — each dead name is warned of, and no live one", () => {
    const warnings = describeDeadClientNames(namesConfig({
        "python-httpx": "my-script",
        OpenClaw: "my-agent",
        openclaw: "OpenClaw",
        "-lead": "nobody",
    }));

    assertEquals(warnings.length, 2);
    assert(warnings[0].startsWith("client_names.OpenClaw: "));
    assert(warnings[1].startsWith("client_names.-lead: "));
});

Deno.test("config — the friendly name itself is not a signature", () => {
    //  Only the key is matched against a client. The value is what
    //  the log shows, in whatever case its author likes.
    const parsed = namesConfig({ openclaw: "OpenClaw (work laptop)" });

    assertEquals(parsed.client_names.openclaw, "OpenClaw (work laptop)");
    assertEquals(describeDeadClientNames(parsed), []);
});

Deno.test("config — the same key is still refused where it routes", () => {
    //  A dead route or default is not harmless, so those two maps
    //  refuse what client_names is only warned about.
    const routes = messageFor(config({
        client_routes: { OpenClaw: "model-a" },
    }));

    const defaults = messageFor(config({
        client_defaults: { OpenClaw: { reasoning_effort: "none" } },
    }));

    assert(routes.includes(`client_routes.OpenClaw: ${SIGNATURE_CHARACTERS}`));
    assert(
        defaults.includes(`client_defaults.OpenClaw: ${SIGNATURE_CHARACTERS}`),
    );
});

Deno.test("config — a config with no client_names warns of none", () => {
    //  saxbyd's reloader is handed configs in tests that were never
    //  through validateConfig, and so hold no default.
    assertEquals(describeDeadClientNames(config()), []);
});

//  =====================================================================
//  Client defaults
//  =====================================================================

Deno.test("config — no client gets a default unless one is set", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.client_defaults, {});
});

Deno.test("config — a client may have reasoning turned off", () => {
    const parsed = validateConfig(config({
        client_defaults: { leantype: { reasoning_effort: "none" } },
    }));

    assertEquals(parsed.client_defaults.leantype, {
        reasoning_effort: "none",
    });
});

Deno.test("config — any other reasoning_effort is refused", () => {
    for (const effort of ["low", "high", "off", false]) {
        const message = messageFor(config({
            client_defaults: { leantype: { reasoning_effort: effort } },
        }));

        assert(
            message.includes("client_defaults.leantype.reasoning_effort"),
            String(effort),
        );
    }
});

Deno.test("config — a client default Saxby cannot add is refused", () => {
    const message = messageFor(config({
        client_defaults: { leantype: { temperature: 0 } },
    }));

    assert(
        message.includes(
            "unknown field 'client_defaults.leantype.temperature'",
        ),
    );
});

Deno.test("config — a signature that could never match is refused", () => {
    for (const key of ["LeanType", "LeanType/1.0", "lean type", ""]) {
        const message = messageFor(config({
            client_defaults: { [key]: { reasoning_effort: "none" } },
        }));

        assert(message.includes(SIGNATURE_CHARACTERS), key);
    }
});

//  =====================================================================
//  Client routes
//  =====================================================================
//  A route names a client by signature and a model by catalog key. A
//  model the catalog does not hold is refused at load, with both names
//  in the message, since that is the line to fix.

Deno.test("config — no client is routed unless one is set", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.client_routes, {});
});

Deno.test("config — a client may be sent to one catalog model", () => {
    const parsed = validateConfig(config({
        client_routes: { "grammar-check": "model-a" },
    }));

    assertEquals(parsed.client_routes, { "grammar-check": "model-a" });
});

Deno.test("config — a route to a missing model names both", () => {
    const message = messageFor(config({
        client_routes: { "grammar-check": "ghost" },
    }));

    assert(message.includes("client_routes.grammar-check 'ghost'"));
    assert(message.includes("is not in the catalog"));
});

//  The catalog is the only check on a route's model. A profile may
//  name any model, and `config generate` offers every one for it, so
//  a profile that names this model does not make the route wrong.
//  Keeping embedders out of the catalog is a warning, not a refusal
//  (describeCatalogEmbedders, below).
Deno.test("config — a route may name a model a profile also names", () => {
    const parsed = validateConfig(config({
        semantic: {
            active: "real",
            profiles: {
                real: { model: "embed-model", dim: 3, threshold: 0.6 },
                stray: { model: "model-a", dim: 3, threshold: 0.6 },
            },
        },
        client_routes: { "grammar-check": "model-a" },
    }));

    assertEquals(parsed.client_routes, { "grammar-check": "model-a" });
});

Deno.test("config — a route's signature must be one a client sends", () => {
    for (const key of ["GrammarCheck", "Grammar/1.0", "grammar check"]) {
        const message = messageFor(config({
            client_routes: { [key]: "model-a" },
        }));

        assert(message.includes(SIGNATURE_CHARACTERS), key);
    }
});

Deno.test("config — a route names a model, and nothing else", () => {
    const values = [
        { model: "model-a" },
        ["model-a"],
        "http://127.0.0.1:11434",
        null,
    ];

    for (const value of values) {
        const message = messageFor(config({
            client_routes: { "grammar-check": value },
        }));

        assert(
            message.includes("client_routes.grammar-check"),
            JSON.stringify(value),
        );
    }
});

Deno.test("config — an extension may have a client route", () => {
    const parsed = validateConfig(config({
        client_routes: {
            "ext-abcdefghijklmnopabcdefghijklmnop": "model-a",
        },
    }));

    assertEquals(Object.keys(parsed.client_routes).length, 1);
});

//  =====================================================================
//  Allowed origins
//  =====================================================================

const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

Deno.test("config — no browser origin is allowed unless listed", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.allowed_origins, []);
});

Deno.test("config — a browser extension's origin passes", () => {
    const origins = [
        EXTENSION,
        "moz-extension://1b2c3d4e-0000-4000-8000-123456789abc",
    ];

    const parsed = validateConfig(config({ allowed_origins: origins }));

    assertEquals(parsed.allowed_origins, origins);
});

Deno.test("config — anything but one extension is refused", () => {
    const origins = [
        "chrome-extension://*",
        "*",
        "https://example.com",
        "http://localhost:3000",
        `${EXTENSION}/`,
        `${EXTENSION}/popup.html`,
        "CHROME-EXTENSION://ABCDEF",
        "null",
    ];

    for (const origin of origins) {
        const message = messageFor(config({ allowed_origins: [origin] }));

        assert(message.includes("allowed_origins.0"), origin);
        assert(message.includes("one browser extension"), origin);
    }
});

Deno.test("config — an extension may have client defaults", () => {
    const parsed = validateConfig(config({
        client_defaults: {
            "ext-abcdefghijklmnopabcdefghijklmnop": {
                reasoning_effort: "none",
            },
        },
    }));

    assertEquals(Object.keys(parsed.client_defaults).length, 1);
});

//  =====================================================================
//  Message prefix
//  =====================================================================

Deno.test("config — the message prefix is off, in the host's zone", () => {
    const parsed = validateConfig(config());

    assertEquals(parsed.message_prefix.enabled, false);
    assertEquals(parsed.message_prefix.gap_sentence, true);
    assertEquals(parsed.message_prefix.timezone, hostTimeZone());
});

Deno.test("config — a known zone name is kept as written", () => {
    const zones = ["America/Chicago", "Asia/Kolkata", "UTC", "US/Central"];

    for (const zone of zones) {
        const parsed = validateConfig(
            config({ message_prefix: { enabled: true, timezone: zone } }),
        );

        assertEquals(parsed.message_prefix.timezone, zone);
    }
});

Deno.test("config — an unknown zone name is refused and named", () => {
    //  An abbreviation and an offset are refused on purpose: the
    //  first is ambiguous, the second is read worse than a name.
    for (const zone of ["Mars/Olympus", "CST", "", "+05:30"]) {
        const message = messageFor(
            config({ message_prefix: { timezone: zone } }),
        );

        assert(message.includes("message_prefix.timezone"), zone);
        assert(message.includes("not a known IANA zone name"), zone);
    }
});

Deno.test("config — a misspelled message_prefix field is named", () => {
    const message = messageFor(
        config({ message_prefix: { time_zone: "UTC" } }),
    );

    assert(message.includes("unknown field 'message_prefix.time_zone'"));
});

//  =====================================================================
//  An embedder in the catalog
//  =====================================================================
//  A catalog model can be sent a chat request, and an embedding model
//  cannot answer one. The only place a config says a model is an
//  embedder is a semantic profile, so a model named both there and in
//  the catalog is warned about. A warning, not an error: a config
//  that ran before an upgrade must still run after it.

function embedderConfig(profiles, catalog = {}) {
    return validateConfig(config({
        catalog: {
            "model-a": { name: "model-a", max_context: 4096 },
            ...catalog,
        },
        semantic: { active: Object.keys(profiles)[0], profiles },
    }));
}

const EMBEDDER = { name: "embed-model", max_context: 8192 };

Deno.test("embedder — a config with no Tier 3 has nothing to warn of", () => {
    assertEquals(describeCatalogEmbedders(validateConfig(config())), []);
});

Deno.test("embedder — one outside the catalog is as it should be", () => {
    const parsed = embedderConfig({
        real: { model: "embed-model", dim: 3, threshold: 0.6 },
    });

    assertEquals(describeCatalogEmbedders(parsed), []);
});

Deno.test("embedder — one in the catalog still passes validation", () => {
    const parsed = embedderConfig(
        { real: { model: "embed-model", dim: 3, threshold: 0.6 } },
        { "embed-model": EMBEDDER },
    );

    assert(Object.hasOwn(parsed.catalog, "embed-model"));
});

Deno.test("embedder — one in the catalog is named, with the reason", () => {
    const parsed = embedderConfig(
        { real: { model: "embed-model", dim: 3, threshold: 0.6 } },
        { "embed-model": EMBEDDER },
    );

    const warnings = describeCatalogEmbedders(parsed);

    assertEquals(warnings.length, 1);
    assert(warnings[0].includes("Catalog model 'embed-model'"));
    assert(warnings[0].includes("semantic.profiles.real"));
    assert(warnings[0].includes("cannot answer a chat request"));
});

Deno.test("embedder — a profile that is not active counts too", () => {
    const parsed = embedderConfig(
        {
            real: { model: "other-embedder", dim: 3, threshold: 0.6 },
            spare: { model: "embed-model", dim: 3, threshold: 0.6 },
        },
        { "embed-model": EMBEDDER },
    );

    const warnings = describeCatalogEmbedders(parsed);

    assertEquals(warnings.length, 1);
    assert(warnings[0].includes("semantic.profiles.spare"));
});

Deno.test("embedder — two profiles on one model are one warning", () => {
    const parsed = embedderConfig(
        {
            strict: { model: "embed-model", dim: 3, threshold: 0.8 },
            loose: { model: "embed-model", dim: 3, threshold: 0.5 },
        },
        { "embed-model": EMBEDDER },
    );

    const warnings = describeCatalogEmbedders(parsed);

    assertEquals(warnings.length, 1);
    assert(warnings[0].includes("semantic.profiles.strict"));
    assert(warnings[0].includes("semantic.profiles.loose"));
});

//  A profile's model is its author's text. `toString` is a key every
//  plain object answers to, and it is not a catalog model.
Deno.test("embedder — a built-in's name is not a catalog model", () => {
    const parsed = embedderConfig({
        real: { model: "toString", dim: 3, threshold: 0.6 },
    });

    assertEquals(describeCatalogEmbedders(parsed), []);
});
