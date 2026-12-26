//  =====================================================================
//  Added weight cases
//  =====================================================================
//  What the time note and a system_prefix are sized at, checked
//  against the text Saxby really adds. The chat route's own tests
//  (routes/v1/chat.test.js) show the same sizes on the row and in the
//  fit check.

import { assertEquals } from "@std/assert";
import {
    estimateNoteTokens,
    estimatePrefixTokens,
    withAddedTokens,
} from "./added-weight.js";
import { CHARS_PER_TOKEN_PROSE } from "./detect.js";
import { extractIntent } from "./extract.js";
import { applyMessagePrefix, readConversation } from "../prefix/apply.js";
import { EXPLAINER, formatNote } from "../prefix/note.js";

const RECEIVED_AT = "2026-10-26T06:30:00.000Z";
const ZONE = "America/Chicago";

const CONFIG = {
    global_default_model: "plain-model",
    catalog: {
        "plain-model": { name: "plain-model", max_context: 32768 },
        "terse-model": {
            name: "terse-model",
            max_context: 32768,
            system_prefix: "Be brief. Answer in one sentence.",
        },
    },
    personas: {},
    message_prefix: { enabled: true, timezone: ZONE, gap_sentence: true },
};

function user(content) {
    return { role: "user", content };
}

function assistant(content) {
    return { role: "assistant", content };
}

function tokensFor(chars) {
    return Math.ceil(chars / CHARS_PER_TOKEN_PROSE);
}

//  Every character of text in a body's messages, as extract.js reads
//  them: what the estimate is an estimate of.
function textChars(body) {
    return extractIntent(body, CONFIG).metrics.chars;
}

//  ---------------------------------------------------------------------
//  The time note
//  ---------------------------------------------------------------------

Deno.test("weight — the note is sized at one note a user message", () => {
    const note = formatNote({ at: Date.parse(RECEIVED_AT), timezone: ZONE });

    const cases = [
        [[user("hello")], 1],
        [[user("hello"), assistant("hi"), user("how are you")], 2],
        [[{ role: "system", content: "be brief" }, user("hello")], 1],
        [[user([{ type: "input_audio", input_audio: { data: "a" } }])], 1],
    ];

    for (const [messages, notes] of cases) {
        assertEquals(
            estimateNoteTokens({ messages }, CONFIG, RECEIVED_AT),
            tokensFor(notes * note.length + EXPLAINER.length),
            `${notes} user messages`,
        );
    }
});

//  The size is a forecast of what apply.js will write. With no log
//  every note is the arrival time, so the forecast can be held to the
//  text that was really added. It may miss only the separators, which
//  each case counts: one space where a note meets a message's text,
//  and two line breaks where the explainer joins a system prompt.
Deno.test("weight — the note's size is the text that gets added", async () => {
    const clip = { type: "input_audio", input_audio: { data: "a" } };

    const cases = [
        {
            name: "one message, no system prompt",
            messages: [user("hello")],
            separators: 1,
        },
        {
            name: "three messages and a system prompt",
            messages: [
                { role: "system", content: "be brief" },
                user("hello"),
                assistant("hi"),
                user("how are you"),
                assistant("well"),
                user("and now"),
            ],
            separators: 3 + 2,
        },
        {
            name: "a message that is audio alone",
            messages: [user([clip]), assistant("hi"), user("and this")],
            separators: 1,
        },
    ];

    for (const { name, messages, separators } of cases) {
        const body = { messages };
        const estimated = estimateNoteTokens(body, CONFIG, RECEIVED_AT);
        const before = textChars(body);

        await applyMessagePrefix(body, readConversation(body), {
            config: CONFIG,
            log: null,
            receivedAt: RECEIVED_AT,
        });

        const addedChars = textChars(body) - before;

        assertEquals(estimated, tokensFor(addedChars - separators), name);
    }
});

Deno.test("weight — no note is sized when none will be added", () => {
    const off = {
        ...CONFIG,
        message_prefix: { enabled: false, timezone: ZONE },
    };

    const unset = { ...CONFIG, message_prefix: undefined };
    const body = { messages: [user("hello")] };

    assertEquals(estimateNoteTokens(body, off, RECEIVED_AT), 0);
    assertEquals(estimateNoteTokens(body, unset, RECEIVED_AT), 0);

    //  On, but with no user message apply.js adds nothing, not even
    //  the explainer.
    const noUser = [
        {},
        { messages: null },
        { messages: [] },
        { messages: [{ role: "system", content: "be brief" }] },
    ];

    for (const empty of noUser) {
        assertEquals(
            estimateNoteTokens(empty, CONFIG, RECEIVED_AT),
            0,
            JSON.stringify(empty),
        );
    }
});

//  ---------------------------------------------------------------------
//  The system prefix
//  ---------------------------------------------------------------------

Deno.test("weight — a system_prefix is sized at its own text", () => {
    const prefix = CONFIG.catalog["terse-model"].system_prefix;

    assertEquals(
        estimatePrefixTokens(CONFIG, "terse-model"),
        tokensFor(prefix.length),
    );
});

Deno.test("weight — no prefix is sized where none is added", () => {
    //  A model with none, a model the catalog does not hold, and a
    //  refused request, which has no model.
    for (const model of ["plain-model", "missing-model", null, undefined]) {
        assertEquals(estimatePrefixTokens(CONFIG, model), 0, String(model));
    }
});

//  A catalog is read by its own keys. A plain property read answers
//  for an inherited name too, which is how `constructor` and
//  `toString` come to look like entries. The inherited entry here
//  stands in for those, with a prefix a plain read would find.
Deno.test("weight — a name the catalog only inherits has no prefix", () => {
    const inherited = {
        "ghost-model": {
            name: "ghost-model",
            max_context: 32768,
            system_prefix: "Never sent.",
        },
    };

    const catalog = Object.assign(Object.create(inherited), CONFIG.catalog);
    const config = { ...CONFIG, catalog };

    assertEquals(estimatePrefixTokens(config, "ghost-model"), 0);
    assertEquals(estimatePrefixTokens(config, "terse-model") > 0, true);

    for (const name of ["constructor", "toString", "__proto__"]) {
        assertEquals(estimatePrefixTokens(CONFIG, name), 0, name);
    }
});

//  ---------------------------------------------------------------------
//  Adding it on
//  ---------------------------------------------------------------------

Deno.test("weight — tokens are added to the estimate and nothing else", () => {
    const extracted = extractIntent({ messages: [user("hello")] }, CONFIG);
    const weighed = withAddedTokens(extracted, 40);

    assertEquals(
        weighed.metrics.estimatedTokens,
        extracted.metrics.estimatedTokens + 40,
    );

    assertEquals(weighed.metrics.chars, extracted.metrics.chars);
    assertEquals(weighed.tags, extracted.tags);
    assertEquals(weighed.cleanPrompt, extracted.cleanPrompt);

    //  The extraction it was given is left as it was.
    assertEquals(extracted.metrics.estimatedTokens, 2);
    assertEquals(withAddedTokens(extracted, 0).metrics, extracted.metrics);
});
