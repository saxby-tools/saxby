import { Command } from "@cliffy/command";
import { Checkbox, Confirm, Input, Select } from "@cliffy/prompt";
import { join } from "@std/path";
import * as v from "valibot";
import {
    getInstanceDir,
    PROXY_KIND_TAILSCALE_SERVE,
    resolveInstanceName,
    RUNNER_MLX,
    TAGS,
    TrustedProxySchema,
} from "@saxby/core";
import { ADAPTERS } from "../../adapters/index.js";
import {
    isEmbeddingModel,
    suggestCapabilities,
} from "../../capabilities/index.js";
import {
    PERSONA_DEFAULTS,
    suggestSemanticDefaults,
} from "../../personas/defaults.js";

const CONFIG_FILE_NAME = "config.jsonc"; // Default to JSONC
const INDENT = 4;

//  Owner-only from the start. The folder will hold the decision log,
//  so saxbyd's first boot should find nothing to tighten.
const MODE_DIR = 0o700;
const MODE_FILE = 0o600;

//  Instance 'default' keeps the port clients already point at. A named
//  instance is suggested the next one so a dev config made by
//  pressing Enter does not collide with the running service.
const DEFAULT_PORT = 11435;
const DEFAULT_INSTANCE_PORT = 11436;

// Comments injected above each top-level config key in the generated file.
// Keys absent here still render (see renderJsoncConfig) — they just render
// without a comment, so this map never causes fields to be dropped.
const HEADER_COMMENT = [
    "Saxby configuration file.",
    "Edit directly to add capabilities, exemplars, or custom personas.",
];

const CONFIG_COMMENTS = {
    listen_port: ["The port Saxby will listen on (default: 11435)."],
    listen_host: [
        "The address Saxby binds. 127.0.0.1 reaches this machine only;",
        "0.0.0.0 reaches every interface, which a container needs and",
        "saxbyd names at boot. Clients on other machines need the",
        "API token: saxby token.",
    ],
    allowed_hosts: [
        "Host names accepted besides localhost, 127.0.0.1, [::1] and",
        "host.docker.internal, such as a Compose service name.",
    ],
    upstream_url: ["Upstream OpenAI-compatible provider endpoint."],
    global_default_model: [
        "Fallback model used when no persona or capability matches.",
    ],
    catalog: [
        "Hardware model catalog.",
        "max_context was auto-detected from the backend via /api/show.",
        'Add capability tags (e.g. "TAG_MULTI_FILE") to a model\'s',
        '"capabilities" array to make it eligible for capability routing.',
    ],
    semantic: [
        "Semantic fallback routing configuration.",
        "WARNING: Changing the active model invalidates cached vectors",
        "and starts a new comparison epoch.",
    ],
    personas: [
        "Intent personas.",
        "tags are matched by Tier 2 when no catalog model claims them.",
        "exemplars train the Tier 3 semantic matcher.",
        "When a prompt misroutes, add an exemplar matching THAT",
        "phrasing — do not lower the threshold. A missing exemplar",
        "looks exactly like a threshold set too high.",
    ],
    log_prompts: [
        "Store the text of each prompt in the decision log.",
        "The log is a plain SQLite file in this folder. Anyone who can",
        "read the file reads every prompt stored in it, and whoever",
        "runs Saxby always can. With false, only a keyed hash is kept,",
        "which still groups repeats. Routing, tags and timings are",
        "logged either way.",
    ],
    log_proxy_users: [
        "Store who called through a trusted proxy in the decision log.",
        "A row that came through one always says which kind of proxy.",
        "False by default: the caller's login and tailnet address name",
        "a person or a device, so they are kept only when this is true.",
        "The display name is never stored.",
    ],
    forward_user_headers: [
        "Pass Open WebUI's X-OpenWebUI-User-* headers on to the backend.",
        "False by default: they name the person at the keyboard, and a",
        "local backend ignores them. Set true for a backend that meters",
        "or audits per user, such as LiteLLM.",
    ],
    client_defaults: [
        "Request fields Saxby fills in for one client when the request",
        "leaves them out, keyed by client signature: the User-Agent's",
        "product token, lowercased. Empty by default, and then nothing",
        "is added. The one field is reasoning_effort and the one value",
        '"none", e.g. { "leantype": { "reasoning_effort": "none" } }.',
    ],
    client_routes: [
        "Sends one client to one catalog model whenever it asks for",
        '"saxby", keyed by client signature like client_defaults. Empty',
        "by default, and then every request is routed by its content.",
        "A saxby/<model> name or a /command in the request still wins,",
        "and a request the model cannot take is refused, not sent",
        'elsewhere, e.g. { "leantype": "<a catalog key>" }.',
    ],
    trusted_proxies: [
        "Proxies allowed to pass requests in from other machines.",
        "Empty by default, and then every proxied request is refused.",
        "The one kind is Tailscale Serve, named by this machine's full",
        "tailnet name. Every request through it needs the API token:",
        "saxby token.",
    ],
};

/**
 * The models among `models` that Ollama serves on its MLX runner.
 * The memory broker does not take the backend's number for the size
 * of one of those, so the generated file says which they are
 * (describeMlxCatalog).
 * @param {string[]} models - Names as the backend lists them.
 * @param {Map<string, string>} runners - From the adapter's
 *     fetchRunners, keyed by canonical name.
 * @param {(name: string) => string} canonicalName
 * @returns {string[]}
 */
export function listMlxModels(models, runners, canonicalName) {
    return models.filter((model) =>
        runners.get(canonicalName(model)) === RUNNER_MLX
    );
}

/**
 * Comment lines for the catalog when it holds models on the MLX
 * runner. A comment and not a value: generate has no size for such a
 * model that the broker would take, and a made-up size_gib would be
 * trusted by it. The words hold for every Ollama build, one that
 * reports only what the runner holds and one that predicts.
 * @param {string[]} models - From listMlxModels.
 * @returns {string[]} Empty when there is nothing to say.
 */
export function describeMlxCatalog(models) {
    if (models.length === 0) {
        return [];
    }

    return [
        "These models run on Ollama's MLX runner:",
        ...models.map((model) => `  ${model}`),
        "The memory broker does not take the backend's number for their",
        "size: it may be only what that runner holds so far. Give each",
        '"size_gib", sized at the context length it is loaded with.',
        "Until then, saxby reserve refuses jobs while one is loaded.",
    ];
}

/**
 * Comment lines for the semantic section when the embedder is on the
 * MLX runner. The broker pins the active embedder, so this one
 * refuses jobs whether it is loaded or not. Worded like the catalog's
 * note, to hold for every Ollama build.
 * @param {string} model - The embedder.
 * @returns {string[]}
 */
export function describeMlxEmbedder(model) {
    return [
        `${model} runs on Ollama's MLX runner. The memory broker`,
        "holds space for the active embedder, and does not take the",
        "backend's number for its size: it may be only what that runner",
        'holds so far. Give its profile "size_gib", or saxby reserve',
        "refuses every job.",
    ];
}

//  The comment lines above one top-level key: the fixed ones, then
//  whatever generate found out about this backend.
function listComments(key, notes) {
    const fixed = CONFIG_COMMENTS[key] ?? [];
    const found = notes[key] ?? [];

    return [...fixed, ...found];
}

/**
 * Serializes a config payload to a commented JSONC string.
 *
 * The whole payload goes through JSON.stringify, so (a) every value is escaped
 * correctly and (b) every field is emitted whether or not we have a comment for
 * it — this never silently drops keys the schema/generator add later. Comments
 * are then injected above matching top-level keys. It is a pure formatter and
 * not a second authority on config shape.
 *
 * `notes` adds comment lines that depend on what generate found, such as
 * which models are on the MLX runner. They go under the fixed comment of the
 * same top-level key.
 *
 * @param {Object} payload
 * @param {Record<string, string[]>} [notes] - Extra comment lines by
 *     top-level key.
 * @returns {string}
 */
export function renderJsoncConfig(payload, notes = {}) {
    const json = JSON.stringify(payload, null, INDENT);
    const pad = " ".repeat(INDENT);
    // Match a top-level key only: exactly one indent, then "key":
    const topLevelKey = new RegExp(`^ {${INDENT}}"([^"]+)":`);

    const out = HEADER_COMMENT.map((c) => `// ${c}`);

    for (const line of json.split("\n")) {
        const match = line.match(topLevelKey);
        const comments = match ? listComments(match[1], notes) : [];

        if (comments.length > 0) {
            // Blank line between sections, but not right after the opening
            // brace.
            if (out[out.length - 1].trim() !== "{") out.push("");
            for (const c of comments) {
                out.push(`${pad}// ${c}`);
            }
        }
        out.push(line);
    }

    return out.join("\n") + "\n";
}

/**
 * Which runner serves each installed model, or no answer at all. A
 * backend that cannot say costs only the notes about the MLX runner,
 * so it is warned about and never stops a config from being written.
 * An adapter with no such method has no runners to tell apart, which
 * is an empty answer and nothing to warn about.
 * @param {import("@saxby/core").BackendAdapter} adapter
 * @param {string} url
 * @returns {Promise<Map<string, string>>}
 */
export async function readRunners(adapter, url) {
    if (typeof adapter.fetchRunners !== "function") {
        return new Map();
    }

    try {
        return await adapter.fetchRunners(url);
    } catch (err) {
        console.warn(
            `⚠️  Could not read which runner serves each model ` +
                `(${err.message}); the config will not say which models ` +
                `need size_gib.`,
        );

        return new Map();
    }
}

/**
 * "saxby, host.containers.internal" -> ["saxby", "host.containers.internal"].
 * @param {string | undefined} value
 * @returns {string[]}
 */
function parseNameList(value) {
    if (!value) {
        return [];
    }

    return value.split(",").map((name) => name.trim()).filter(Boolean);
}

/**
 * The prompt's validator for a tailnet name. The schema is the one
 * authority on what a proxy host looks like, so the answer is checked
 * against it rather than against a second regex kept here.
 * @param {string} value
 * @returns {true | string} true, or the message to show.
 */
export function checkProxyHost(value) {
    const result = v.safeParse(TrustedProxySchema, {
        kind: PROXY_KIND_TAILSCALE_SERVE,
        host: value.trim(),
    });

    if (result.success) {
        return true;
    }

    return result.issues[0].message;
}

/**
 * The trusted_proxies entry for Tailscale Serve on this machine.
 * @param {string} host - The machine's full tailnet name.
 * @returns {Array<{kind: string, host: string}>}
 */
export function buildTrustedProxies(host) {
    return [{ kind: PROXY_KIND_TAILSCALE_SERVE, host: host.trim() }];
}

/**
 * `saxby config generate`: detects the running backend, asks which
 * models fill each role and how the instance is exposed, and writes
 * the instance's config.jsonc. The flags cover what a prompt cannot
 * ask well: where the file goes, which backend URL to try, and the
 * bind address and Host names a container needs.
 */
export const generateCommand = new Command()
    .description("Interactively generate a Saxby configuration.")
    .option(
        "--stdout",
        "Print the generated config to standard output instead of saving.",
    )
    .option("-o, --out <path:string>", "Specify a custom output file path.")
    .option(
        "-f, --force",
        "Overwrite the file if it already exists without prompting.",
    )
    .option(
        "-H, --host <url:string>",
        "Override the backend host URL to target.",
    )
    .option(
        "--listen-host <address:string>",
        "Address saxbyd binds. Default 127.0.0.1; a container needs " +
            "0.0.0.0.",
    )
    .option(
        "--allowed-hosts <names:string>",
        "Comma-separated Host names to accept besides the local ones, " +
            "such as a Compose service name.",
    )
    .action(async (options) => {
        let instance;

        try {
            instance = resolveInstanceName(options.instance);
        } catch (err) {
            console.error(`❌ ${err.message}`);
            Deno.exit(1);
        }

        const configDir = getInstanceDir(instance);
        const targetPath = options.out || join(configDir, CONFIG_FILE_NAME);

        // 1. Overwrite Protection
        if (!options.stdout && !options.force) {
            try {
                await Deno.stat(targetPath);
                const overwrite = await Confirm.prompt({
                    message:
                        `⚠️  File already exists at ${targetPath}. Overwrite?`,
                    default: false,
                });
                if (!overwrite) {
                    console.log("❌ Aborted.");
                    Deno.exit(0);
                }
            } catch (err) {
                if (!(err instanceof Deno.errors.NotFound)) {
                    console.error(`❌ File system error: ${err.message}`);
                    Deno.exit(1);
                }
            }
        }

        // 2. Parallel Detection Scan across all registered adapters
        console.log("\n🔍 Scanning for local AI backends...");
        const detectionResults = await Promise.all(
            ADAPTERS.map(async (entry) => {
                const targetUrl = options.host || entry.adapter.defaultUrl;
                const isAlive = await entry.adapter.detect(targetUrl);
                return { entry, isAlive, targetUrl };
            }),
        );

        const activeAdapters = detectionResults.filter((r) => r.isAlive);

        if (activeAdapters.length === 0) {
            console.error("❌ Could not detect any active local AI backends.");
            if (options.host) {
                console.error(`Attempted target host: ${options.host}`);
            }
            console.error(
                "Please ensure your AI backend is running and try again.",
            );
            Deno.exit(1);
        }

        // 3. Select Active Adapter
        let selected = activeAdapters[0];

        if (activeAdapters.length > 1) {
            const choice = await Select.prompt({
                message: "Multiple local AI backends detected. " +
                    "Select one to configure:",
                options: activeAdapters.map((a) => ({
                    name: `${a.entry.adapter.displayName} (${a.targetUrl})`,
                    value: a.entry.adapter.id,
                })),
            });
            selected = activeAdapters.find((a) =>
                a.entry.adapter.id === choice
            );
        } else {
            console.log(
                `✅ Detected active backend: ` +
                    `${selected.entry.adapter.displayName} ` +
                    `(${selected.targetUrl})`,
            );
        }

        // 3.5 Prompt for the listen_port
        const defaultPort = instance ? DEFAULT_INSTANCE_PORT : DEFAULT_PORT;

        const listenPortInput = await Input.prompt({
            message: "What port should the Saxby proxy listen on?",
            default: String(defaultPort),
            validate: (value) => {
                const port = parseInt(value, 10);
                if (isNaN(port) || port < 1024 || port > 65535) {
                    return "Port must be a valid number " +
                        "between 1024 and 65535.";
                }
                return true; // Validation passed
            },
        });
        const parsedPort = parseInt(listenPortInput, 10);

        // 4. Run Generator & Build Payload
        let configPayload;

        //  Comment lines that depend on what the backend reports, by
        //  top-level key (renderJsoncConfig).
        const notes = {};

        try {
            // 4a. Get backend-specific data from the adapter
            const backendData = await selected.entry.generate(
                selected.targetUrl,
            );
            const { targetUrl, models } = backendData;

            //  An embedder cannot serve a completion, and any model
            //  picked below lands in the routing catalog, where it
            //  becomes a chat target. Keep embedders out of all three.
            const chatModels = models.filter((m) => !isEmbeddingModel(m));

            // 4b. Universal Prompts
            const globalDefault = await Select.prompt({
                message: "Global Fallback model (used when routing fails):",
                options: chatModels,
            });

            // 4b. Universal Persona Prompts
            const coderModel = await Select.prompt({
                message: "'Coder' persona model " +
                    "(optimized for code and refactoring):",
                options: chatModels,
            });

            const writerModel = await Select.prompt({
                message: "'Writer' persona model " +
                    "(optimized for prose and reasoning):",
                options: chatModels,
            });

            // 4c. Catalog Catch-all
            const baselineModels = new Set([
                globalDefault,
                coderModel,
                writerModel,
            ]);
            const remainingModels = chatModels.filter((m) =>
                !baselineModels.has(m)
            );

            let additionalModels = [];
            if (remainingModels.length > 0) {
                additionalModels = await Checkbox.prompt({
                    message:
                        "Select any additional models to add to the routing " +
                        "catalog (capabilities are manually tagged later):",
                    options: remainingModels,
                });
            }

            const uniqueModels = [...baselineModels, ...additionalModels];
            const catalog = {};

            console.log(
                "\n⚙️  Inspecting selected models for hardware " +
                    "specifications...",
            );
            for (const model of uniqueModels) {
                const details = await selected.entry.adapter.fetchModelDetails(
                    model,
                    targetUrl,
                );

                const suggested = suggestCapabilities(model);
                const tags = [...suggested.tags];

                //  Requirements come from the backend, not the name.
                if (details.vision) {
                    tags.push(TAGS.VISION);
                }

                if (details.audio) {
                    tags.push(TAGS.AUDIO);
                }

                catalog[model] = {
                    name: model,
                    max_context: details.max_context,
                    capabilities: tags,
                };

                if (tags.length > 0) {
                    console.log(
                        `   ${model}: ${tags.join(", ")}` +
                            (suggested.why ? `  (${suggested.why})` : ""),
                    );
                }

                if (tags.length === 0) {
                    console.log(
                        `   ${model}: no capability match — tag it by ` +
                            `hand in config.jsonc if it should route.`,
                    );
                }
            }

            //  size_gib is never written here: generate cannot work
            //  out what a model on the MLX runner grows to, so it
            //  says which models need one and leaves the number to
            //  the operator.
            const runners = await readRunners(
                selected.entry.adapter,
                targetUrl,
            );

            const mlxModels = listMlxModels(
                uniqueModels,
                runners,
                selected.entry.adapter.canonicalName,
            );

            if (mlxModels.length > 0) {
                console.log(
                    `\n🧮 On Ollama's MLX runner: ${mlxModels.join(", ")}`,
                );
                console.log(
                    `   The memory broker needs "size_gib" for each ` +
                        `before saxby reserve runs a job beside it. ` +
                        `See the catalog's comment in config.jsonc.`,
                );
            }

            notes.catalog = describeMlxCatalog(mlxModels);

            // 4d. Semantic Fallback Prompts
            console.log("\n🧠 Configuring Embedded Semantic Fallback...");

            const configureSemantic = await Confirm.prompt({
                message:
                    "Configure a Semantic Fallback model now? (Requires a " +
                    "dedicated embedding model like bge-m3 or " +
                    "nomic-embed-text)",
                default: false,
            });

            let semanticConfig = undefined;

            if (configureSemantic) {
                const semanticModel = await Select.prompt({
                    message: "Select the semantic fallback model:",
                    options: models,
                });

                const semanticDefaults = suggestSemanticDefaults(semanticModel);

                //  An unrecognised embedder gets no dim default, so
                //  the prompt's validator forces a real answer rather
                //  than accepting a plausible guess. A wrong dim makes
                //  every cached vector incomparable.
                const defaultDim = semanticDefaults.dim === null
                    ? ""
                    : String(semanticDefaults.dim);

                const defaultThreshold = String(semanticDefaults.threshold);

                const semanticDimInput = await Input.prompt({
                    message: `Vector dimensions for ${semanticModel}? ` +
                        "(e.g., 1024 for bge-m3):",
                    default: defaultDim,
                    validate: (v) =>
                        !isNaN(parseInt(v, 10)) || "Must be a valid integer.",
                });

                const semanticThresholdInput = await Input.prompt({
                    message: `Confidence threshold for ${semanticModel}? ` +
                        "(0.0 to 1.0):",
                    default: defaultThreshold,
                    validate: (v) => {
                        const parsed = parseFloat(v);
                        return (!isNaN(parsed) && parsed > 0 && parsed < 1) ||
                            "Must be a float between 0.0 and 1.0.";
                    },
                });

                semanticConfig = {
                    active: semanticModel,
                    profiles: {
                        [semanticModel]: {
                            model: semanticModel,
                            dim: parseInt(semanticDimInput, 10),
                            threshold: parseFloat(semanticThresholdInput),
                        },
                    },
                };

                const embedderOnMlx = listMlxModels(
                    [semanticModel],
                    runners,
                    selected.entry.adapter.canonicalName,
                );

                if (embedderOnMlx.length > 0) {
                    notes.semantic = describeMlxEmbedder(semanticModel);
                }
            }

            // 4d-ter. Prompt text in the decision log. Off unless asked:
            // the file is readable by whoever can read the folder.
            const logPrompts = await Confirm.prompt({
                message: "Store prompt text in the decision log? " +
                    "(Anyone who can read the file can read every prompt.)",
                default: false,
            });

            // 4d-quater. Tailscale Serve. Off unless asked: naming a
            // proxy lets other machines in. The name is typed, never
            // read from `tailscale`: Saxby does not manage the tools
            // around it.
            const useTailscaleServe = await Confirm.prompt({
                message: "Let your other devices in through Tailscale " +
                    "Serve? (Each needs the API token: saxby token.)",
                default: false,
            });

            let trustedProxies = [];

            if (useTailscaleServe) {
                const tailnetName = await Input.prompt({
                    message: "This machine's full tailnet name, as " +
                        "clients reach it (e.g. my-mac.my-tailnet.ts.net):",
                    validate: checkProxyHost,
                });

                trustedProxies = buildTrustedProxies(tailnetName);
            }

            // 4d-bis. Build personas from curated presets
            //  general takes the global default: it IS the fallback
            //  persona, so it needs no prompt of its own.
            const personaModels = {
                coder: coderModel,
                writer: writerModel,
                general: globalDefault,
            };

            const personas = {};

            for (const [name, preset] of Object.entries(PERSONA_DEFAULTS)) {
                personas[name] = {
                    description: preset.description,
                    tags: preset.tags,
                    exemplars: preset.exemplars,
                    default_model: personaModels[name],
                };
            }

            //  Flags only, never prompted: the defaults are right on a
            //  machine, and a container's first run passes both.
            const allowedHosts = parseNameList(options.allowedHosts);

            // 4e. Construct Final Payload
            configPayload = {
                // parsedPort is captured from the Input.prompt in step 3.5
                listen_port: isNaN(parsedPort) ? defaultPort : parsedPort,
                ...(options.listenHost
                    ? { listen_host: options.listenHost }
                    : {}),
                ...(allowedHosts.length > 0
                    ? { allowed_hosts: allowedHosts }
                    : {}),
                upstream_url: targetUrl,
                global_default_model: globalDefault,
                catalog,
                ...(semanticConfig ? { semantic: semanticConfig } : {}),
                personas,
                //  Written either way, so the file shows the choice.
                log_prompts: logPrompts,
                //  Written off, not asked: with no proxy trusted it
                //  does nothing, and the comment above it says what
                //  flipping it stores.
                log_proxy_users: false,
                //  Written off, not asked: the default is right for a
                //  local backend, and the comment above it says when
                //  to flip it.
                forward_user_headers: false,
                //  Written empty when off, so the file says the keys
                //  exist and the comments above them say what they do.
                //  client_defaults is never filled in here: it names a
                //  client, and generate knows none.
                client_defaults: {},
                //  Empty for the same reason: a route names a client.
                client_routes: {},
                trusted_proxies: trustedProxies,
            };
        } catch (err) {
            console.error(`❌ Generator Error: ${err.message}`);
            Deno.exit(1);
        }

        const jsoncString = renderJsoncConfig(configPayload, notes);

        // 5. Output or Save
        if (options.stdout) {
            console.log("\n" + jsoncString);
            return;
        }

        const targetDir = targetPath.substring(0, targetPath.lastIndexOf("/"));

        if (targetDir) {
            await Deno.mkdir(targetDir, { recursive: true, mode: MODE_DIR });
        }

        await Deno.writeTextFile(targetPath, jsoncString, { mode: MODE_FILE });
        console.log(`\n🎉 Success! Configuration saved to: ${targetPath}`);
    });
