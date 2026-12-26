//  =====================================================================
//  The weight of what Saxby adds
//  =====================================================================
//  extractIntent weighs the request the client sent. Saxby then adds
//  text of its own before the request goes upstream: the time note on
//  every user message, with one explainer line in the system prompt,
//  and the picked model's system_prefix. Through v0.9.10 neither was
//  in the estimate. The context-fit check weighed a request smaller
//  than the one that was sent, and est_tokens ran under the backend's
//  count by the same amount on every such row.
//
//  The two are counted at different moments, because one depends on
//  the model and the other does not:
//
//    the time note      before the tiers run, so the fit check and
//                       the row both hold it
//    the system_prefix  model by model. The fit check charges each
//                       candidate its own (resolve.js, neededFor),
//                       and once a model is picked the routes add
//                       that model's to the estimate the row holds
//
//  Both of those use estimatePrefixTokens, so for the picked model
//  the size the check weighed and the size on the row are one number.
//  The estimate a route hands the pipeline must carry no prefix: one
//  that did would be charged it a second time there.
//
//  Everything here is synchronous and reads no log. The exact notes
//  are not known until the decision log has been asked when each
//  message was first seen, which is an await the tiers must not wait
//  for. So the note is sized, not built: one note for the moment the
//  request arrived, times the user messages. A note for another day
//  differs by the length of a weekday or a month name.
//
//  Two small things are left out on purpose. The separators Saxby
//  joins its text with are a character or two each. The sentence the
//  latest note may carry about time away, about a dozen tokens, is
//  there only when the conversation sat idle for an hour or more.
//
//  Text is charged at the prose rate, the number extract.js uses for
//  every message but the last.

import { CHARS_PER_TOKEN_PROSE } from "./detect.js";
import { EXPLAINER, formatNote } from "../prefix/note.js";

const ROLE_USER = "user";

/**
 * How many user messages a body holds, which is how many notes the
 * time note adds. The body has passed the body check, so `messages`
 * is an array of objects or is not there.
 */
function countUserMessages(body) {
    let count = 0;

    for (const message of body.messages ?? []) {
        if (message.role === ROLE_USER) {
            count++;
        }
    }

    return count;
}

/**
 * Tokens the time note will add to a request: one note on each user
 * message, and the explainer line in the system prompt. 0 when
 * `message_prefix` is off, and 0 for a request with no user message,
 * which gets neither.
 *
 * @param {Object} body - the parsed request body, as the client sent it
 * @param {Object} config - the running config
 * @param {string} receivedAt - the request's arrival, ISO
 * @returns {number} whole tokens
 */
export function estimateNoteTokens(body, config, receivedAt) {
    const settings = config.message_prefix;

    if (!settings?.enabled) {
        return 0;
    }

    const notes = countUserMessages(body);

    if (notes === 0) {
        return 0;
    }

    const note = formatNote({
        at: Date.parse(receivedAt),
        timezone: settings.timezone,
    });

    const chars = notes * note.length + EXPLAINER.length;

    return Math.ceil(chars / CHARS_PER_TOKEN_PROSE);
}

/**
 * Tokens a model's `system_prefix` adds to a request sent to it. 0
 * for a model with none, for a model the catalog does not hold, and
 * for no model at all, which is a refused request.
 *
 * @param {Object} config - the running config
 * @param {string | null} model - a catalog key: a candidate the fit
 *     check is weighing, or the model that was picked
 * @returns {number} whole tokens
 */
export function estimatePrefixTokens(config, model) {
    if (typeof model !== "string") {
        return 0;
    }

    //  An own key only. A plain read of `catalog[model]` answers for
    //  `constructor` and `toString` too, from Object.prototype.
    if (!Object.hasOwn(config.catalog, model)) {
        return 0;
    }

    const prefix = config.catalog[model].system_prefix;

    if (!prefix) {
        return 0;
    }

    return Math.ceil(prefix.length / CHARS_PER_TOKEN_PROSE);
}

/**
 * What extractIntent read, with `tokens` more on its estimate. Always
 * a new object: the extraction it was given is left as it was, so the
 * size the fit check was handed and the size the row holds can both
 * be kept. `chars` is not changed. It counts the text the client sent.
 *
 * @param {Object} extracted - from extractIntent
 * @param {number} tokens - whole tokens to add
 * @returns {Object} the same shape as `extracted`
 */
export function withAddedTokens(extracted, tokens) {
    return {
        ...extracted,
        metrics: {
            ...extracted.metrics,
            estimatedTokens: extracted.metrics.estimatedTokens + tokens,
        },
    };
}
