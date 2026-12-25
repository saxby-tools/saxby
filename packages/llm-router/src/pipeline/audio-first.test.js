//  =====================================================================
//  Audio first cases
//  =====================================================================
//  What moves, what stays, and what nothing downstream may notice. The
//  chat route's own tests (routes/v1/chat.test.js) show the same
//  cases as the backend receives them.

import { assertEquals, assertStrictEquals } from "@std/assert";
import { moveAudioFirst } from "./audio-first.js";
import { readMessageContent } from "./extract.js";
import { readConversation } from "../prefix/apply.js";

const CLIP_A = {
    type: "input_audio",
    input_audio: { data: "a", format: "wav" },
};

const CLIP_B = {
    type: "input_audio",
    input_audio: { data: "b", format: "wav" },
};

const IMAGE = { type: "image_url", image_url: { url: "data:x" } };

function text(value) {
    return { type: "text", text: value };
}

function user(content) {
    return { role: "user", content };
}

function assistant(content) {
    return { role: "assistant", content };
}

function fakeTracer() {
    const moves = [];

    return { moves, tracer: { audio: (moved) => moves.push(moved) } };
}

//  ---------------------------------------------------------------------
//  What moves
//  ---------------------------------------------------------------------

Deno.test("audio — text then audio becomes audio then text", () => {
    const body = { messages: [user([text("transcribe this"), CLIP_A])] };

    const moved = moveAudioFirst(body);

    assertEquals(moved, 1);
    assertEquals(body.messages[0].content, [CLIP_A, text("transcribe this")]);
});

Deno.test("audio — two clips keep their order", () => {
    const body = {
        messages: [user([text("compare these"), CLIP_A, CLIP_B])],
    };

    moveAudioFirst(body);

    assertEquals(body.messages[0].content, [
        CLIP_A,
        CLIP_B,
        text("compare these"),
    ]);
});

Deno.test("audio — an image keeps its place among the other parts", () => {
    const body = {
        messages: [user([text("before"), IMAGE, CLIP_A, text("after")])],
    };

    moveAudioFirst(body);

    assertEquals(body.messages[0].content, [
        CLIP_A,
        text("before"),
        IMAGE,
        text("after"),
    ]);
});

//  The caution in the docs, pinned so it stays true of the code: text
//  set between two clips on purpose does not stay there.
Deno.test("audio — text between two clips ends up behind both", () => {
    const body = {
        messages: [user([CLIP_A, text("and now this one"), CLIP_B])],
    };

    const moved = moveAudioFirst(body);

    assertEquals(moved, 1);
    assertEquals(body.messages[0].content, [
        CLIP_A,
        CLIP_B,
        text("and now this one"),
    ]);
});

//  Every message, the same way every time. The client sends its own
//  copy of an earlier turn back text first; what went upstream for
//  that turn was audio first, and the backend's cached prefix only
//  still matches if it goes that way again.
Deno.test("audio — an earlier message moves the same as the last", () => {
    function conversation() {
        return {
            messages: [
                user([text("transcribe this"), CLIP_A]),
                assistant("the quick brown fox"),
                user([text("and this"), CLIP_B]),
            ],
        };
    }

    const firstTurn = { messages: [conversation().messages[0]] };
    const secondTurn = conversation();

    assertEquals(moveAudioFirst(firstTurn), 1);
    assertEquals(moveAudioFirst(secondTurn), 2);

    assertEquals(secondTurn.messages[0], firstTurn.messages[0]);
    assertEquals(secondTurn.messages[2].content, [CLIP_B, text("and this")]);
});

//  Every message means every role. A clip in a user message is the
//  usual case, but the rule is about the parts, not about who wrote
//  them: a tool result or an assistant turn that carries one is moved
//  too.
Deno.test("audio — a message of any role is moved", () => {
    const body = {
        messages: [
            { role: "system", content: [text("be brief"), CLIP_A] },
            { role: "assistant", content: [text("here it is"), CLIP_A] },
            {
                role: "tool",
                tool_call_id: "call_1",
                content: [text("recorded"), CLIP_B],
            },
        ],
    };

    assertEquals(moveAudioFirst(body), 3);
    assertEquals(body.messages[0].content, [CLIP_A, text("be brief")]);
    assertEquals(body.messages[1].content, [CLIP_A, text("here it is")]);
    assertEquals(body.messages[2].content, [CLIP_B, text("recorded")]);
    assertEquals(body.messages[2].tool_call_id, "call_1");
});

//  ---------------------------------------------------------------------
//  What stays
//  ---------------------------------------------------------------------
//  Untouched means the very array the client's JSON parsed into, not
//  an equal copy.

Deno.test("audio — messages with nothing to move are left as sent", () => {
    const cases = {
        "audio already first": [CLIP_A, text("transcribe this")],
        "two clips first": [CLIP_A, CLIP_B, text("compare these")],
        "audio alone": [CLIP_A],
        "an image alone": [IMAGE],
        "text and an image": [text("what is this"), IMAGE],
        "a string": "hello",
        "no parts": [],
    };

    for (const [name, content] of Object.entries(cases)) {
        const body = { messages: [user(content)] };
        const before = JSON.stringify(body);

        assertEquals(moveAudioFirst(body), 0, name);
        assertStrictEquals(body.messages[0].content, content, name);
        assertEquals(JSON.stringify(body), before, name);
    }
});

Deno.test("audio — a body it cannot walk is left alone", () => {
    const bodies = [
        {},
        { messages: "hello" },
        { messages: [null, { role: "assistant", content: null }] },
        { messages: [user([null, "loose", text("hi")])] },
    ];

    for (const body of bodies) {
        const before = JSON.stringify(body);

        assertEquals(moveAudioFirst(body), 0, before);
        assertEquals(JSON.stringify(body), before);
    }
});

//  ---------------------------------------------------------------------
//  The trace
//  ---------------------------------------------------------------------

Deno.test("audio — the trace hears the count, and only of a move", () => {
    const { moves, tracer } = fakeTracer();

    moveAudioFirst({ messages: [user("hello")] }, tracer);
    moveAudioFirst({ messages: [user([CLIP_A, text("hi")])] }, tracer);

    assertEquals(moves, []);

    moveAudioFirst({
        messages: [
            user([text("one"), CLIP_A]),
            assistant("ok"),
            user([text("two"), CLIP_B]),
        ],
    }, tracer);

    assertEquals(moves, [2]);
});

//  ---------------------------------------------------------------------
//  What reads the text does not notice
//  ---------------------------------------------------------------------
//  The prompt hash is made from readMessageContent's text
//  (routes/v1/chat.js). The conversation key and the message_seen
//  hashes are made from that text and from the message's other parts
//  (prefix/apply.js). The time note depends on a message hashing the
//  same on every turn, so a move must change neither the text, nor
//  the counts routing reads, nor which other parts the message holds.
//  Their order may change, a clip ahead of an image, and the hash
//  does not read it (prefix/apply.test.js).

Deno.test("audio — a moved message reads as the same text and counts", () => {
    const layouts = [
        [text("transcribe this"), CLIP_A],
        [text("one"), CLIP_A, text("two"), IMAGE, CLIP_B, text("three")],
        [IMAGE, CLIP_A],
    ];

    for (const parts of layouts) {
        const body = { messages: [user(parts)] };
        const before = readMessageContent(parts);

        assertEquals(moveAudioFirst(body), 1);
        assertEquals(readMessageContent(body.messages[0].content), before);
    }
});

Deno.test("audio — the conversation reads the same before and after", () => {
    const body = {
        messages: [
            user([text("transcribe this"), CLIP_A]),
            assistant("the quick brown fox"),
            user([text("and"), CLIP_B, text("this")]),
        ],
    };

    const before = readConversation(body);

    assertEquals(moveAudioFirst(body), 2);
    assertEquals(readConversation(body), before);
    assertEquals(before, [
        { text: "transcribe this", media: [CLIP_A] },
        { text: "and\nthis", media: [CLIP_B] },
    ]);
});
