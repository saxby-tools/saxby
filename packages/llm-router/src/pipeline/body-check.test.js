//  =====================================================================
//  Body check cases
//  =====================================================================
//  What passes, what is refused, and what the refusal says. The chat
//  route's own tests (routes/v1/chat.test.js) show the same bodies as
//  a client meets them: a 400, a row, and nothing sent.

import { assertEquals } from "@std/assert";
import {
    checkChatBody,
    PART_BODY,
    PART_MESSAGES,
    PART_MODEL,
} from "./body-check.js";

//  Text no problem may ever repeat.
const SECRET = "the-users-own-words";

function user(content) {
    return { role: "user", content };
}

function withMessages(messages) {
    return { model: "saxby", messages };
}

//  ---------------------------------------------------------------------
//  What passes
//  ---------------------------------------------------------------------

Deno.test("body — an ordinary request passes", () => {
    const bodies = [
        withMessages([user("hello")]),
        withMessages([user([{ type: "text", text: "hello" }])]),
        withMessages([
            { role: "system", content: "be brief" },
            user([
                { type: "text", text: "what is this" },
                { type: "image_url", image_url: { url: "data:x" } },
                { type: "input_audio", input_audio: { data: "a" } },
            ]),
        ]),
    ];

    for (const body of bodies) {
        assertEquals(checkChatBody(body), null);
    }
});

//  An agent's assistant turn that is only tool calls has no content,
//  and a tool's answer has fields of its own. Neither is malformed.
Deno.test("body — a tool-call turn with no content passes", () => {
    const body = withMessages([
        user("list the files"),
        {
            role: "assistant",
            content: null,
            tool_calls: [{
                id: "call_1",
                type: "function",
                function: { name: "ls", arguments: "{}" },
            }],
        },
        { role: "assistant", tool_calls: [] },
        { role: "tool", tool_call_id: "call_1", content: "a.js" },
    ]);

    assertEquals(checkChatBody(body), null);
});

//  What Saxby can do without is the backend's to refuse.
Deno.test("body — nothing Saxby can do without is asked for", () => {
    const bodies = {
        "no messages": { model: "saxby" },
        "messages null": { model: "saxby", messages: null },
        "no messages at all": withMessages([]),
        "no model": { messages: [user("hello")] },
        "model null": { model: null, messages: [user("hello")] },
        "an empty object": {},
        "a part of another kind": withMessages([user([{ type: "file" }])]),
        "a part with no type": withMessages([user([{ text: 5 }])]),
        "a text part with no text": withMessages([user([{ type: "text" }])]),
        "a text part, text null": withMessages([
            user([{ type: "text", text: null }]),
        ]),
        "tools of any shape": { ...withMessages([user("hi")]), tools: "x" },
        "a role of any shape": withMessages([{ role: 5, content: "x" }]),
    };

    for (const [name, body] of Object.entries(bodies)) {
        assertEquals(checkChatBody(body), null, name);
    }
});

//  ---------------------------------------------------------------------
//  What is refused
//  ---------------------------------------------------------------------

Deno.test("body — anything but a JSON object is refused", () => {
    for (const body of [null, 5, "hello", true, [], [user("hello")]]) {
        assertEquals(checkChatBody(body), {
            part: PART_BODY,
            message: "Body must be a JSON object.",
        }, JSON.stringify(body));
    }
});

Deno.test("body — a model that is not a string is refused", () => {
    for (const model of [5, 0, true, false, {}, ["saxby"]]) {
        const body = { model, messages: [user("hello")] };

        assertEquals(checkChatBody(body), {
            part: PART_MODEL,
            message: "'model' must be a string.",
        }, JSON.stringify(model));
    }
});

Deno.test("body — messages that are not an array are refused", () => {
    for (const messages of ["hello", 5, 0, "", true, false, {}]) {
        assertEquals(checkChatBody(withMessages(messages)), {
            part: PART_MESSAGES,
            message: "'messages' must be an array.",
        }, JSON.stringify(messages));
    }
});

Deno.test("body — a message that is not an object is refused", () => {
    for (const entry of [null, 5, "hello", true, []]) {
        const body = withMessages([user("hello"), entry]);

        assertEquals(checkChatBody(body), {
            part: PART_MESSAGES,
            message: "'messages[1]' must be an object.",
        }, JSON.stringify(entry));
    }
});

Deno.test("body — content of another shape is refused", () => {
    for (const content of [5, 0, true, false, {}, { type: "text" }]) {
        assertEquals(checkChatBody(withMessages([user(content)])), {
            part: PART_MESSAGES,
            message: "'messages[0].content' must be a string or an " +
                "array of parts.",
        }, JSON.stringify(content));
    }
});

Deno.test("body — a part that is not an object is refused", () => {
    for (const part of [null, 5, "hello", true, []]) {
        const body = withMessages([
            user("hello"),
            user([{ type: "text", text: "hi" }, part]),
        ]);

        assertEquals(checkChatBody(body), {
            part: PART_MESSAGES,
            message: "'messages[1].content[1]' must be an object.",
        }, JSON.stringify(part));
    }
});

//  Joined into the prompt, an object would read "[object Object]" and
//  be routed, hashed and embedded as if the user had typed it.
Deno.test("body — a text part whose text is not a string is refused", () => {
    for (const text of [5, 0, true, false, {}, ["hello"]]) {
        const body = withMessages([user([{ type: "text", text }])]);

        assertEquals(checkChatBody(body), {
            part: PART_MESSAGES,
            message: "'messages[0].content[0].text' must be a string.",
        }, JSON.stringify(text));
    }
});

Deno.test("body — the first problem found is the one reported", () => {
    const body = { model: 5, messages: "hello" };

    assertEquals(checkChatBody(body).part, PART_MODEL);

    const later = withMessages([user(5), null]);

    assertEquals(
        checkChatBody(later).message,
        "'messages[0].content' must be a string or an array of parts.",
    );
});

//  ---------------------------------------------------------------------
//  What a refusal never says
//  ---------------------------------------------------------------------

Deno.test("body — a problem never repeats what the body held", () => {
    const bodies = [
        SECRET,
        [SECRET],
        { model: [SECRET] },
        { model: { name: SECRET } },
        withMessages(SECRET),
        withMessages({ [SECRET]: SECRET }),
        withMessages([SECRET]),
        withMessages([[SECRET]]),
        withMessages([user({ [SECRET]: SECRET })]),
        withMessages([user([SECRET])]),
        withMessages([user([{ type: "text", text: [SECRET] }])]),
        withMessages([user([{ type: "text", text: { [SECRET]: SECRET } }])]),
        withMessages([{ role: SECRET, content: 5 }]),
    ];

    for (const body of bodies) {
        const found = checkChatBody(body);

        assertEquals(found === null, false, JSON.stringify(body));
        assertEquals(found.part.includes(SECRET), false);
        assertEquals(found.message.includes(SECRET), false);
    }
});
