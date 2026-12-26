import * as v from "valibot";

/**
 * Memory broker default: GiB kept free beyond every model and
 * reservation (docs/memory-broker.md says why).
 */
export const DEFAULT_MARGIN_GIB = 8;

/**
 * Memory broker default: seconds a job or a model load waits for
 * room before it is refused (docs/memory-broker.md says why).
 */
export const DEFAULT_WAIT_TIMEOUT_S = 120;

/**
 * Memory broker default: seconds between `saxby reserve` check-ins,
 * and between saxbyd's sweeps for reservations whose job has died
 * (docs/memory-broker.md says why).
 */
export const DEFAULT_HEARTBEAT_INTERVAL_S = 10;

/**
 * Loopback: this machine only, the one caller that needs no API
 * token (AGENTS.md).
 */
export const DEFAULT_LISTEN_HOST = "127.0.0.1";

/**
 * The one kind of proxy Saxby knows how to judge. A kind is added
 * only with the checks that make it safe (llm-router's guard.js).
 */
export const PROXY_KIND_TAILSCALE_SERVE = "tailscale-serve";

//  A bare DNS name: no scheme, no port, no path.
const PROXY_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/**
 * A browser extension's origin: "chrome-extension://<id>" or
 * "moz-extension://<uuid>". Lowercase, as browsers send it, with no
 * path and no wildcard. The second group is the extension's id.
 * The only kind of origin Saxby lets in: a web page would also need
 * CORS answers, which Saxby does not give.
 */
export const EXTENSION_ORIGIN =
    /^(chrome-extension|moz-extension|safari-web-extension):\/\/([a-z0-9-]+)$/;

/**
 * The one reasoning_effort Saxby will add for a client. It is the
 * only value safe on every model: Ollama answers 400 to any other
 * when the model has no reasoning to turn down (seen on 0.40.15).
 */
export const REASONING_EFFORT_NONE = "none";

/**
 * Prefix of the request headers `forward_user_headers` governs, in
 * lowercase as Headers reports names: Open WebUI's
 * X-OpenWebUI-User-Name, -Id, -Email, -Role and -Jwt. They name the
 * person at the keyboard. Every route that forwards to the backend
 * strips them unless the switch is on (llm-router's routes).
 */
export const USER_HEADER_PREFIX = "x-openwebui-user-";

//  A client signature as the router's log/client.js spells it. Every
//  one is made of lowercase letters, digits, "_", "." and "-". How it
//  may start and end depends on the header it was read from:
//
//    User-Agent  the first word, which starts with a letter and may
//                end with a hyphen: "LeanType/1.0" is "leantype"
//    X-Title     the client's own name, which may start with a digit,
//                "_" or ".", and never starts or ends with a hyphen:
//                "3D Studio" is "3d-studio"
//    Origin      a browser extension, "ext-<id>", which is the
//                User-Agent's shape
//
//  A key in any other shape would never match a client, so it is
//  refused, with the rule it broke.
const SIGNATURE_CHARACTERS = /^[a-z0-9_.-]+$/;
const SIGNATURE_FROM_USER_AGENT = /^[a-z]/;
const SIGNATURE_FROM_TITLE = /^[^-](.*[^-])?$/;

//  Every part of the config that is a map keyed by a name its author
//  chooses, as a path from the top. Everything else in the file is an
//  object with fixed fields. A key the validator did not take is
//  reported in the words that fit the kind it sat in (findUntakenKeys).
const NAMED_MAPS = [
    ["personas"],
    ["catalog"],
    ["client_names"],
    ["client_defaults"],
    ["client_routes"],
    ["semantic", "profiles"],
];

//  Named so the error can say what a good value looks like.
const TIMEZONE_EXAMPLE = "America/Chicago";

//  The one IANA name with no slash in it that is worth accepting.
const TIMEZONE_UTC = "UTC";

/**
 * The zone this machine keeps time in, as an IANA name. Right for a
 * tool that serves one machine: the person at the keyboard is in the
 * zone the machine is set to.
 * @returns {string}
 */
export function hostTimeZone() {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Whether this is an IANA zone name the runtime knows. The zone list
 * ships with the runtime, not with Saxby, so Intl is the only check
 * there is. Intl also takes abbreviations ("CST") and offsets
 * ("+05:30"), and both are refused: an abbreviation is ambiguous and
 * an offset is read worse than a name, which is why the note carries
 * the name. IANA names are Area/Location, linked names such as
 * "US/Central" included, plus "UTC". Intl.supportedValuesOf is not
 * used: it lists ICU's canonical ids, which leave out "UTC" and spell
 * some zones by their old names.
 * @param {string} name
 * @returns {boolean}
 */
export function isTimeZone(name) {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: name });
    } catch {
        return false;
    }

    if (name === TIMEZONE_UTC) {
        return true;
    }

    return name.includes("/");
}

/**
 * Whether a key made of a signature's characters starts and ends as
 * one read from some header would. The characters are checked apart
 * from this, so each refusal names one rule.
 * @param {string} key
 * @returns {boolean}
 */
function hasSignatureEnds(key) {
    //  An empty key has no ends. The character check refuses it.
    if (key === "") {
        return true;
    }

    if (SIGNATURE_FROM_USER_AGENT.test(key)) {
        return true;
    }

    return SIGNATURE_FROM_TITLE.test(key);
}

//  A key of client_defaults or client_routes. A client_names key is
//  held to the same rule, as a warning (describeDeadClientNames).
const ClientSignatureSchema = v.pipe(
    v.string(),
    v.regex(
        SIGNATURE_CHARACTERS,
        "a client signature holds only lowercase letters, digits, " +
            "'_', '.' and '-', such as 'leantype'",
    ),
    v.check(
        hasSignatureEnds,
        "no client has this signature: none starts with '-', and " +
            "only one that starts with a letter ends with '-'",
    ),
);

/**
 * A tag as the vocabulary spells it: uppercase letters, digits and
 * underscores, such as TAG_CODER. Whether the tag exists is checked
 * by validateTagContract, since a claim nothing emits is a warning,
 * not an invalid file.
 */
export const TagSchema = v.pipe(
    v.string(),
    v.regex(
        /^[A-Z0-9_]+$/,
        "Tags must be uppercase alphanumeric with underscores.",
    ),
);

//  A size in GiB, as people write it. Zero is refused: a model that
//  takes no memory would hide its real size from the budget.
const SizeGibSchema = v.pipe(
    v.number("size_gib must be a number"),
    v.check((gib) => gib > 0, "size_gib must be greater than 0"),
);

/**
 * One catalog entry: a model the router may pick, the tags it claims
 * for Tier 2a, and what the memory broker needs to know about its
 * size.
 */
export const ModelSchema = v.strictObject({
    name: v.string("Model name is required"),
    description: v.optional(v.string()),
    max_context: v.pipe(
        v.number(),
        v.minValue(1, "max_context must be greater than 0"),
    ),
    capabilities: v.optional(v.array(TagSchema), []),
    //  Injected as a system message for this model only. Fixes
    //  model-specific behaviour at the cause (decoding) rather than
    //  rewriting the response after the fact.
    system_prefix: v.optional(v.string()),
    //  The memory broker never lets a job take a pinned model's
    //  space, whether the model is loaded or not.
    pinned: v.optional(v.boolean(), false),
    //  The least the memory broker counts the model at, loaded or
    //  not. A larger size the backend reports wins; a smaller one
    //  does not. For a model on Ollama's MLX runner it is the only
    //  size the broker takes: what the backend reports for that
    //  runner may be only what it holds so far, so with no size_gib
    //  the model's size is unknown and no job is admitted beside it.
    size_gib: v.optional(SizeGibSchema),
});

/**
 * One persona: the tags and exemplars that reach it, and the model it
 * routes to. Tier 2b matches on `tags`, Tier 3 on `exemplars`.
 */
export const PersonaSchema = v.strictObject({
    description: v.optional(v.string()),
    exemplars: v.optional(v.array(v.string()), []),
    //  Tier 2b: personas claim tags too, so a partially tagged
    //  catalog still routes instead of collapsing to the global
    //  default. Catalog capabilities win when both match.
    tags: v.optional(v.array(TagSchema), []),
    default_model: v.string(
        "Every persona must have a default fallback model ID",
    ),
});

/**
 * One embedder for Tier 3. The threshold lives here rather than on
 * `semantic` because cosine calibration is model-specific, so an A/B
 * between embedders is one config line, not a retuning.
 */
export const SemanticProfileSchema = v.strictObject({
    model: v.string("Semantic model name is required"),
    dim: v.pipe(
        v.number("Dimension must be a number"),
        v.minValue(1, "Dimension must be at least 1"),
    ),
    threshold: v.pipe(
        v.number("Threshold must be a number"),
        v.minValue(0, "Threshold must be >= 0.0"),
        v.maxValue(1, "Threshold must be <= 1.0"),
    ),
    //  The active embedder is pinned without asking, since Tier 3
    //  loads it for routed requests, and embedders never sit in the
    //  catalog where `pinned` lives. A floor, as in the catalog, and
    //  the only size the broker takes for an embedder on the MLX
    //  runner. A profile that is not active still floors its model
    //  while that model is loaded.
    size_gib: v.optional(SizeGibSchema),
});

/**
 * Tier 3 settings: the named embedder profiles and which one is
 * active. validateConfig checks that `active` names a profile.
 */
export const SemanticSchema = v.strictObject({
    active: v.string("Active semantic profile is required"),
    profiles: v.record(v.string(), SemanticProfileSchema),
});

/**
 * Memory broker settings. Every field has a default, so a config
 * with no `memory` section still runs the broker.
 */
export const MemorySchema = v.strictObject({
    //  Kept free beyond every model and reservation.
    margin_gib: v.optional(
        v.pipe(
            v.number("margin_gib must be a number"),
            v.minValue(0, "margin_gib must be >= 0"),
        ),
        DEFAULT_MARGIN_GIB,
    ),
    //  How long a job or a model load waits for room before it is
    //  refused. `saxby reserve --timeout` overrides it for one job.
    wait_timeout_s: v.optional(
        v.pipe(
            v.number("wait_timeout_s must be a number"),
            v.minValue(0, "wait_timeout_s must be >= 0"),
        ),
        DEFAULT_WAIT_TIMEOUT_S,
    ),
    //  How often `saxby reserve` checks in, and how often saxbyd looks
    //  for reservations whose processes have died.
    heartbeat_interval_s: v.optional(
        v.pipe(
            v.number("heartbeat_interval_s must be a number"),
            v.minValue(1, "heartbeat_interval_s must be >= 1"),
        ),
        DEFAULT_HEARTBEAT_INTERVAL_S,
    ),
    //  Fills in when the memory probe cannot measure the ceiling. On
    //  Linux it also lowers a measured one: the smaller of the two
    //  counts, and it never raises one (router memory/ceiling.js).
    ceiling_gib: v.optional(SizeGibSchema),
});

/**
 * One proxy saxbyd accepts forwarding headers from, by kind and by
 * the Host name clients reach it at. Every other proxy is refused.
 */
export const TrustedProxySchema = v.strictObject({
    kind: v.picklist(
        [PROXY_KIND_TAILSCALE_SERVE],
        `kind must be '${PROXY_KIND_TAILSCALE_SERVE}'`,
    ),
    //  The name clients use to reach the proxy, as it arrives in the
    //  Host header: "my-mac.my-tailnet.ts.net".
    host: v.pipe(
        v.string("host is required"),
        v.regex(
            PROXY_HOST,
            "host must be a bare name, with no https:// and no port",
        ),
    ),
});

/**
 * Request fields Saxby fills in for one client when the request
 * leaves them out. A closed list: each field here is one the chat
 * route knows how to add and the decision log knows how to show.
 */
export const ClientDefaultsSchema = v.strictObject({
    reasoning_effort: v.optional(
        v.picklist(
            [REASONING_EFFORT_NONE],
            `reasoning_effort must be '${REASONING_EFFORT_NONE}'`,
        ),
    ),
});

/**
 * The time note on every user message (docs/configuration.md,
 * "Message prefix"). Off until v1 ships it. One block for every
 * model: the lab tested one model, and the note costs each the same.
 */
export const MessagePrefixSchema = v.strictObject({
    enabled: v.optional(v.boolean(), false),
    //  The zone the note is written in. From the config or, one day,
    //  the client; never guessed from anything else. The default is
    //  the host's, which is the user's on a machine that serves one
    //  person. An unknown name is refused here rather than found at
    //  the first request.
    timezone: v.optional(
        v.pipe(
            v.string("timezone must be a string"),
            v.check(
                isTimeZone,
                `timezone is not a known IANA zone name; use one such ` +
                    `as '${TIMEZONE_EXAMPLE}'`,
            ),
        ),
        hostTimeZone,
    ),
    //  "This conversation resumed after 12 days away." on the latest
    //  note. The larger lever in the lab, so on unless turned off.
    gap_sentence: v.optional(v.boolean(), true),
});

/**
 * The whole config file. Unknown fields are refused rather than
 * ignored, so a misspelt key cannot pass for a setting that took.
 * A strict object alone lets a field named `constructor` or
 * `toString` through, which validateConfig closes (findUntakenKeys).
 * Checks across fields, such as every named model being in the
 * catalog, live in validateConfig too.
 */
export const SaxbyConfigSchema = v.strictObject({
    listen_port: v.optional(
        v.pipe(
            v.number(),
            v.minValue(1024, "Port must be > 1023"),
            v.maxValue(65535, "Port must be < 65536"),
        ),
        11435,
    ),
    //  Any address Deno.serve accepts. Loopback is unreachable from
    //  outside a container, and a lab box binds one interface on
    //  purpose, so nothing is refused here: saxbyd warns at boot when
    //  the bind is not loopback, and the exposure is the operator's
    //  call.
    listen_host: v.optional(
        v.pipe(
            v.string("listen_host must be a string"),
            v.minLength(1, "listen_host must not be empty"),
        ),
        DEFAULT_LISTEN_HOST,
    ),
    //  Names the guard accepts in Host besides the local ones, such
    //  as a Compose service name. A browser cannot forge Host, so a
    //  name here loosens nothing against DNS rebinding.
    allowed_hosts: v.optional(
        v.array(
            v.pipe(
                v.string("allowed_hosts entries must be strings"),
                v.minLength(1, "allowed_hosts entries must not be empty"),
            ),
        ),
        [],
    ),
    upstream_url: v.optional(v.string(), "http://127.0.0.1:11434"),
    //  When true, a request that sets `stream: false` is tagged
    //  TAG_BACKGROUND, plus any TAG_VISION / TAG_AUDIO requirement,
    //  and skips the structural scan (looksLikeBackgroundTask in
    //  extract.js). Utility generators — titles, tags, follow-ups —
    //  are the non-streaming callers.
    route_background_tasks: v.optional(v.boolean(), true),
    global_default_model: v.string("global_default_model is required"),
    semantic: v.optional(SemanticSchema),
    personas: v.record(v.string(), PersonaSchema),
    catalog: v.record(v.string(), ModelSchema),
    //  Off unless the operator says so. The decision log is a plain
    //  SQLite file: anyone who can read it reads every prompt, and
    //  the operator always can. Hashes group repeats without text.
    log_prompts: v.optional(v.boolean(), false),
    //  Off unless the operator says so. A row that came through a
    //  trusted proxy always says which kind of proxy; the caller's
    //  login and tailnet address name a person or a device, and are
    //  stored only with this on. The same shape as log_prompts.
    log_proxy_users: v.optional(v.boolean(), false),
    //  Off unless the operator says so. Open WebUI's user headers name
    //  the person at the keyboard; a local backend ignores them, and a
    //  backend that meters per user can be given them. One switch for
    //  every route that forwards to the backend.
    forward_user_headers: v.optional(v.boolean(), false),
    //  Keyed by client signature. The name is what the decision log
    //  shows for that client. Any key is taken: under one no client
    //  can have, the name is never used, which is warned about and
    //  not refused (describeDeadClientNames). A dead key in the two
    //  maps below is refused, since a route or a default that never
    //  applies is not harmless.
    client_names: v.optional(v.record(v.string(), v.string()), {}),
    //  Keyed by client signature, as client_names is. A client that
    //  cannot be told to send a field itself, such as a phone
    //  keyboard, gets it here. The request's own value always wins.
    client_defaults: v.optional(
        v.record(ClientSignatureSchema, ClientDefaultsSchema),
        {},
    ),
    //  Keyed by client signature, as client_defaults is. A client
    //  named here goes to this one catalog model whenever it asks for
    //  `saxby`, and tiers 2 and 3 do not run for it. What the request
    //  says still wins: a `saxby/<model>` name or a /command.
    //  validateConfig checks the model is one the catalog holds.
    client_routes: v.optional(
        v.record(
            ClientSignatureSchema,
            v.string("a client route names one catalog model"),
        ),
        {},
    ),
    //  Every user message gets a note saying when it was first seen,
    //  in the user's zone. Applied on save, like client_defaults.
    message_prefix: v.optional(MessagePrefixSchema, {}),
    log_path: v.optional(v.string()),
    memory: v.optional(MemorySchema, {}),
    //  Empty unless the operator names one, and then every proxied
    //  request is still refused unless it fits that proxy exactly and
    //  carries the API token (config/token.js).
    trusted_proxies: v.optional(v.array(TrustedProxySchema), []),
    //  Browser extensions that may call Saxby, each by its exact
    //  origin. Empty by default: every request from a browser is
    //  refused. A browser sets Origin itself, so a web page cannot
    //  claim to be an extension.
    allowed_origins: v.optional(
        v.array(
            v.pipe(
                v.string(),
                v.regex(
                    EXTENSION_ORIGIN,
                    "an origin must be one browser extension, such as " +
                        "'chrome-extension://<id>', with no wildcard",
                ),
            ),
        ),
        [],
    ),
});

/**
 * Asserts referential integrity across the config object.
 * Ensures all referenced models actually exist in the catalog.
 */
function validateReferentialIntegrity(config) {
    const catalogKeys = new Set(Object.keys(config.catalog));

    // 1. Check global_default_model
    if (!catalogKeys.has(config.global_default_model)) {
        throw new Error(
            `global_default_model '${config.global_default_model}' ` +
                `is not in the catalog`,
        );
    }

    // 2. Check each persona's default_model
    for (const [personaName, persona] of Object.entries(config.personas)) {
        if (!catalogKeys.has(persona.default_model)) {
            throw new Error(
                `personas.${personaName}.default_model ` +
                    `'${persona.default_model}' is not in the catalog`,
            );
        }
    }

    // 3. Check semantic active profile. An own key only: `constructor`
    //    is a key every plain object answers to, and read as a plain
    //    property it passed for a profile. Every name is checked, the
    //    empty one too: the schema makes `active` a string, and a
    //    test for a truthy one let "" through to the daemon.
    if (config.semantic) {
        const profiles = config.semantic.profiles;

        if (!Object.hasOwn(profiles, config.semantic.active)) {
            throw new Error(
                `semantic.active '${config.semantic.active}' is not ` +
                    `one of semantic.profiles`,
            );
        }
    }

    // 4. Check each client route's model. The message names the
    //    signature, since that is the line to fix.
    for (const [signature, modelId] of Object.entries(config.client_routes)) {
        if (!catalogKeys.has(modelId)) {
            throw new Error(
                `client_routes.${signature} '${modelId}' is not in ` +
                    `the catalog`,
            );
        }
    }
}

/**
 * The line for a field the schema does not have. One wording, whether
 * valibot found the field or findUntakenKeys did.
 */
function describeUnknownField(path) {
    return `unknown field '${path}' — check the spelling`;
}

/**
 * The line for a name the validator leaves out of a map.
 */
function describeLeftOutName(path, name) {
    return `${path.join(".")}.${name}: '${name}' cannot be a name ` +
        `here. The config validator leaves that name out, so the ` +
        `entry would be dropped with nothing said. Use another name.`;
}

/**
 * Whether a path from the top of the config is one of NAMED_MAPS.
 */
function isNamedMap(path) {
    for (const map of NAMED_MAPS) {
        if (map.length !== path.length) {
            continue;
        }

        if (map.every((key, index) => key === path[index])) {
            return true;
        }
    }

    return false;
}

/**
 * Adds one line for every key the file holds and the validator did
 * not take, at this value and below it.
 *
 * valibot lets two kinds of key through with nothing said, and both
 * end the same way: the key is in the file and not in what comes
 * back.
 *
 *   a map     a record drops a key named `constructor`, `prototype`
 *             or `__proto__`, as its own guard. A client route under
 *             such a name routed nothing, and a persona was reached
 *             by no /command.
 *   a field   a strict object asks whether a field is known with
 *             `key in entries`, and every plain object answers to
 *             `constructor`, `toString` and their kin. A field of
 *             that name passed as known and was left out, the one
 *             unknown field that did not stop the boot.
 *
 * So what was written is compared with what came back, key by key.
 * No list of names is kept here to fall out of step with valibot's.
 * A key that cannot take is refused, so the file never says more
 * than the running config does.
 * @param {unknown} written - A value from the file as parsed.
 * @param {unknown} kept - What the schema made of that value.
 * @param {Array<string | number>} path - Where the value sits.
 * @param {string[]} lines - Collects the problems found.
 */
function findUntakenKeys(written, kept, path, lines) {
    if (written === null) {
        return;
    }

    if (typeof written !== "object") {
        return;
    }

    if (Array.isArray(written)) {
        for (let index = 0; index < written.length; index++) {
            findUntakenKeys(
                written[index],
                kept[index],
                [...path, index],
                lines,
            );
        }

        return;
    }

    const named = isNamedMap(path);

    for (const key of Object.keys(written)) {
        if (Object.hasOwn(kept, key)) {
            findUntakenKeys(written[key], kept[key], [...path, key], lines);
            continue;
        }

        if (named) {
            lines.push(`- ${describeLeftOutName(path, key)}`);
            continue;
        }

        lines.push(`- ${describeUnknownField([...path, key].join("."))}`);
    }
}

/**
 * One readable line per valibot issue. The raw issue objects name an
 * unknown field "Expected never but received 1" and bury the field
 * name in a nested path dump.
 */
function describeIssue(issue) {
    const path = (issue.path || []).map((item) => item.key).join(".");

    if (issue.type === "strict_object") {
        return describeUnknownField(path);
    }

    if (!path) {
        return issue.message;
    }

    return `${path}: ${issue.message}`;
}

/**
 * Validates a raw config object against schema and integrity rules.
 * Prints nothing; throws one Error with its problems listed, one per
 * line, for the loader to attach the file path to.
 *
 * It is not always the whole list. The checks run in three rounds,
 * and a round that finds a problem throws before the next one runs:
 *
 *   shape        every wrong value, each with its path, and one
 *                unknown field for each object that has any: valibot
 *                names the first it meets in an object and no more
 *   names        every key the validator would leave out
 *                (findUntakenKeys)
 *   references   the first name that points at something missing,
 *                such as a model the catalog does not hold
 *                (validateReferentialIntegrity)
 *
 * So fixing one message can bring up the next.
 */
export function validateConfig(rawConfig) {
    const result = v.safeParse(SaxbyConfigSchema, rawConfig);

    if (!result.success) {
        const lines = result.issues.map((issue) => `- ${describeIssue(issue)}`);

        throw new Error(lines.join("\n"));
    }

    //  Before the checks across fields: a catalog entry that was left
    //  out would otherwise be reported as a model missing from the
    //  catalog, which sends the reader to the wrong line.
    const untaken = [];

    findUntakenKeys(rawConfig, result.output, [], untaken);

    if (untaken.length > 0) {
        throw new Error(untaken.join("\n"));
    }

    try {
        validateReferentialIntegrity(result.output);
    } catch (err) {
        throw new Error(`- ${err.message}`);
    }

    return result.output;
}

/**
 * Names each catalog model that a semantic profile also names as its
 * embedding model, one warning per model.
 *
 * An embedding model must never be in the catalog: anything there can
 * be sent a chat request, and an embedder cannot answer one. That
 * rule was kept only by `saxby config generate`, which a hand-written
 * file never met.
 *
 * Returns warnings and refuses nothing. A config with an embedder in
 * its catalog ran before this check, and an upgrade must not stop it.
 * The lines are for saxbyd to print each time it starts serving a
 * config, so the model is named and the choice stays the operator's,
 * as with a short API token.
 *
 * A semantic profile is the only place a config says a model is an
 * embedder, so one that no profile names is not seen here. The names
 * are compared as written. A profile that is not active counts: its
 * model is an embedder by the file's own word.
 * @param {Object} config - A validated config.
 * @returns {string[]} human-readable warnings
 */
export function describeCatalogEmbedders(config) {
    const profiles = config.semantic?.profiles ?? {};

    //  Model, then every profile that names it, in the file's order.
    const named = new Map();

    for (const [profileName, profile] of Object.entries(profiles)) {
        if (!Object.hasOwn(config.catalog, profile.model)) {
            continue;
        }

        const paths = named.get(profile.model) ?? [];

        paths.push(`semantic.profiles.${profileName}`);
        named.set(profile.model, paths);
    }

    const warnings = [];

    for (const [model, paths] of named) {
        warnings.push(
            `Catalog model '${model}' is also the embedding model of ` +
                `${paths.join(" and ")}. An embedding model cannot ` +
                `answer a chat request, and any catalog model can be ` +
                `sent one, by name or by routing. If '${model}' is an ` +
                `embedding model, take it out of the catalog. If it is ` +
                `a chat model, point the profile at an embedding model.`,
        );
    }

    return warnings;
}

/**
 * Names each `client_names` key that no client can have, one warning
 * per key, with the rule the key breaks.
 *
 * A friendly name is looked up by client signature, and a signature
 * is lowercase: under a key such as "OpenClaw" the name is never
 * used, and the log goes on showing the signature. Nothing said so.
 * The rule is the one a `client_routes` or `client_defaults` key is
 * refused by, and each line starts the way that refusal does.
 *
 * Returns warnings and refuses nothing, for the reason
 * describeCatalogEmbedders gives: a config with such a key ran
 * before this check, and an upgrade must not stop it. A name that
 * never applied also costs nothing but a label in the log, where a
 * route or a default that never applies does. The lines are for
 * saxbyd to print each time it starts serving a config.
 * @param {Object} config - A validated config.
 * @returns {string[]} human-readable warnings
 */
export function describeDeadClientNames(config) {
    const warnings = [];

    for (const key of Object.keys(config.client_names ?? {})) {
        const result = v.safeParse(ClientSignatureSchema, key);

        if (result.success) {
            continue;
        }

        warnings.push(
            `client_names.${key}: ${result.issues[0].message}. No ` +
                `client matches this key, so its name is never used ` +
                `and the log shows the client's own signature. Write ` +
                `the key as the signature, or take the entry out.`,
        );
    }

    return warnings;
}
