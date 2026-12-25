//  =====================================================================
//  Audio first
//  =====================================================================
//  Moves a message's audio parts ahead of its other parts before the
//  request goes upstream.
//
//  A model may only use a clip that comes before the text. Measured
//  on Dec. 24, 2026, with Voxtral Mini 3B on Ollama build
//  0.40.25+saxby.7fd0400c, a patched build; stock 0.40.25 was not
//  tested. Through Saxby as it was then, before this file, and
//  straight to Ollama's /v1/chat/completions, temperature 0, two
//  runs each:
//
//    text, then audio   392 prompt tokens   "I can't transcribe audio"
//    audio, then text   393 prompt tokens   the correct transcript
//
//  The token counts say the clip reached the model both times; only
//  the order differed. OpenAI's own examples put the text first, so a
//  stock client sends the order that failed.
//
//  Every audio request, every model, with no switch (AGENTS.md). One
//  audio model was measured. A message that puts text between two
//  clips on purpose loses that layout: both clips lead, then the text.
//
//  Only the chat route calls this (routes/v1/chat.js), in all three
//  of its modes, on a request it is about to send. The catch-all
//  (routes/catch-all.js) passes every other path to the backend as it
//  came and reorders nothing. Ollama's own /api/chat put the clip
//  first by itself when that was measured. On any other path that
//  takes parts in order, the order is the client's.
//
//  Every message is moved, not only the latest, and the same way each
//  time. A client keeps its own copy of the conversation and sends it
//  all back on the next turn, text first again. If only the latest
//  message were moved, last turn's message would go upstream in a
//  different order than it did a turn ago: the backend's cached
//  prefix would stop matching there, so the clip and everything after
//  it would be read again, and the model would meet that clip behind
//  its text, the order that failed.
//
//  Nothing that reads a message sees a difference. The text parts
//  keep their order among themselves, so readMessageContent
//  (extract.js) returns the same text and the same counts before and
//  after, and the prompt hash does not move. The conversation key and
//  the message_seen hashes cover a message's other parts as well as
//  its text, and read them in no order (prefix/apply.js), so a clip
//  moved ahead of an image does not move them either.

const PART_AUDIO = "input_audio";

function isAudio(part) {
    return part?.type === PART_AUDIO;
}

/**
 * Whether an audio part sits behind a part of another kind. False
 * for parts with no audio and for audio already in front, so those
 * messages are left as the very objects the client sent.
 */
function hasAudioBehind(parts) {
    let seenOther = false;

    for (const part of parts) {
        if (!isAudio(part)) {
            seenOther = true;
            continue;
        }

        if (seenOther) {
            return true;
        }
    }

    return false;
}

/**
 * The same parts with the audio in front. Each kind keeps its own
 * order: two clips stay first and second, and an image stays where
 * it was among the text.
 */
function audioInFront(parts) {
    const audio = [];
    const rest = [];

    for (const part of parts) {
        if (isAudio(part)) {
            audio.push(part);
            continue;
        }

        rest.push(part);
    }

    return [...audio, ...rest];
}

/**
 * Moves the `input_audio` parts of every message ahead of its other
 * parts. A message with string content, with no audio, or with its
 * audio already in front is not touched.
 *
 * Returns how many messages changed, so the count can be logged: a
 * reordered message is a request the client did not write. The trace
 * is told only when something moved.
 *
 * @param {Object} body - the request body, as it will go upstream;
 *   rewritten in place
 * @param {Object | null} [tracer] - the request's tracer
 * @returns {number} how many messages were reordered
 */
export function moveAudioFirst(body, tracer = null) {
    if (!Array.isArray(body.messages)) {
        return 0;
    }

    let moved = 0;

    for (const message of body.messages) {
        const parts = message?.content;

        if (!Array.isArray(parts)) {
            continue;
        }

        if (!hasAudioBehind(parts)) {
            continue;
        }

        message.content = audioInFront(parts);
        moved++;
    }

    if (moved === 0) {
        return 0;
    }

    tracer?.audio(moved);

    return moved;
}
