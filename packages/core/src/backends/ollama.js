import { describeFetchError } from "../utils/fetch-error.js";

const DEFAULT_MAX_CONTEXT = 4096;

//  /api/ps answers from the scheduler's memory and never loads a
//  model, so a short timeout only cuts off a backend that is stuck.
const RESIDENCY_TIMEOUT_MS = 2000;

//  /api/tags reads every installed model's manifest from disk, so it
//  is slower than /api/ps and gets a longer wait. It loads no model.
const RUNNERS_TIMEOUT_MS = 3000;

//  Ollama reads a name without a tag as the `latest` tag.
const DEFAULT_TAG = "latest";

/**
 * Ollama's name for its MLX runner, as /api/ps, /api/tags and
 * /api/show spell it. The other two are "ggml" and "llamacpp".
 *
 * The memory broker treats this one apart, because of what size_vram
 * means for a model on it, which depends on the build:
 *
 *   stock       the runner's last reading of what it holds. Ollama
 *               pings the runner each time /api/ps is asked and keeps
 *               the last answer that came back, so a runner too busy
 *               to answer leaves an older number. Right after a load
 *               it is the weights, and it grows as the caches fill.
 *   predicting  with upstream pull request 19419, the larger of that
 *               reading and a prediction made at load of the size
 *               once the caches fill. Not merged; the reference
 *               machine's build carries it as a patch.
 *
 * Nothing in the answer says which kind a number is, so the broker
 * takes neither for the model's size (broker.js, isUnsized).
 *
 * Read in Ollama's source at v0.40.25 and in the pull request's
 * patch. Not watched on a loaded model.
 */
export const RUNNER_MLX = "mlx";

/**
 * The name Ollama itself would use: `bge-m3` and `bge-m3:latest` are
 * one model. Only the last path segment can hold the tag, because a
 * registry host may carry a port (`localhost:5000/model`).
 * @param {string} name
 * @returns {string}
 */
function canonicalOllamaName(name) {
    const lastSegment = name.slice(name.lastIndexOf("/") + 1);

    if (lastSegment.includes(":")) {
        return name;
    }

    return `${name}:${DEFAULT_TAG}`;
}

//  One /api/ps entry. size_vram is the part of the model in GPU
//  memory, which is what the wired ceiling limits; `size` also counts
//  layers spilled to the CPU. A missing or negative size is refused
//  rather than read as zero: the broker treats an unreadable answer
//  as unknown, never as free memory.
//
//  `partial` says the two differ: some of the model sits in CPU
//  memory, so size_vram is what it holds on the GPU now, not what it
//  needs when it loads whole. A missing `size` counts as partial, since
//  nothing then says the load was whole.
function isPartialLoad(entry) {
    if (!Number.isFinite(entry.size)) {
        return true;
    }

    return entry.size_vram < entry.size;
}

//  Which runner Ollama says serves a model: `runner` on an /api/ps
//  entry, `details.runner` on an /api/tags one. Ollama has named it
//  since v0.40.0; an older one sends no such field. That reads as
//  null, and is never guessed from the model's name or format.
function readRunner(value) {
    if (typeof value !== "string") {
        return null;
    }

    if (value === "") {
        return null;
    }

    return value;
}

function readLoadedModel(entry) {
    if (typeof entry?.name !== "string") {
        throw new Error("Ollama's /api/ps listed a model with no name.");
    }

    if (!Number.isFinite(entry.size_vram)) {
        throw new Error(
            `Ollama's /api/ps gave no size_vram for '${entry.name}'.`,
        );
    }

    if (entry.size_vram < 0) {
        throw new Error(
            `Ollama's /api/ps gave a negative size_vram for ` +
                `'${entry.name}'.`,
        );
    }

    return {
        name: canonicalOllamaName(entry.name),
        bytes: entry.size_vram,
        partial: isPartialLoad(entry),
        runner: readRunner(entry.runner),
    };
}

//  One /api/tags entry, added to the map of runners by name. A model
//  Ollama names no runner for is left out, which reads as "not said".
//
//  Ollama's API allows one tag to list a row per runner, when the tag
//  holds a build of the model for each (api/types.go, ModelDetails).
//  If the rows disagree the MLX one is kept: it is the runner whose
//  size cannot be trusted, and /api/ps says which one holds the model
//  once it is loaded.
function noteRunner(runners, entry) {
    if (typeof entry?.name !== "string") {
        throw new Error("Ollama's /api/tags listed a model with no name.");
    }

    const runner = readRunner(entry.details?.runner);

    if (runner === null) {
        return;
    }

    const name = canonicalOllamaName(entry.name);

    if (runners.get(name) === RUNNER_MLX) {
        return;
    }

    runners.set(name, runner);
}

/**
 * The Ollama backend: inventory and model details for `saxby config
 * generate`, and what is loaded for the memory broker. Static only,
 * so a registry holds the class itself and nothing is constructed.
 */
export class OllamaAdapter {
    /** The short name code picks this backend by. */
    static id = "ollama";

    /** The name shown to people. */
    static displayName = "Ollama";

    /** Where Ollama listens unless a caller passes another URL. */
    static defaultUrl = "http://127.0.0.1:11434";

    /**
     * Checks whether an *Ollama* instance is alive at the target URL.
     *
     * Probes the Ollama-specific `/api/version` endpoint rather than the bare
     * root, so a non-Ollama server (vLLM, LM Studio) that answers 2xx on `/`
     * isn't mis-claimed as Ollama. This matters once more than one adapter is
     * registered and `--host` points them all at the same URL.
     *
     * @param {string} [url=this.defaultUrl]
     * @returns {Promise<boolean>}
     */
    static async detect(url = this.defaultUrl) {
        try {
            const res = await fetch(`${url}/api/version`, {
                signal: AbortSignal.timeout(1000), // 1s hard timeout
            });
            return res.ok;
        } catch {
            return false;
        }
    }

    /**
     * Fetches installed model tags from the target host.
     *
     * Throws when the host is unreachable or the API errors, so callers can
     * distinguish "couldn't reach Ollama" from "Ollama is up but has no models"
     * (the latter returns an empty array).
     *
     * @param {string} [url=this.defaultUrl]
     * @returns {Promise<string[]>}
     */
    static async fetchInventory(url = this.defaultUrl) {
        let res;
        try {
            res = await fetch(`${url}/api/tags`, {
                signal: AbortSignal.timeout(3000),
            });
        } catch (err) {
            throw new Error(`Could not reach Ollama at ${url}: ${err.message}`);
        }

        if (!res.ok) {
            throw new Error(
                `Ollama at ${url} returned HTTP ${res.status} ` +
                    "while fetching model tags.",
            );
        }

        const data = await res.json();
        return (data.models ?? []).map((m) => m.name);
    }

    /**
     * Inspects a specific model via /api/show to pull its real context length
     * and whether it accepts images and audio.
     *
     * Degrades gracefully to a default rather than throwing — one model that
     * fails to introspect shouldn't abort config generation. Warns on fallback
     * (to stderr, so it's pipe-safe with `--stdout`) so the user knows that
     * entry's max_context is a guess, not a measurement. A model that cannot
     * be inspected is reported as taking neither images nor audio: those are
     * requirements, and an unclaimed requirement is refused, not misrouted.
     *
     * @param {string} modelName
     * @param {string} [url=this.defaultUrl]
     * @returns {Promise<import("./index.js").ModelDetails>}
     */
    static async fetchModelDetails(modelName, url = this.defaultUrl) {
        const fallback = {
            max_context: DEFAULT_MAX_CONTEXT,
            vision: false,
            audio: false,
        };

        try {
            const res = await fetch(`${url}/api/show`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: modelName }),
                signal: AbortSignal.timeout(3000),
            });

            if (!res.ok) {
                console.warn(
                    `⚠️  Could not inspect '${modelName}' ` +
                        `(HTTP ${res.status}); ` +
                        `defaulting max_context to ${DEFAULT_MAX_CONTEXT}.`,
                );
                return fallback;
            }

            const data = await res.json();
            const modelInfo = data.model_info || {};

            // What the model accepts comes from what Ollama reports, never
            // from its name: one family can ship sizes with and without
            // vision or audio.
            const capabilities = data.capabilities ?? [];
            const inputs = {
                vision: capabilities.includes("vision"),
                audio: capabilities.includes("audio"),
            };

            // Context length is arch-prefixed (e.g. 'qwen2.context_length'),
            // so match by suffix rather than a hardcoded key.
            const contextKey = Object.keys(modelInfo).find((k) =>
                k.endsWith(".context_length")
            );

            const maxContext = contextKey ? Number(modelInfo[contextKey]) : NaN;

            if (Number.isNaN(maxContext) || maxContext <= 0) {
                console.warn(
                    `⚠️  '${modelName}' did not report a context length; ` +
                        `defaulting max_context to ${DEFAULT_MAX_CONTEXT}.`,
                );
                return { ...inputs, max_context: DEFAULT_MAX_CONTEXT };
            }

            return { ...inputs, max_context: maxContext };
        } catch (err) {
            console.warn(
                `⚠️  Failed to inspect '${modelName}' (${err.message}); ` +
                    `defaulting max_context to ${DEFAULT_MAX_CONTEXT}.`,
            );
            return fallback;
        }
    }

    /**
     * The name this backend would use for a model, so a catalog key,
     * a raw request and an /api/ps entry compare equal.
     * @param {string} name
     * @returns {string}
     */
    static canonicalName(name) {
        return canonicalOllamaName(name);
    }

    /**
     * What is loaded right now, how much GPU memory each model holds
     * and which runner holds it, from Ollama's native /api/ps.
     *
     * Throws when Ollama cannot be asked or answers in a shape it does
     * not recognise. An empty array means Ollama answered and has
     * nothing loaded; the broker must be able to tell those apart.
     *
     * @param {string} [url=this.defaultUrl]
     * @returns {Promise<import("./index.js").LoadedModel[]>}
     */
    static async fetchResidency(url = this.defaultUrl) {
        let res;

        try {
            res = await fetch(`${url}/api/ps`, {
                signal: AbortSignal.timeout(RESIDENCY_TIMEOUT_MS),
            });
        } catch (err) {
            throw new Error(
                `Could not reach Ollama at ${url}: ${describeFetchError(err)}`,
            );
        }

        if (!res.ok) {
            await res.body?.cancel();

            throw new Error(
                `Ollama at ${url} returned HTTP ${res.status} for /api/ps.`,
            );
        }

        const data = await res.json();

        if (!Array.isArray(data?.models)) {
            throw new Error(
                `Ollama at ${url} sent /api/ps with no models list.`,
            );
        }

        return data.models.map(readLoadedModel);
    }

    /**
     * Which runner serves each installed model, loaded or not, from
     * Ollama's native /api/tags: a Map of canonical name to "mlx",
     * "ggml" or "llamacpp". It loads nothing.
     *
     * /api/tags is asked, not /api/show, because it fills in the
     * runner for a model pulled before Ollama recorded one, and
     * /api/show leaves that model's runner out.
     *
     * Throws when Ollama cannot be asked or answers in a shape it does
     * not recognise. An empty Map means Ollama answered and named no
     * runner, as a version before v0.40.0 does; the broker must be
     * able to tell "not said" from "not asked".
     *
     * @param {string} [url=this.defaultUrl]
     * @returns {Promise<Map<string, string>>}
     */
    static async fetchRunners(url = this.defaultUrl) {
        let res;

        try {
            res = await fetch(`${url}/api/tags`, {
                signal: AbortSignal.timeout(RUNNERS_TIMEOUT_MS),
            });
        } catch (err) {
            //  Names the call, as the HTTP error below does: /api/ps
            //  can answer while this one times out, and the reason
            //  must say which of the two did not.
            throw new Error(
                `Could not reach Ollama at ${url} for /api/tags: ` +
                    describeFetchError(err),
            );
        }

        if (!res.ok) {
            await res.body?.cancel();

            throw new Error(
                `Ollama at ${url} returned HTTP ${res.status} for /api/tags.`,
            );
        }

        const data = await res.json();

        if (!Array.isArray(data?.models)) {
            throw new Error(
                `Ollama at ${url} sent /api/tags with no models list.`,
            );
        }

        const runners = new Map();

        for (const entry of data.models) {
            noteRunner(runners, entry);
        }

        return runners;
    }
}
