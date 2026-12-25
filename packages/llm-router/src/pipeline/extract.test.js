//  =====================================================================
//  Intent extraction cases
//  =====================================================================
//  The background-task rows here are a regression guard. Open WebUI's
//  title, tag and follow-up generators send non-streaming requests
//  whose prompts contain headings, lists and example file paths. Those
//  belong to the TEMPLATE, not the user — reading intent from them
//  sent a follow-up generator to a 51GB coding model.

import { assert, assertEquals } from "@std/assert";
import { extractIntent, replaceMessageText } from "./extract.js";
import { CHARS_PER_TOKEN_CODE, CHARS_PER_TOKEN_PROSE } from "./detect.js";
import { EMITTABLE_TAGS } from "@saxby/core";

const CONFIG = {
    personas: {
        coder: { default_model: "coder-model", tags: ["TAG_CODER"] },
    },
};

function ask(content, extra = {}) {
    return extractIntent(
        { model: "saxby", messages: [{ role: "user", content }], ...extra },
        CONFIG,
    );
}

//  ---------------------------------------------------------------------
//  Background tasks
//  ---------------------------------------------------------------------

Deno.test("background — explicit stream:false is sufficient", () => {
    const result = ask("Generate a title", { stream: false });

    assertEquals(result.tags, ["TAG_BACKGROUND"]);
});

Deno.test("background — template structure never leaks through", () => {
    //  Shaped like a real Open WebUI follow-up prompt.
    const prompt = "### Task\n" +
        "Suggest follow-ups.\n\n" +
        "- review src/main.js\n" +
        "- explain app/util.js\n\n" +
        "<chat_history>hello</chat_history>";

    const result = ask(prompt, { stream: false });

    //  Would have been [TAG_CODER, TAG_MULTI_FILE, TAG_BACKGROUND].
    assertEquals(result.tags, ["TAG_BACKGROUND"]);
});

Deno.test("background — a streaming turn is never a background task", () => {
    const result = ask("hello", { stream: true });

    assert(!result.tags.includes("TAG_BACKGROUND"));
});

Deno.test("background — an omitted stream field is not background", () => {
    //  curl and scripts routinely omit it; only an EXPLICIT false
    //  counts, or every ad-hoc request gets misfiled.
    const result = ask("refactor src/main.js");

    assert(!result.tags.includes("TAG_BACKGROUND"));
});

//  Regression: the short-circuit used to return BACKGROUND alone,
//  dropping requirements that were already gathered.
function askWithParts(parts, extra = {}) {
    return extractIntent(
        {
            model: "saxby",
            messages: [{
                role: "user",
                content: [{ type: "text", text: "describe this" }, ...parts],
            }],
            ...extra,
        },
        CONFIG,
    );
}

Deno.test("background — an image keeps its vision requirement", () => {
    const image = { type: "image_url", image_url: { url: "data:," } };
    const result = askWithParts([image], { stream: false });

    assertEquals(result.tags, ["TAG_VISION", "TAG_BACKGROUND"]);
});

Deno.test("background — audio keeps its audio requirement", () => {
    const audio = { type: "input_audio", input_audio: { data: "" } };
    const result = askWithParts([audio], { stream: false });

    assertEquals(result.tags, ["TAG_AUDIO", "TAG_BACKGROUND"]);
});

//  ---------------------------------------------------------------------
//  Normal extraction still works
//  ---------------------------------------------------------------------

Deno.test("streaming — a code fence still tags coder", () => {
    const result = ask("review\n```js\nx=1\n```", { stream: true });

    assert(result.tags.includes("TAG_CODER"));
});

Deno.test("override — a slash command is stripped from the prompt", () => {
    const result = ask("/coder write a parser", { stream: true });

    assertEquals(result.override, "coder");
    assertEquals(result.cleanPrompt, "write a parser");
});

Deno.test("override — a word that names no persona is left alone", () => {
    const result = ask("/poet write a parser", { stream: true });

    assertEquals(result.override, null);
    assertEquals(result.cleanPrompt, "/poet write a parser");
});

//  `personas` is a plain object, and `/constructor` names a key every
//  object answers to. Read as a plain property it passed for a
//  persona: the word was stripped and the request went on as a Tier 1
//  override to a persona that is not there.
Deno.test("override — a built-in's name is not a persona", () => {
    const words = ["constructor", "__proto__", "prototype"];

    for (const word of words) {
        const result = ask(`/${word} write a parser`, { stream: true });

        assertEquals(result.override, null, word);
        assertEquals(result.cleanPrompt, `/${word} write a parser`, word);
    }
});

//  ---------------------------------------------------------------------
//  Tag contract
//  ---------------------------------------------------------------------
//  EMITTABLE_TAGS in core is the whole vocabulary, and the boot-time
//  contract check trusts it. A tag added to the vocabulary that this
//  file never emits lets a config claim a rule that never fires, with
//  no warning. One request per tag; the union must equal the
//  vocabulary exactly.

Deno.test("contract — EMITTABLE_TAGS is exactly what extract emits", () => {
    const traceback = [
        "Traceback (most recent call last):",
        '  File "app.py", line 3, in <module>',
        "    main()",
        "ValueError: bad input",
    ].join("\n");

    const results = [
        ask("```js\nconst x = 1;\n```"),
        ask("move the parser out of app/alpha.js into app/beta.js"),
        ask(traceback),
        ask('{"name": "saxby", "tags": [1, 2, 3]}'),
        ask("$$x^2 + y^2 = z^2$$"),
        ask("Generate a title", { stream: false }),
        extractIntent({
            model: "saxby",
            messages: [{
                role: "user",
                content: [
                    { type: "image_url", image_url: { url: "data:," } },
                    { type: "input_audio", input_audio: { data: "" } },
                ],
            }],
        }, CONFIG),
    ];

    const emitted = new Set(results.flatMap((result) => result.tags));

    assertEquals([...emitted].sort(), [...EMITTABLE_TAGS].sort());
});

//  ---------------------------------------------------------------------
//  Payload weight
//  ---------------------------------------------------------------------
//  The estimate drives the context-fit check in selectModel. It once
//  counted the latest user turn twice, so the same text weighed
//  double as a question and single as a system prompt.

const PROSE = "x ".repeat(4000);

Deno.test("weight — the current turn is counted once", () => {
    const result = ask(PROSE);

    assertEquals(result.metrics.estimatedTokens, 2000);
});

Deno.test("weight — the same text weighs the same anywhere", () => {
    const asQuestion = ask(PROSE).metrics.estimatedTokens;

    const asSystem = extractIntent({
        model: "saxby",
        messages: [
            { role: "system", content: PROSE },
            { role: "user", content: "" },
        ],
    }, CONFIG).metrics.estimatedTokens;

    assertEquals(asQuestion, asSystem);
});

//  Which part of a request each logged number describes
//  (docs/routing.md, "In the decision log"). #29 read `chars` as the
//  length of the last message, the way `lines` is, and it is not.
Deno.test("weight — lines read the last message, chars read them all", () => {
    const system = "Be brief.\nOne line.\n```js\nlet x = 1;\n```";
    const earlier = "first question";
    const reply = "first answer";
    const latest = "second question";

    const result = extractIntent({
        model: "saxby",
        messages: [
            { role: "system", content: system },
            { role: "user", content: earlier },
            { role: "assistant", content: reply },
            { role: "user", content: latest },
        ],
    }, CONFIG);

    //  The system prompt's five lines and its code fence are not the
    //  last user message, so none of these see them.
    assertEquals(result.metrics.lines, 1);
    assertEquals(result.metrics.codeRatio, 0);
    assertEquals(result.features, {});
    assertEquals(result.tags, []);

    assertEquals(
        result.metrics.chars,
        system.length + earlier.length + reply.length + latest.length,
    );
    assertEquals(
        result.metrics.estimatedTokens,
        Math.ceil(
            (system.length + earlier.length + reply.length) /
                CHARS_PER_TOKEN_PROSE,
        ) + Math.ceil(latest.length / CHARS_PER_TOKEN_PROSE),
    );
});

//  ---------------------------------------------------------------------
//  Rewriting a message's text
//  ---------------------------------------------------------------------
//  The /command strip writes the clean prompt back into the message.
//  A message that arrived as parts must keep its images and audio, or
//  a `/coder` prompt with a screenshot reaches the model blind.

Deno.test("replace — a string is replaced whole", () => {
    assertEquals(replaceMessageText("/coder fix it", "fix it"), "fix it");
});

Deno.test("replace — parts keep their image and get the new text", () => {
    const image = { type: "image_url", image_url: { url: "data:x" } };
    const parts = [{ type: "text", text: "/coder what is this" }, image];

    const result = replaceMessageText(parts, "what is this");

    assertEquals(result, [{ type: "text", text: "what is this" }, image]);
});

Deno.test("replace — several text parts collapse to one", () => {
    const image = { type: "image_url", image_url: { url: "data:x" } };
    const parts = [
        { type: "text", text: "/coder" },
        image,
        { type: "text", text: "what is this" },
    ];

    const result = replaceMessageText(parts, "what is this");

    assertEquals(result, [{ type: "text", text: "what is this" }, image]);
});

Deno.test("replace — content of another shape is left alone", () => {
    assertEquals(replaceMessageText(null, "x"), null);
    assertEquals(replaceMessageText(42, "x"), 42);
});

//  Agent clients send every tool's JSON schema with every request,
//  and a prior turn that was a tool call keeps its name and arguments
//  outside `content`. Neither was counted, and est_tokens ran a third
//  under Ollama's prompt_tokens on agent payloads (#46). Both are
//  JSON, so both are charged at the code rate.

const TOOLS = [{
    type: "function",
    function: {
        name: "read_file",
        description: "Reads one file from the workspace.",
        parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
        },
    },
}];

Deno.test("weight — tool schemas add to the estimate", () => {
    const bare = ask(PROSE).metrics.estimatedTokens;
    const withTools = ask(PROSE, { tools: TOOLS }).metrics.estimatedTokens;

    assert(withTools > bare);
});

Deno.test("weight — a tool call with empty content is not empty", () => {
    //  300 characters of arguments plus a 9-character name, at three
    //  characters per token: 103, with nothing else in the payload.
    const args = JSON.stringify({ path: "a".repeat(289) });

    assertEquals(args.length, 300);

    const result = extractIntent({
        model: "saxby",
        messages: [
            {
                role: "assistant",
                content: "",
                tool_calls: [{
                    id: "call_1",
                    type: "function",
                    function: { name: "read_file", arguments: args },
                }],
            },
            { role: "user", content: "" },
        ],
    }, CONFIG);

    assertEquals(result.metrics.estimatedTokens, 103);
});

//  Open WebUI's native function calling sends its tools the OpenAI
//  way: a `tools` array of { type: "function", function: spec } beside
//  `messages`. A two-word question weighed 3 tokens there while the
//  backend counted about 6,000 (#29). Tool definitions are the likely
//  cause, not a confirmed one: no request body was captured.
//
//  This fixture is built by hand from the OpenAI tools shape. It is
//  not a captured request, and the tools are made up. One description
//  names a file path on purpose: read as a prompt it would tag coder.

const QUESTION = "What's 2+2?";

function describeTool(name, description, properties) {
    return {
        type: "function",
        function: {
            name,
            description,
            parameters: {
                type: "object",
                properties,
                required: Object.keys(properties),
            },
        },
    };
}

const NATIVE_TOOLS = [
    describeTool(
        "calculate",
        "Evaluates one arithmetic expression and returns the result.",
        { expression: { type: "string", description: "For example 2+2." } },
    ),
    describeTool(
        "search_notes",
        "Searches the saved notes, such as notes/plan.md, and returns " +
            "the closest matches with their titles.",
        {
            query: { type: "string", description: "What to look for." },
            limit: { type: "integer", description: "How many to return." },
        },
    ),
    describeTool(
        "get_weather",
        "Returns the current weather for one city.",
        { city: { type: "string", description: "The city's name." } },
    ),
];

Deno.test("weight — a short question carries its native tools", () => {
    const bare = ask(QUESTION, { stream: true });
    const withTools = ask(QUESTION, { stream: true, tools: NATIVE_TOOLS });

    //  The whole array as the upstream receives it, at the code rate.
    const toolTokens = Math.ceil(
        JSON.stringify(NATIVE_TOOLS).length / CHARS_PER_TOKEN_CODE,
    );

    assertEquals(
        withTools.metrics.estimatedTokens,
        bare.metrics.estimatedTokens + toolTokens,
    );
});

Deno.test("weight — native tools change the weight and nothing else", () => {
    const bare = ask(QUESTION, { stream: true });
    const withTools = ask(QUESTION, { stream: true, tools: NATIVE_TOOLS });

    //  `chars` is message text. Lines, features, histogram and tags
    //  describe the last user message. No tool's text reaches them.
    assertEquals(withTools.metrics.chars, QUESTION.length);
    assertEquals(withTools.metrics.lines, bare.metrics.lines);
    assertEquals(withTools.features, bare.features);
    assertEquals(withTools.histogram, bare.histogram);
    assertEquals(withTools.tags, bare.tags);
});

Deno.test("weight — a native tool round trip is counted coming back", () => {
    //  The second request of the exchange: the same tools, the
    //  assistant's call and the tool's answer. The last USER message
    //  is still the question, so intent still comes from it.
    const args = JSON.stringify({ expression: "2+2" });
    const answer = "4";

    const result = extractIntent({
        model: "saxby",
        stream: true,
        tools: NATIVE_TOOLS,
        messages: [
            { role: "user", content: QUESTION },
            {
                role: "assistant",
                content: "",
                tool_calls: [{
                    id: "call_1",
                    type: "function",
                    function: { name: "calculate", arguments: args },
                }],
            },
            { role: "tool", tool_call_id: "call_1", content: answer },
        ],
    }, CONFIG);

    const bare = ask(QUESTION, { stream: true });

    const jsonChars = JSON.stringify(NATIVE_TOOLS).length +
        "calculate".length +
        args.length;

    assertEquals(result.promptIndex, 0);
    assertEquals(result.cleanPrompt, QUESTION);
    assertEquals(result.tags, bare.tags);

    //  The tool's answer is message text, so it lands in `chars` and
    //  weighs at the prose rate. The call and the tools are JSON.
    assertEquals(result.metrics.chars, QUESTION.length + answer.length);
    assertEquals(
        result.metrics.estimatedTokens,
        bare.metrics.estimatedTokens +
            Math.ceil(answer.length / CHARS_PER_TOKEN_PROSE) +
            Math.ceil(jsonChars / CHARS_PER_TOKEN_CODE),
    );
});

Deno.test("weight — tools that are not an array are ignored", () => {
    const bare = ask(PROSE).metrics.estimatedTokens;

    for (const tools of ["read_file", 7, { name: "read_file" }, null]) {
        const result = ask(PROSE, { tools });

        assertEquals(result.metrics.estimatedTokens, bare);
    }
});
