//  =====================================================================
//  The body check
//  =====================================================================
//  Says what is wrong with a chat request's body before anything reads
//  it, so a bad body is the caller's 400 and never Saxby's 500.
//
//  Through v0.9.10 nothing checked. `messages` sent as a string threw
//  where the conversation is read, in every mode. A null entry threw
//  where the last user message is found, when routed. A `model` that
//  was not a string threw where the name is classified. Each was a
//  500 with no reason given, and no row in the decision log.
//
//  The check covers what Saxby itself reads or rewrites, and stops
//  there: the body as a whole, `model`, `messages`, each message, its
//  `content`, each part, and a text part's `text`. Every mode is held
//  to it, because every mode is rewritten: a system_prefix, the time
//  note and the audio move all walk the messages of a bypass or raw
//  request too.
//
//  It does not ask for what Saxby can do without. A body with no
//  `messages` and a request with no `model` pass, as they always have,
//  and the backend answers for them. Nothing else in the body is
//  judged: roles, tools and tool calls are read with care where they
//  are read, and are the backend's to refuse.
//
//  A problem never quotes the body. It names a field by its path,
//  `messages[2].content[0]`, and says what was expected. The path is
//  made of field names and positions, so the sentence holds no user
//  text and can go to the client and to the trace as it is.

/** The body as a whole was not a JSON object. */
export const PART_BODY = "body";

/** The `model` field. */
export const PART_MODEL = "model";

/** The `messages` field, or anything inside it. */
export const PART_MESSAGES = "messages";

const TYPE_TEXT = "text";

/**
 * True for what JSON calls an object: not null, and not an array.
 */
function isObject(value) {
    if (typeof value !== "object") {
        return false;
    }

    if (value === null) {
        return false;
    }

    return !Array.isArray(value);
}

/**
 * True when a field was left out, or sent as null. Both mean "not
 * given" in a chat request: an assistant turn that is only tool
 * calls sends `content: null`.
 */
function isAbsent(value) {
    if (value === undefined) {
        return true;
    }

    return value === null;
}

function problem(part, message) {
    return { part, message };
}

/**
 * What is wrong with one part of a message's content, or null.
 */
function checkPart(part, path) {
    if (!isObject(part)) {
        return problem(PART_MESSAGES, `'${path}' must be an object.`);
    }

    if (part.type !== TYPE_TEXT) {
        return null;
    }

    if (isAbsent(part.text)) {
        return null;
    }

    if (typeof part.text !== "string") {
        return problem(PART_MESSAGES, `'${path}.text' must be a string.`);
    }

    return null;
}

/**
 * What is wrong with one message's content, or null. A string, an
 * array of parts and no content at all are the three shapes a chat
 * request has.
 */
function checkContent(content, path) {
    if (isAbsent(content)) {
        return null;
    }

    if (typeof content === "string") {
        return null;
    }

    if (!Array.isArray(content)) {
        return problem(
            PART_MESSAGES,
            `'${path}' must be a string or an array of parts.`,
        );
    }

    for (let i = 0; i < content.length; i++) {
        const found = checkPart(content[i], `${path}[${i}]`);

        if (found) {
            return found;
        }
    }

    return null;
}

/**
 * What is wrong with `messages`, or null. The first problem found is
 * the one reported.
 */
function checkMessages(messages) {
    if (isAbsent(messages)) {
        return null;
    }

    if (!Array.isArray(messages)) {
        return problem(PART_MESSAGES, "'messages' must be an array.");
    }

    for (let i = 0; i < messages.length; i++) {
        const path = `messages[${i}]`;

        if (!isObject(messages[i])) {
            return problem(PART_MESSAGES, `'${path}' must be an object.`);
        }

        const found = checkContent(messages[i].content, `${path}.content`);

        if (found) {
            return found;
        }
    }

    return null;
}

/**
 * Checks a parsed chat request body. Returns null when Saxby can
 * read it, or the first problem found.
 *
 * `part` is one of a fixed few names, for the decision log's route.
 * `message` is the sentence for the client. Neither holds anything
 * from the body but field names and positions.
 *
 * @param {unknown} body - what the request's JSON parsed to
 * @returns {{ part: string, message: string } | null}
 */
export function checkChatBody(body) {
    if (!isObject(body)) {
        return problem(PART_BODY, "Body must be a JSON object.");
    }

    if (!isAbsent(body.model)) {
        if (typeof body.model !== "string") {
            return problem(PART_MODEL, "'model' must be a string.");
        }
    }

    return checkMessages(body.messages);
}
