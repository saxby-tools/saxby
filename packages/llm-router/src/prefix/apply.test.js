import { assertEquals, assertMatch } from "@std/assert";
import { openDecisionLog } from "../log/db.js";
import { moveAudioFirst } from "../pipeline/audio-first.js";
import { EXPLAINER } from "./note.js";
import { applyMessagePrefix, readConversation } from "./apply.js";

//  =====================================================================
//  The note on a conversation
//  =====================================================================
//  A real in-memory decision log, so the first-seen table is the one
//  saxbyd writes. The writer adds signal listeners for a clean
//  shutdown, so the resource sanitizer is off, as in db.test.js.

const ZONE = "America/Chicago";

//  Three requests of one conversation: the first turn, a resume the
//  next day, and a resume twelve days on.
const FIRST_AT = "2026-10-26T06:30:00.000Z";
const NEXT_DAY_AT = "2026-10-27T09:30:00.000Z";
const TWELVE_DAYS_AT = "2026-11-08T09:30:00.000Z";

const NOTE_FIRST = "[It is 1:30 a.m. on Monday, October 26, 2026 " +
    "(America/Chicago).]";
const NOTE_NEXT_DAY = "[It is 4:30 a.m. on Tuesday, October 27, 2026 " +
    "(America/Chicago).]";

function settings(overrides = {}) {
    return {
        message_prefix: {
            enabled: true,
            timezone: ZONE,
            gap_sentence: true,
            ...overrides,
        },
    };
}

function user(content) {
    return { role: "user", content };
}

function assistant(content) {
    return { role: "assistant", content };
}

function openLog() {
    return openDecisionLog(":memory:", { log_prompts: false });
}

function fakeTracer() {
    const notes = [];

    return { notes, tracer: { note: (detail) => notes.push(detail) } };
}

/**
 * How many conversations and messages the first-seen table holds.
 */
function countSeen(log) {
    log.flush();

    const row = log.db.prepare(
        "SELECT COUNT(DISTINCT conversation_key) AS conversations, " +
            "COUNT(*) AS messages FROM message_seen",
    ).get();

    return { conversations: row.conversations, messages: row.messages };
}

/**
 * Runs one request through the prefix as the chat route does: the
 * conversation is read, then the body is stamped.
 */
async function stamp(body, options) {
    const conversation = readConversation(body);

    const result = await applyMessagePrefix(body, conversation, {
        config: options.config ?? settings(),
        log: options.log ?? null,
        receivedAt: options.receivedAt,
        tracer: options.tracer,
    });

    return { result, messages: body.messages };
}

Deno.test("prefix — off, nothing is touched", async () => {
    const body = { messages: [user("hello")] };

    const { result, messages } = await stamp(body, {
        config: settings({ enabled: false }),
        receivedAt: FIRST_AT,
    });

    assertEquals(result, null);
    assertEquals(messages, [user("hello")]);
});

Deno.test({
    name: "prefix — a first request stamps the arrival on every message",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const body = {
            messages: [user("hello"), assistant("hi"), user("how are you")],
        };

        const { result, messages } = await stamp(body, {
            log,
            receivedAt: FIRST_AT,
        });

        assertEquals(result, { gapHours: null });
        assertEquals(messages, [
            { role: "system", content: EXPLAINER },
            user(`${NOTE_FIRST} hello`),
            assistant("hi"),
            user(`${NOTE_FIRST} how are you`),
        ]);

        log.flush();

        const key = await log.hashPrompt("hello");

        assertEquals(log.findFirstSeen(key).size, 2);

        log.close();
    },
});

Deno.test({
    name: "prefix — a resume keeps each earlier time and names the gap",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        await stamp({ messages: [user("hello")] }, {
            log,
            receivedAt: FIRST_AT,
        });

        await stamp({
            messages: [user("hello"), assistant("hi"), user("any news")],
        }, { log, receivedAt: NEXT_DAY_AT });

        log.flush();

        const third = {
            messages: [
                user("hello"),
                assistant("hi"),
                user("any news"),
                assistant("none"),
                user("still none?"),
            ],
        };

        const { result, messages } = await stamp(third, {
            log,
            receivedAt: TWELVE_DAYS_AT,
        });

        assertEquals(result, { gapHours: 288 });
        assertEquals(messages[1].content, `${NOTE_FIRST} hello`);
        assertEquals(messages[3].content, `${NOTE_NEXT_DAY} any news`);
        assertEquals(
            messages[5].content,
            "[It is 3:30 a.m. on Sunday, November 8, 2026 " +
                "(America/Chicago). This conversation resumed after " +
                "12 days away.] still none?",
        );

        log.close();
    },
});

Deno.test({
    name: "prefix — the gap sentence can be turned off",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        await stamp({ messages: [user("hello")] }, {
            log,
            receivedAt: FIRST_AT,
        });

        log.flush();

        const { result, messages } = await stamp({
            messages: [user("hello"), assistant("hi"), user("any news")],
        }, {
            log,
            config: settings({ gap_sentence: false }),
            receivedAt: NEXT_DAY_AT,
        });

        assertEquals(result, { gapHours: null });
        assertEquals(messages[3].content, `${NOTE_NEXT_DAY} any news`);

        log.close();
    },
});

Deno.test({
    name: "prefix — the hash is of the text as the client sent it",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const body = { messages: [user("/coder what is this")] };

        //  As the chat route does: read, strip, then stamp.
        const conversation = readConversation(body);

        body.messages[0].content = "what is this";

        await applyMessagePrefix(body, conversation, {
            config: settings(),
            log,
            receivedAt: FIRST_AT,
        });

        assertEquals(body.messages[1].content, `${NOTE_FIRST} what is this`);

        log.flush();

        //  Next turn the client sends its own copy, command and all,
        //  and the first time is found under it.
        const { messages } = await stamp({
            messages: [
                user("/coder what is this"),
                assistant("a cat"),
                user("ok"),
            ],
        }, { log, receivedAt: NEXT_DAY_AT });

        assertEquals(
            messages[1].content,
            `${NOTE_FIRST} /coder what is this`,
        );

        log.close();
    },
});

Deno.test({
    name: "prefix — parts keep their image and the note takes the text",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const image = { type: "image_url", image_url: { url: "data:x" } };

        const { messages } = await stamp({
            messages: [
                user([{ type: "text", text: "what is this" }, image]),
                assistant("a cat"),
                user([image]),
            ],
        }, { log, receivedAt: FIRST_AT });

        assertEquals(messages[1].content, [
            { type: "text", text: `${NOTE_FIRST} what is this` },
            image,
        ]);

        //  An image alone gets a text part, so the note is read.
        assertEquals(messages[3].content, [
            { type: "text", text: NOTE_FIRST },
            image,
        ]);

        log.close();
    },
});

//  The time note finds an earlier message by a hash of what it holds.
//  The chat route sends a message's clip upstream ahead of its text
//  (pipeline/audio-first.js), so one message exists in two orders:
//  the client's own, text first, and the one that went upstream.
//  Whichever a later request carries, it has to be the same message,
//  or an audio conversation would be stamped as new on every turn.
//  The second turn here brings the first message back audio first,
//  so this fails if the hash ever depends on where the clip sits.
Deno.test({
    name: "prefix — a message keeps its first time wherever its clip sits",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const clip = { type: "input_audio", input_audio: { data: "a" } };
        const words = { type: "text", text: "transcribe this" };

        //  Turn one, text first, as a stock client writes it.
        await stamp({ messages: [user([words, clip])] }, {
            log,
            receivedAt: FIRST_AT,
        });

        log.flush();

        //  Turn two carries the same message with its clip in front.
        const moved = { messages: [user([words, clip])] };

        assertEquals(moveAudioFirst(moved), 1);
        assertEquals(moved.messages[0].content, [clip, words]);

        const second = {
            messages: [moved.messages[0], assistant("a fox"), user("thanks")],
        };

        const { result, messages } = await stamp(second, {
            log,
            receivedAt: NEXT_DAY_AT,
        });

        //  Found under the same hash: the first time, and a gap from it.
        assertEquals(messages[1].content, [
            clip,
            { type: "text", text: `${NOTE_FIRST} transcribe this` },
        ]);
        assertEquals(result, { gapHours: 27 });

        //  One conversation, two messages: the other order made no
        //  second key and no third row.
        assertEquals(countSeen(log), { conversations: 1, messages: 2 });

        log.close();
    },
});

//  =====================================================================
//  A message is more than its text
//  =====================================================================
//  The hash once covered a message's text and nothing else, so every
//  message with no text hashed as an empty one. A spoken message was
//  the same message as every other spoken message, and since the
//  conversation key is the first user message's hash, every
//  conversation that opened with a clip or an image was one
//  conversation. The first-seen time of the oldest was stamped on
//  all of them.

//  Two conversations nineteen days apart, then a resume the day after.
const DEC_1_AT = "2026-12-01T15:00:00.000Z";
const DEC_20_AT = "2026-12-20T15:00:00.000Z";
const DEC_20_LATER_AT = "2026-12-20T15:05:00.000Z";
const DEC_21_AT = "2026-12-21T18:05:00.000Z";

const NOTE_DEC_20 = "[It is 9:00 a.m. on Sunday, December 20, 2026 " +
    "(America/Chicago).]";
const NOTE_DEC_20_LATER = "[It is 9:05 a.m. on Sunday, December 20, 2026 " +
    "(America/Chicago).]";

function audioPart(data) {
    return { type: "input_audio", input_audio: { data, format: "wav" } };
}

function imagePart(url) {
    return { type: "image_url", image_url: { url } };
}

function textPart(text) {
    return { type: "text", text };
}

/**
 * The text of a stamped message, sent as a string or as parts.
 */
function readNote(content) {
    if (typeof content === "string") {
        return content;
    }

    return content.find((part) => part.type === "text").text;
}

//  The gap as it was found: a voice-only conversation on Dec. 1, a
//  new one on Dec. 20. On its second turn the new one's first message
//  was stamped Dec. 1, and its latest was told the conversation had
//  resumed after 3 weeks away.
Deno.test({
    name: "prefix — two conversations opened by a clip stay two",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        await stamp({ messages: [user([audioPart("one")])] }, {
            log,
            receivedAt: DEC_1_AT,
        });

        log.flush();

        await stamp({ messages: [user([audioPart("two")])] }, {
            log,
            receivedAt: DEC_20_AT,
        });

        log.flush();

        const second = await stamp({
            messages: [
                user([audioPart("two")]),
                assistant("noted"),
                user([audioPart("three")]),
            ],
        }, { log, receivedAt: DEC_20_LATER_AT });

        //  Said on Dec. 20, and nobody was away.
        assertEquals(second.messages[1].content, [
            textPart(NOTE_DEC_20),
            audioPart("two"),
        ]);
        assertEquals(second.result, { gapHours: null });

        assertEquals(countSeen(log), { conversations: 2, messages: 3 });

        //  The same clip, sent back the next day, is the same message:
        //  the conversation is found by it, with both of its times.
        const resumed = await stamp({
            messages: [
                user([audioPart("two")]),
                assistant("noted"),
                user([audioPart("three")]),
                assistant("and that"),
                user("any news"),
            ],
        }, { log, receivedAt: DEC_21_AT });

        assertEquals(resumed.messages[1].content, [
            textPart(NOTE_DEC_20),
            audioPart("two"),
        ]);
        assertEquals(resumed.messages[3].content, [
            textPart(NOTE_DEC_20_LATER),
            audioPart("three"),
        ]);
        assertEquals(resumed.result, { gapHours: 27 });

        log.close();
    },
});

Deno.test({
    name: "prefix — an image alone is told from another image",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        await stamp({ messages: [user([imagePart("data:one")])] }, {
            log,
            receivedAt: DEC_1_AT,
        });

        await stamp({ messages: [user([imagePart("data:two")])] }, {
            log,
            receivedAt: DEC_20_AT,
        });

        assertEquals(countSeen(log), { conversations: 2, messages: 2 });

        log.close();
    },
});

//  A client with one fixed instruction sends the same words beside
//  every clip. The words alone made those one message too.
Deno.test({
    name: "prefix — the same words beside two clips are two messages",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const ask = textPart("Transcribe this audio.");

        await stamp({ messages: [user([ask, audioPart("one")])] }, {
            log,
            receivedAt: DEC_1_AT,
        });

        await stamp({ messages: [user([ask, audioPart("two")])] }, {
            log,
            receivedAt: DEC_20_AT,
        });

        assertEquals(countSeen(log), { conversations: 2, messages: 2 });

        log.close();
    },
});

//  The other half of that: one clip beside different words. The hash
//  of a message with media is made from its text and its parts, and
//  with the text left out an instruction to transcribe a clip and
//  one to summarize it would be one message, and both would be the
//  clip alone.
Deno.test({
    name: "prefix — two instructions beside one clip are two messages",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const sound = audioPart("one");

        const openers = [
            [textPart("Transcribe this audio."), sound],
            [textPart("Summarize this audio."), sound],
            [sound],
        ];

        for (const opener of openers) {
            await stamp({ messages: [user(opener)] }, {
                log,
                receivedAt: DEC_1_AT,
            });
        }

        assertEquals(countSeen(log), { conversations: 3, messages: 3 });

        log.close();
    },
});

//  A clip sent once in a message is not that clip sent twice in one.
//  Each part is counted, so the list is never cut down to one of a
//  kind.
Deno.test({
    name: "prefix — a clip twice in one message is not the clip once",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const sound = audioPart("one");

        await stamp({ messages: [user([sound])] }, {
            log,
            receivedAt: DEC_1_AT,
        });

        await stamp({ messages: [user([sound, sound])] }, {
            log,
            receivedAt: DEC_20_AT,
        });

        assertEquals(countSeen(log), { conversations: 2, messages: 2 });

        log.close();
    },
});

//  The docs say no hash of a clip by itself is stored: the table
//  holds one hash for the whole message. A message that is one clip
//  and nothing else is where that would slip, so the clip's own hash
//  is looked for in both columns.
Deno.test({
    name: "prefix — a part's own hash is never what is stored",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const sound = audioPart("one");

        await stamp({
            messages: [user([sound]), assistant("noted"), user("thanks")],
        }, { log, receivedAt: DEC_1_AT });

        log.flush();

        const rows = log.db.prepare(
            "SELECT conversation_key AS k, message_hash AS m " +
                "FROM message_seen",
        ).all();

        const stored = rows.flatMap((row) => [row.k, row.m]);
        const ofThePart = await log.hashPrompt(JSON.stringify(sound));

        assertEquals(rows.length, 2);
        assertEquals(stored.includes(ofThePart), false);

        log.close();
    },
});

//  Any part that is not text counts, whatever its kind: a part Saxby
//  has no name for must not bring the empty hash back.
Deno.test({
    name: "prefix — a part of a kind Saxby does not know still counts",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        function file(data) {
            return { type: "file", file: { file_data: data } };
        }

        await stamp({ messages: [user([file("one")])] }, {
            log,
            receivedAt: DEC_1_AT,
        });

        await stamp({ messages: [user([file("two")])] }, {
            log,
            receivedAt: DEC_20_AT,
        });

        assertEquals(countSeen(log), { conversations: 2, messages: 2 });

        log.close();
    },
});

//  The three below hold on a build from before the change too. They
//  pin what it had to leave alone.

//  A row written before the change is keyed by the hash of the text.
//  A message that is text and nothing else must still find it, sent
//  as a string or as parts, or every conversation in the table would
//  be stamped as new once.
Deno.test({
    name: "prefix — a text-only message hashes as it always has",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const hash = await log.hashPrompt("hello");

        log.rememberFirstSeen(hash, [hash], FIRST_AT);
        log.flush();

        for (const first of ["hello", [textPart("hello")]]) {
            const { messages } = await stamp({
                messages: [user(first), assistant("hi"), user("any news")],
            }, { log, receivedAt: NEXT_DAY_AT });

            assertEquals(
                readNote(messages[1].content),
                `${NOTE_FIRST} hello`,
            );
        }

        assertEquals(countSeen(log), { conversations: 1, messages: 2 });

        log.close();
    },
});

Deno.test({
    name: "prefix — a clip sent twice in one conversation is one message",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        await stamp({
            messages: [
                user([audioPart("one")]),
                assistant("noted"),
                user([audioPart("one")]),
                assistant("again"),
                user("thanks"),
            ],
        }, { log, receivedAt: DEC_1_AT });

        assertEquals(countSeen(log), { conversations: 1, messages: 2 });

        log.close();
    },
});

//  Saxby sends a clip upstream ahead of an image the client put
//  first (pipeline/audio-first.js). If a later request carried the
//  message in that order, it would still be the same message.
Deno.test({
    name: "prefix — the order of a message's parts does not change it",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const picture = imagePart("data:one");
        const sound = audioPart("one");

        await stamp({ messages: [user([picture, sound])] }, {
            log,
            receivedAt: FIRST_AT,
        });

        log.flush();

        const { result } = await stamp({
            messages: [
                user([sound, picture]),
                assistant("a fox"),
                user("thanks"),
            ],
        }, { log, receivedAt: NEXT_DAY_AT });

        assertEquals(result, { gapHours: 27 });
        assertEquals(countSeen(log), { conversations: 1, messages: 2 });

        log.close();
    },
});

Deno.test("prefix — with no log, every note is the arrival", async () => {
    const { notes, tracer } = fakeTracer();

    const { result, messages } = await stamp({
        messages: [user("hello"), assistant("hi"), user("any news")],
    }, { receivedAt: NEXT_DAY_AT, tracer });

    assertEquals(result, { gapHours: null });
    assertEquals(messages[1].content, `${NOTE_NEXT_DAY} hello`);
    assertEquals(messages[3].content, `${NOTE_NEXT_DAY} any news`);
    assertMatch(notes[0], /unavailable \(no decision log\)/);
    assertMatch(notes[1], /zone=America\/Chicago messages=2 new=0 gap=none/);
});

Deno.test("prefix — the explainer joins a system prompt", async () => {
    const { messages } = await stamp({
        messages: [
            { role: "system", content: "Be brief.\n\nYou are a helper." },
            user("hello"),
        ],
    }, { receivedAt: FIRST_AT });

    assertEquals(messages.length, 2);
    assertEquals(
        messages[0].content,
        `Be brief.\n\nYou are a helper.\n\n${EXPLAINER}`,
    );
});

Deno.test("prefix — no user message, nothing to stamp", async () => {
    const body = { messages: [{ role: "system", content: "Be brief." }] };

    const { result, messages } = await stamp(body, { receivedAt: FIRST_AT });

    assertEquals(result, null);
    assertEquals(messages, [{ role: "system", content: "Be brief." }]);
});
