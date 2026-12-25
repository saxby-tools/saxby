import { assert, assertEquals } from "@std/assert";
import { parse as parseJsonc } from "@std/jsonc";
import { PROXY_KIND_TAILSCALE_SERVE, validateConfig } from "@saxby/core";
import {
    buildTrustedProxies,
    checkProxyHost,
    describeMlxCatalog,
    describeMlxEmbedder,
    listMlxModels,
    readRunners,
    renderJsoncConfig,
} from "./generate.js";

//  =====================================================================
//  Harness
//  =====================================================================
//  The smallest payload generate writes, with the prompts answered
//  the way pressing Enter answers them. Nothing here opens a
//  terminal: the prompts are not run, only what they produce.

const MODEL = "fixture-model";
const TAILNET_NAME = "my-mac.my-tailnet.ts.net";

const FRESH_PAYLOAD = {
    listen_port: 11435,
    upstream_url: "http://127.0.0.1:11434",
    global_default_model: MODEL,
    catalog: {
        [MODEL]: { name: MODEL, max_context: 8192, capabilities: [] },
    },
    personas: {},
    log_prompts: false,
    log_proxy_users: false,
    forward_user_headers: false,
    client_defaults: {},
    client_routes: {},
    trusted_proxies: [],
};

//  What loadConfig does to the file, minus the file.
function loadRendered(payload) {
    return validateConfig(parseJsonc(renderJsoncConfig(payload)));
}

//  The comment lines directly above a top-level key, or [] when the
//  key has none.
function commentAbove(rendered, key) {
    const lines = rendered.split("\n");
    const at = lines.findIndex((line) => line.startsWith(`    "${key}":`));

    assert(at >= 0, `${key} is not in the rendered file`);

    const comments = [];

    for (let i = at - 1; i >= 0; i -= 1) {
        if (!lines[i].trim().startsWith("//")) {
            break;
        }

        comments.unshift(lines[i].trim());
    }

    return comments;
}

//  =====================================================================
//  A fresh config keeps both off
//  =====================================================================

Deno.test("fresh config — both keys are written off and it loads", () => {
    const config = loadRendered(FRESH_PAYLOAD);

    assertEquals(config.trusted_proxies, []);
    assertEquals(config.client_defaults, {});
});

Deno.test("fresh config — the file says both keys exist", () => {
    const rendered = renderJsoncConfig(FRESH_PAYLOAD);

    for (const key of ["trusted_proxies", "client_defaults"]) {
        const comments = commentAbove(rendered, key);

        assert(comments.length > 0, `${key} has no comment above it`);
        assert(
            comments.some((line) => line.includes("Empty")),
            `${key}'s comment does not say it is off`,
        );
    }
});

Deno.test("fresh config — client routes are written empty, and why", () => {
    const config = loadRendered(FRESH_PAYLOAD);
    const comments = commentAbove(
        renderJsoncConfig(FRESH_PAYLOAD),
        "client_routes",
    );

    assertEquals(config.client_routes, {});
    assert(
        comments.some((line) => line.includes("Empty")),
        "client_routes's comment does not say it is off",
    );
});

Deno.test("fresh config — proxied callers are written off, and why", () => {
    const config = loadRendered(FRESH_PAYLOAD);
    const comments = commentAbove(
        renderJsoncConfig(FRESH_PAYLOAD),
        "log_proxy_users",
    );

    assertEquals(config.log_proxy_users, false);
    assert(
        comments.some((line) => line.includes("False by default")),
        "log_proxy_users's comment does not say it is off",
    );
});

Deno.test("fresh config — user headers are written off, and why", () => {
    const config = loadRendered(FRESH_PAYLOAD);
    const comments = commentAbove(
        renderJsoncConfig(FRESH_PAYLOAD),
        "forward_user_headers",
    );

    assertEquals(config.forward_user_headers, false);
    assert(
        comments.some((line) => line.includes("False by default")),
        "forward_user_headers's comment does not say it is off",
    );
});

//  =====================================================================
//  Answering Yes writes one Tailscale Serve proxy
//  =====================================================================

Deno.test("tailnet name — one Serve entry is written and loads", () => {
    const config = loadRendered({
        ...FRESH_PAYLOAD,
        trusted_proxies: buildTrustedProxies(TAILNET_NAME),
    });

    assertEquals(config.trusted_proxies, [
        { kind: PROXY_KIND_TAILSCALE_SERVE, host: TAILNET_NAME },
    ]);
});

Deno.test("tailnet name — surrounding whitespace is dropped", () => {
    assertEquals(buildTrustedProxies(`  ${TAILNET_NAME}\n`), [
        { kind: PROXY_KIND_TAILSCALE_SERVE, host: TAILNET_NAME },
    ]);
});

//  =====================================================================
//  The prompt accepts only what the schema accepts
//  =====================================================================

Deno.test("prompt — a bare tailnet name passes", () => {
    assertEquals(checkProxyHost(TAILNET_NAME), true);
    assertEquals(checkProxyHost(`  ${TAILNET_NAME} `), true);
});

const REFUSED = [
    `https://${TAILNET_NAME}`,
    `${TAILNET_NAME}:11435`,
    `${TAILNET_NAME}/v1`,
    "",
];

for (const value of REFUSED) {
    Deno.test(`prompt — '${value}' is refused with a reason`, () => {
        const answer = checkProxyHost(value);

        assertEquals(typeof answer, "string");
        assert(answer.length > 0, "the reason is empty");
    });
}

//  =====================================================================
//  Models on the MLX runner get a comment, never a size
//  =====================================================================
//  The memory broker does not take the backend's number for the size
//  of a model on Ollama's MLX runner, and generate has no number of
//  its own to give. So it writes no size_gib and says which models
//  need one, where the operator will set it.

const MLX_MODEL = "fixture-mlx:27b";
const MLX_EMBEDDER = "fixture-embed";

const MLX_PAYLOAD = {
    ...FRESH_PAYLOAD,
    catalog: {
        ...FRESH_PAYLOAD.catalog,
        [MLX_MODEL]: { name: MLX_MODEL, max_context: 8192, capabilities: [] },
    },
    semantic: {
        active: MLX_EMBEDDER,
        profiles: {
            [MLX_EMBEDDER]: { model: MLX_EMBEDDER, dim: 1024, threshold: 0.5 },
        },
    },
};

//  Keyed the way the backend adapter spells names.
const RUNNERS = new Map([
    [MLX_MODEL, "mlx"],
    [`${MLX_EMBEDDER}:latest`, "mlx"],
    [`${MODEL}:latest`, "llamacpp"],
]);

function canonicalName(name) {
    return name.includes(":") ? name : `${name}:latest`;
}

Deno.test("mlx — only models on the MLX runner are picked", () => {
    const picked = listMlxModels(
        [MODEL, MLX_MODEL, MLX_EMBEDDER, "fixture-unlisted:1b"],
        RUNNERS,
        canonicalName,
    );

    assertEquals(picked, [MLX_MODEL, MLX_EMBEDDER]);
});

Deno.test("mlx — a backend that names no runner picks none", () => {
    assertEquals(
        listMlxModels([MODEL, MLX_MODEL], new Map(), canonicalName),
        [],
    );
    assertEquals(describeMlxCatalog([]), []);
});

Deno.test("mlx — the catalog's comment names each model", () => {
    const rendered = renderJsoncConfig(MLX_PAYLOAD, {
        catalog: describeMlxCatalog([MLX_MODEL]),
    });

    const comments = commentAbove(rendered, "catalog");

    //  The fixed comment stays, with the note under it.
    assertEquals(comments[0], "// Hardware model catalog.");
    assert(comments.includes(`//   ${MLX_MODEL}`));
    assert(comments.some((line) => line.includes("Ollama's MLX runner")));
    assert(comments.some((line) => line.includes('"size_gib"')));
});

Deno.test("mlx — the notes are comments and change no value", () => {
    //  The payload here is built by hand, so this cannot show what
    //  the wizard puts in one. It shows what the notes do to a file:
    //  nothing but comments. With them the file loads to the same
    //  config as without, so a note never turns into a size_gib.
    const noted = renderJsoncConfig(MLX_PAYLOAD, {
        catalog: describeMlxCatalog([MLX_MODEL]),
        semantic: describeMlxEmbedder(MLX_EMBEDDER),
    });

    const plain = renderJsoncConfig(MLX_PAYLOAD);

    assert(noted !== plain);
    assertEquals(
        validateConfig(parseJsonc(noted)),
        validateConfig(parseJsonc(plain)),
    );
});

Deno.test("mlx — an embedder on the MLX runner is named too", () => {
    const rendered = renderJsoncConfig(MLX_PAYLOAD, {
        semantic: describeMlxEmbedder(MLX_EMBEDDER),
    });

    const comments = commentAbove(rendered, "semantic");

    assertEquals(comments[0], "// Semantic fallback routing configuration.");
    assert(comments.some((line) => line.startsWith(`// ${MLX_EMBEDDER} runs`)));
    assert(comments.some((line) => line.includes('"size_gib"')));
});

Deno.test("mlx — with nothing found the file is as it always was", () => {
    assertEquals(
        renderJsoncConfig(MLX_PAYLOAD, { catalog: describeMlxCatalog([]) }),
        renderJsoncConfig(MLX_PAYLOAD),
    );
});

Deno.test("mlx — every comment line fits in 80 columns", () => {
    const rendered = renderJsoncConfig(MLX_PAYLOAD, {
        catalog: describeMlxCatalog([MLX_MODEL]),
        semantic: describeMlxEmbedder(MLX_EMBEDDER),
    });

    const long = rendered
        .split("\n")
        .filter((line) => line.trim().startsWith("//"))
        .filter((line) => line.length > 80);

    assertEquals(long, []);
});

//  =====================================================================
//  Reading the runners never stops a config from being written
//  =====================================================================

//  Runs fn with console.warn captured, and returns what it warned.
async function warnings(fn) {
    const warn = console.warn;
    const lines = [];

    console.warn = (line) => lines.push(line);

    try {
        await fn();
    } finally {
        console.warn = warn;
    }

    return lines;
}

Deno.test("runners — an adapter's answer is passed through", async () => {
    const adapter = {
        fetchRunners: (url) => Promise.resolve(new Map([[url, "mlx"]])),
    };

    const got = await readRunners(adapter, "http://ollama.test");

    assertEquals([...got], [["http://ollama.test", "mlx"]]);
});

Deno.test("runners — a failed read warns and names no model", async () => {
    const adapter = {
        fetchRunners: () => Promise.reject(new Error("HTTP 500 for /api/tags")),
    };

    let got = null;

    const warned = await warnings(async () => {
        got = await readRunners(adapter, "http://ollama.test");
    });

    assertEquals(got.size, 0);
    assertEquals(warned.length, 1);
    assert(warned[0].includes("HTTP 500 for /api/tags"));
});

Deno.test("runners — an adapter with no such method is silent", async () => {
    let got = null;

    const warned = await warnings(async () => {
        got = await readRunners({}, "http://ollama.test");
    });

    //  No runners to tell apart is an empty answer, not a failure.
    assertEquals(got.size, 0);
    assertEquals(warned, []);
});
