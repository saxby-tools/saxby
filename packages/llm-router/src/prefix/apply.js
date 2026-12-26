//  =====================================================================
//  Applying the time note
//  =====================================================================
//  Puts the note on every user message the model will receive, and the
//  explainer in the system prompt. The chat route runs it after the
//  /command strip and the catalog's system_prefix, in one step that
//  routed, bypass and raw requests all take, so the note sits on
//  exactly what goes upstream. Only on a request that is going to be
//  sent: one refused by routing or by the memory gate is never
//  stamped, and leaves no first-seen time behind. Never on a request
//  that is not chat: explain sizes the note for its estimate
//  (pipeline/added-weight.js) and adds none.
//
//  Saxby holds nothing between requests and sees the whole message
//  list on each one, so the time it can put on an earlier message is
//  the time of the first request that carried it. That lives in the
//  decision log's message_seen table (log/schema.js, v7), keyed by
//  conversation and message hash under the prompt hash's keyed scheme:
//  no text. The latest message gets the request's arrival time; a
//  message pasted in from elsewhere gets its paste time, which is
//  right.
//
//  The hash is of everything the message holds: its text, and its
//  images, clips and any other part (hashConversation, below). Through
//  v0.9.10 it was of the text alone. A message with no text hashed as
//  an empty one, so every spoken message was the same message, and
//  every conversation that opened with one was the same conversation:
//  a new one was stamped with the oldest one's time and told it had
//  resumed after weeks away.
//
//  The conversation key is the first user message's hash. Two
//  conversations that open with the same message share a key, and
//  then share a first-seen time for that message and for any later
//  one that repeats, word for word, in both. A client that trims the
//  oldest message from the history changes the key, and every message
//  is stamped with that request's time, as on a first request. Both
//  are taken over anything that needs a client to send a conversation
//  id.
//
//  The table is observability's, never load-bearing. With no decision
//  log, or one that cannot be read, every message gets the arrival
//  time, and the trace says so.

import { readMessageContent, replaceMessageText } from "../pipeline/extract.js";
import { EXPLAINER, formatNote, gapHoursBetween } from "./note.js";

const ROLE_USER = "user";
const ROLE_SYSTEM = "system";
const PART_TEXT = "text";

//  Between the note and the message, and between a system prompt and
//  the explainer, as the lab's harness joined them.
const NOTE_JOIN = " ";
const EXPLAINER_JOIN = "\n\n";

//  Hours as logged: two decimals, enough to tell 27.5 from 27.
const GAP_DECIMALS = 100;

//  Between the hashes a message with media is hashed from.
const HASH_JOIN = "\n";

const REASON_NO_LOG = "no decision log";

//  ---------------------------------------------------------------------
//  Reading the conversation
//  ---------------------------------------------------------------------

/**
 * The user messages, in order.
 * @param {Object} body
 * @returns {Object[]}
 */
function userMessages(body) {
    return (body.messages || []).filter(
        (message) => message?.role === ROLE_USER,
    );
}

/**
 * The parts of a message that are not text, in the order they came:
 * its images, its clips and any part of another kind. The parts
 * themselves and never copies, since a clip can be megabytes and
 * this runs on every chat request, with the time note on or off.
 * @param {string | Array<Object> | unknown} content
 * @returns {Object[]}
 */
function readMedia(content) {
    if (!Array.isArray(content)) {
        return [];
    }

    return content.filter((part) => part?.type !== PART_TEXT);
}

/**
 * Lists what each user message holds as the client sent it, in
 * order: its text, and its parts that are not text.
 *
 * Called before anything rewrites a message. The /command strip and
 * the note itself both change what goes upstream, but the client
 * keeps its own copy and sends that back next turn, so the hashes
 * must be of the message as it arrived. No positions: a
 * system_prefix may add a message in front before the note is
 * applied, and the user messages are found again by role then.
 * @param {Object} body - the parsed request body
 * @returns {Array<{ text: string, media: Object[] }>}
 */
export function readConversation(body) {
    return userMessages(body).map((message) => ({
        text: readMessageContent(message.content).text,
        media: readMedia(message.content),
    }));
}

/**
 * The keyed hash of a message that holds more than text: the hash of
 * its text, then the hash of each other part, hashed once more as one
 * list.
 *
 * Two clips are then two messages, and a clip the client sends back
 * next turn is the same message it was. A part is hashed as the JSON
 * it arrived as, whatever its kind, so a kind Saxby has no name for
 * counts too. The part hashes are sorted, so the same parts in
 * another order are the same message: Saxby itself sends a clip
 * upstream ahead of an image the client put first
 * (pipeline/audio-first.js).
 *
 * One part at a time. Hashing a part makes a copy of it as text and
 * another as bytes, so all at once holds the conversation's media
 * twice over while it runs. Hashing twenty clips at once was about
 * 7 ms faster, and over 30 requests back to back the process grew by
 * about 270 MiB, against 56 MiB this way.
 *
 * Only the last hash is kept. The list is hashed again, so
 * message_seen holds no part's own hash either.
 * @param {string} textHash - the keyed hash of the message's text
 * @param {Object[]} media - its parts that are not text
 * @param {Object} log - the decision log
 * @returns {Promise<string>}
 */
async function hashWithMedia(textHash, media, log) {
    const parts = [];

    for (const part of media) {
        parts.push(await log.hashPrompt(JSON.stringify(part)));
    }

    parts.sort();

    return log.hashPrompt([textHash, ...parts].join(HASH_JOIN));
}

/**
 * One keyed hash per user message, in order, under the prompt hash's
 * scheme.
 *
 * First the text of every message, as every message was hashed
 * before media was covered. For a message that is text and nothing
 * else that is its hash, unchanged: the rows already in message_seen
 * were written that way, and they have to keep matching.
 *
 * Then a message with any other part has those parts counted in
 * (hashWithMedia), one message at a time.
 *
 * Every byte of every part is read, on every request with the note
 * on, since the client sends the whole conversation each time.
 * Measured on Dec. 25, 2026, on an M5 Max, for user messages that
 * each hold a 30-second WAV clip of 1.2 MiB: 0.65 ms for one, and
 * 11.6 ms for twenty, a 24 MiB request. About half a millisecond for
 * each MiB of media. The same conversations with the clips taken out
 * took 0.04 ms and 0.5 ms. A part also costs about 13 microseconds
 * whatever its size, one more call to the hasher: 1,000 small parts
 * in one message took 14 ms. With the note off nothing is hashed.
 * @param {Array<{ text: string, media: Object[] }>} conversation
 * @param {Object} log - the decision log
 * @returns {Promise<string[]>}
 */
async function hashConversation(conversation, log) {
    const hashes = await Promise.all(
        conversation.map((message) => log.hashPrompt(message.text)),
    );

    for (let i = 0; i < conversation.length; i++) {
        const media = conversation[i].media;

        if (media.length === 0) {
            continue;
        }

        hashes[i] = await hashWithMedia(hashes[i], media, log);
    }

    return hashes;
}

/**
 * The conversation's first-seen rows, or why there are none.
 * @returns {{ seen: Map<string, string> | null, reason: string | null }}
 */
function lookupFirstSeen(log, conversationKey) {
    if (!log) {
        return { seen: null, reason: REASON_NO_LOG };
    }

    try {
        return { seen: log.findFirstSeen(conversationKey), reason: null };
    } catch (err) {
        return { seen: null, reason: err.message };
    }
}

//  ---------------------------------------------------------------------
//  Working out the times
//  ---------------------------------------------------------------------

/**
 * The instant each note names. The latest message is this request's
 * arrival; an earlier one is when it was first seen, or the arrival
 * when nothing says.
 * @returns {number[]} epoch milliseconds, one per user message
 */
function stampTimes(conversation, hashes, seen, receivedMs) {
    const times = [];
    const last = conversation.length - 1;

    for (let i = 0; i < conversation.length; i++) {
        if (i === last) {
            times.push(receivedMs);
            continue;
        }

        const firstSeen = seen?.get(hashes[i]);

        if (firstSeen === undefined) {
            times.push(receivedMs);
            continue;
        }

        times.push(Date.parse(firstSeen));
    }

    return times;
}

/**
 * Hours since the previous user message was first seen, for the
 * latest note's sentence. Null when there is nothing to say: the
 * sentence is off, the conversation is new, the previous message is
 * not in the table, or under an hour has passed.
 * @returns {number | null}
 */
function gapFor(settings, hashes, seen, receivedMs) {
    if (!settings.gap_sentence) {
        return null;
    }

    if (seen === null) {
        return null;
    }

    if (hashes.length < 2) {
        return null;
    }

    const previous = seen.get(hashes[hashes.length - 2]);

    if (previous === undefined) {
        return null;
    }

    const hours = gapHoursBetween(Date.parse(previous), receivedMs);

    if (hours === null) {
        return null;
    }

    return Math.round(hours * GAP_DECIMALS) / GAP_DECIMALS;
}

//  ---------------------------------------------------------------------
//  Rewriting the messages
//  ---------------------------------------------------------------------

/**
 * Puts the note in front of one message's text, as the text is NOW:
 * the /command strip has run since the conversation was read. Parts
 * keep their images and audio; a message with no text part, an image
 * alone, gets a text part holding the note, since the note has to
 * land somewhere the model reads.
 */
function prependNote(message, note) {
    const text = readMessageContent(message.content).text;
    const joined = text ? `${note}${NOTE_JOIN}${text}` : note;
    const content = replaceMessageText(message.content, joined);

    if (typeof content === "string") {
        message.content = content;
        return;
    }

    if (!Array.isArray(content)) {
        message.content = note;
        return;
    }

    if (!content.some((part) => part?.type === PART_TEXT)) {
        content.unshift({ type: PART_TEXT, text: note });
    }

    message.content = content;
}

/**
 * One note per user message, the gap on the latest. The messages are
 * found by role now, since applySystemPrefix may have put a message
 * in front of them since the conversation was read.
 */
function prependNotes(body, times, timezone, gapHours) {
    const targets = userMessages(body);
    const last = targets.length - 1;

    for (let i = 0; i < targets.length; i++) {
        const note = formatNote({
            at: times[i],
            timezone,
            gapHours: i === last ? gapHours : null,
        });

        prependNote(targets[i], note);
    }
}

/**
 * Adds the explainer to the system prompt. After an existing system
 * message's text, where the lab put it, so a catalog system_prefix
 * merged in front stays in front; or as a new first message when
 * there is none to add to, as applySystemPrefix does.
 */
function addExplainer(body) {
    const messages = body.messages || [];
    const first = messages[0];

    if (first?.role === ROLE_SYSTEM) {
        if (typeof first.content === "string") {
            first.content = `${first.content}${EXPLAINER_JOIN}${EXPLAINER}`;
            return;
        }
    }

    messages.unshift({ role: ROLE_SYSTEM, content: EXPLAINER });
    body.messages = messages;
}

//  ---------------------------------------------------------------------
//  Remembering what was seen
//  ---------------------------------------------------------------------

/**
 * Queues a first-seen row for every message not already in the
 * table. Nothing is written when the table could not be read: a
 * write would likely fail the same way, and a row with the wrong
 * time is worse than none.
 * @returns {number} how many rows were queued
 */
function rememberNew(log, conversationKey, hashes, seen, receivedAt) {
    if (seen === null) {
        return 0;
    }

    const fresh = [...new Set(hashes.filter((hash) => !seen.has(hash)))];

    if (fresh.length === 0) {
        return 0;
    }

    log.rememberFirstSeen(conversationKey, fresh, receivedAt);

    return fresh.length;
}

//  ---------------------------------------------------------------------
//  Entry point
//  ---------------------------------------------------------------------

/**
 * Stamps every user message with the time it was first seen and puts
 * the explainer in the system prompt. Returns what the decision log
 * records, or null when the feature is off or there is no user
 * message to stamp.
 *
 * @param {Object} body - the request body, as it will go upstream;
 *   rewritten in place
 * @param {Array<{ text: string, media: Object[] }>} conversation - from
 *   readConversation, read before any rewrite
 * @param {Object} options
 * @param {Object} options.config - the running config
 * @param {Object | null} options.log - the decision log, or none
 * @param {string} options.receivedAt - the request's arrival, ISO
 * @param {Object} [options.tracer] - the request's tracer
 * @returns {Promise<{ gapHours: number | null } | null>}
 */
export async function applyMessagePrefix(body, conversation, options) {
    const settings = options.config.message_prefix;

    if (!settings?.enabled) {
        return null;
    }

    if (conversation.length === 0) {
        return null;
    }

    const receivedMs = Date.parse(options.receivedAt);

    let hashes = [];
    let conversationKey = null;
    let lookup = { seen: null, reason: REASON_NO_LOG };

    if (options.log) {
        hashes = await hashConversation(conversation, options.log);
        conversationKey = hashes[0];
        lookup = lookupFirstSeen(options.log, conversationKey);
    }

    const times = stampTimes(conversation, hashes, lookup.seen, receivedMs);
    const gapHours = gapFor(settings, hashes, lookup.seen, receivedMs);

    prependNotes(body, times, settings.timezone, gapHours);
    addExplainer(body);

    const added = rememberNew(
        options.log,
        conversationKey,
        hashes,
        lookup.seen,
        options.receivedAt,
    );

    if (lookup.reason !== null) {
        options.tracer?.note(
            `first-seen times unavailable (${lookup.reason}); ` +
                `arrival time on every message`,
        );
    }

    options.tracer?.note(
        `zone=${settings.timezone} messages=${conversation.length} ` +
            `new=${added} gap=${gapHours ?? "none"}`,
    );

    return { gapHours };
}
