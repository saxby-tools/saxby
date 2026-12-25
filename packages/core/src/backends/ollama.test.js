import { assertEquals, assertRejects } from "@std/assert";
import { OllamaAdapter } from "./ollama.js";

//  =====================================================================
//  fetchModelDetails
//  =====================================================================
//  Image and audio support are requirements, so they must come from
//  what Ollama reports for this exact model. These cases use real
//  /api/show capability lists from 2026-10-26.

const URL = "http://ollama.test";

function stubShow(response) {
    const original = globalThis.fetch;

    globalThis.fetch = () => {
        if (response instanceof Error) {
            return Promise.reject(response);
        }

        return Promise.resolve(Response.json(response.body, {
            status: response.status ?? 200,
        }));
    };

    return () => {
        globalThis.fetch = original;
    };
}

function quietly(fn) {
    const warn = console.warn;
    console.warn = () => {};

    return fn().finally(() => {
        console.warn = warn;
    });
}

async function details(response) {
    const restore = stubShow(response);

    try {
        return await quietly(() =>
            OllamaAdapter.fetchModelDetails("model", URL)
        );
    } finally {
        restore();
    }
}

Deno.test("a vision model reports vision but not audio", async () => {
    const got = await details({
        body: {
            capabilities: ["completion", "vision", "tools", "thinking"],
            model_info: { "gemma4.context_length": 262144 },
        },
    });

    assertEquals(got, { max_context: 262144, vision: true, audio: false });
});

Deno.test("an audio model reports audio", async () => {
    const got = await details({
        body: {
            capabilities: ["completion", "vision", "audio"],
            model_info: { "gemma4.context_length": 131072 },
        },
    });

    assertEquals(got, { max_context: 131072, vision: true, audio: true });
});

Deno.test("a text-only model reports neither", async () => {
    const got = await details({
        body: {
            capabilities: ["completion", "tools"],
            model_info: { "granitehybrid.context_length": 1048576 },
        },
    });

    assertEquals(got, { max_context: 1048576, vision: false, audio: false });
});

Deno.test("no capabilities list reports neither", async () => {
    const got = await details({
        body: { model_info: { "llama.context_length": 8192 } },
    });

    assertEquals(got, { max_context: 8192, vision: false, audio: false });
});

Deno.test("capabilities survive a missing context length", async () => {
    const got = await details({
        body: { capabilities: ["completion", "vision"], model_info: {} },
    });

    assertEquals(got, { max_context: 4096, vision: true, audio: false });
});

Deno.test("an HTTP error claims nothing", async () => {
    const got = await details({ status: 404, body: { error: "not found" } });

    assertEquals(got, { max_context: 4096, vision: false, audio: false });
});

Deno.test("an unreachable backend claims nothing", async () => {
    const got = await details(new TypeError("connection refused"));

    assertEquals(got, { max_context: 4096, vision: false, audio: false });
});

//  =====================================================================
//  fetchResidency
//  =====================================================================
//  The memory broker budgets with these sizes, so an answer it cannot
//  read must throw rather than look like free memory. The fixture is
//  a real /api/ps answer from 2026-10-27, trimmed to the fields read.

const PS_QWEN = {
    name: "qwen3.8:27b",
    model: "qwen3.8:27b",
    size: 27490963176,
    size_vram: 27490963176,
    context_length: 32768,
    runner: "mlx",
};

async function residency(response) {
    const restore = stubShow(response);

    try {
        return await OllamaAdapter.fetchResidency(URL);
    } finally {
        restore();
    }
}

Deno.test("residency reads each model's GPU size", async () => {
    const got = await residency({ body: { models: [PS_QWEN] } });

    assertEquals(got, [{
        name: "qwen3.8:27b",
        bytes: 27490963176,
        partial: false,
        runner: "mlx",
    }]);
});

Deno.test("residency marks a model Ollama spilled to the CPU", async () => {
    const got = await residency({
        body: { models: [{ ...PS_QWEN, size_vram: 20000000000 }] },
    });

    assertEquals(got[0].bytes, 20000000000);
    assertEquals(got[0].partial, true);
});

Deno.test("residency treats a missing size as a partial load", async () => {
    const got = await residency({
        body: { models: [{ name: "qwen3.8:27b", size_vram: 27490963176 }] },
    });

    assertEquals(got[0].partial, true);
});

Deno.test("residency spells an untagged name as Ollama does", async () => {
    const got = await residency({
        body: {
            models: [{ name: "bge-m3", size: 689000000, size_vram: 689000000 }],
        },
    });

    assertEquals(got, [{
        name: "bge-m3:latest",
        bytes: 689000000,
        partial: false,
        runner: null,
    }]);
});

Deno.test("residency reads no runner where Ollama names none", async () => {
    const { runner: _runner, ...older } = PS_QWEN;

    const got = await residency({
        body: { models: [older, { ...PS_QWEN, runner: "" }] },
    });

    assertEquals(got.map((model) => model.runner), [null, null]);
});

Deno.test("nothing loaded is an empty list, not an error", async () => {
    const got = await residency({ body: { models: [] } });

    assertEquals(got, []);
});

Deno.test("an HTTP error from /api/ps throws", async () => {
    await assertRejects(() =>
        residency({ status: 500, body: { error: "boom" } })
    );
});

Deno.test("an unreachable backend throws, never reads as empty", async () => {
    await assertRejects(() => residency(new TypeError("connection refused")));
});

Deno.test("a model with no size_vram throws", async () => {
    await assertRejects(
        () => residency({ body: { models: [{ name: "qwen3.8:27b" }] } }),
        Error,
        "size_vram",
    );
});

Deno.test("an answer with no models list throws", async () => {
    await assertRejects(() => residency({ body: {} }));
});

//  =====================================================================
//  fetchRunners
//  =====================================================================
//  The memory broker sizes a model on the MLX runner from size_gib
//  alone, so it must know the runner of a model that is not loaded.
//  The fixtures are shaped like a real /api/tags answer from Ollama
//  0.40.25 on 2026-12-25, trimmed to the fields read, with fixture
//  names.

const TAG_MLX = {
    name: "fixture-mlx:27b",
    size: 18174721847,
    details: { format: "safetensors", runner: "mlx" },
};

const TAG_GGML = {
    name: "fixture-gguf",
    size: 1157672605,
    details: { format: "gguf", runner: "ggml" },
};

const TAG_LLAMACPP = {
    name: "fixture-gguf:32k",
    size: 1942583101,
    details: { format: "gguf", runner: "llamacpp" },
};

async function runners(response) {
    const restore = stubShow(response);

    try {
        return await OllamaAdapter.fetchRunners(URL);
    } finally {
        restore();
    }
}

Deno.test("runners are read for every installed model", async () => {
    const got = await runners({
        body: { models: [TAG_MLX, TAG_GGML, TAG_LLAMACPP] },
    });

    assertEquals([...got], [
        ["fixture-mlx:27b", "mlx"],
        ["fixture-gguf:latest", "ggml"],
        ["fixture-gguf:32k", "llamacpp"],
    ]);
});

Deno.test("a model Ollama names no runner for is left out", async () => {
    const got = await runners({
        body: {
            models: [
                TAG_MLX,
                { name: "fixture-bare:1b" },
                { name: "fixture-blank:1b", details: { runner: "" } },
            ],
        },
    });

    assertEquals([...got.keys()], ["fixture-mlx:27b"]);
});

Deno.test("an Ollama that names no runners gives an empty map", async () => {
    const got = await runners({
        body: {
            models: [{ name: "fixture-old:7b", details: { format: "gguf" } }],
        },
    });

    assertEquals(got.size, 0);
});

Deno.test("a tag listed under two runners counts as MLX", async () => {
    const twin = { ...TAG_LLAMACPP, name: TAG_MLX.name };

    const mlxFirst = await runners({ body: { models: [TAG_MLX, twin] } });
    const mlxLast = await runners({ body: { models: [twin, TAG_MLX] } });

    assertEquals(mlxFirst.get("fixture-mlx:27b"), "mlx");
    assertEquals(mlxLast.get("fixture-mlx:27b"), "mlx");
});

Deno.test("nothing installed is an empty map, not an error", async () => {
    const got = await runners({ body: { models: [] } });

    assertEquals(got.size, 0);
});

Deno.test("an HTTP error from /api/tags throws", async () => {
    await assertRejects(
        () => runners({ status: 500, body: { error: "boom" } }),
        Error,
        "/api/tags",
    );
});

Deno.test("an unreachable backend never reads as no runners", async () => {
    //  The reason names the call: /api/ps can answer while this one
    //  does not, and both say "Could not reach Ollama".
    await assertRejects(
        () => runners(new TypeError("connection refused")),
        Error,
        `Could not reach Ollama at ${URL} for /api/tags: connection refused`,
    );
});

Deno.test("a timed-out /api/tags says which call timed out", async () => {
    const timeout = new DOMException("Signal timed out.", "TimeoutError");

    await assertRejects(
        () => runners(timeout),
        Error,
        `Could not reach Ollama at ${URL} for /api/tags: Signal timed out.`,
    );
});

Deno.test("a tags answer with no models list throws", async () => {
    await assertRejects(() => runners({ body: {} }));
});

Deno.test("a listed model with no name throws", async () => {
    await assertRejects(
        () => runners({ body: { models: [{ details: { runner: "mlx" } }] } }),
        Error,
        "no name",
    );
});

//  =====================================================================
//  canonicalName
//  =====================================================================

Deno.test("a name without a tag gets latest", () => {
    assertEquals(OllamaAdapter.canonicalName("bge-m3"), "bge-m3:latest");
});

Deno.test("a tagged name is left alone", () => {
    assertEquals(OllamaAdapter.canonicalName("qwen3.8:27b"), "qwen3.8:27b");
});

Deno.test("a hub path without a tag gets latest", () => {
    const name = "hf.co/ggml-org/Voxtral-Mini-3B-2507-GGUF";

    assertEquals(OllamaAdapter.canonicalName(name), `${name}:latest`);
});

Deno.test("a registry port is not mistaken for a tag", () => {
    assertEquals(
        OllamaAdapter.canonicalName("localhost:5000/team/model"),
        "localhost:5000/team/model:latest",
    );
});
