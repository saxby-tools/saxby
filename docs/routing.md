# Routing

Saxby shows clients one model, `saxby`. Ask for it, and Saxby
reads the request, picks a model from your catalog, and forwards the
request there. This page explains how it picks, and how to see why it
picked what it did.

## Three ways to ask

The `model` field of a chat request decides whether Saxby routes at
all:

| `model`         | What happens                                 |
| --------------- | -------------------------------------------- |
| `saxby`         | Saxby routes the request, as described below |
| `saxby/<model>` | Sent straight to `<model>`; no routing       |
| anything else   | Forwarded under that name; no routing        |

`GET /v1/models` lists `saxby` plus `saxby/<model>` for every
catalog entry, so a client's model picker can offer both. Every
request is logged either way: routed requests with their tier,
the other two as `bypass` and `raw`.

## A body Saxby cannot read

Before anything else, Saxby checks that it can read the request:

- The body is a JSON object.
- `model`, when sent, is a string.
- `messages`, when sent, is an array of objects.
- A message's `content` is a string or an array of parts, or is left
  out, as on an agent's tool-call turn.
- Each part is an object, and a text part's `text`, when sent, is a
  string.

A body that fails is refused with a 400 and code `invalid_body`. The
message names the field by its place and never repeats what was in
it:

```json
{
    "error": {
        "message": "'messages[2].content' must be a string or an array of parts.",
        "type": "invalid_request_error",
        "code": "invalid_body"
    }
}
```

This holds however the request names a model. Nothing is sent
upstream and no model is loaded.

Saxby checks only what it reads or rewrites itself. A request with no
`messages` or no `model` passes, and the backend answers for it. So
does one whose roles, tools or tool calls are of any shape.

## The tiers

A routed request goes through up to three tiers, cheapest first. The
first tier that finds an answer wins. Each tier that declines records
why, so a surprising route can always be explained.

### Tier 1: an explicit choice

If the last user message starts with `/` and a persona's name, as in
`/coder fix this`, that persona's `default_model` gets the request.
The `/coder` is removed before the model sees the prompt. An unknown
command is left alone, so you see your own typo instead of having it
silently eaten.

An explicit choice always wins, even over the checks below. It is
yours.

### The client route

Next, Saxby looks for a `client_routes` entry for the client that
sent the request. If the config has one, the model it names gets the
request and routing ends there. Tiers 2 and 3 do not run, and no
embedding is made. The text is never read for intent.

It is for a client whose text says nothing about the job. A grammar
checker is handed prose about code, and Tier 2 would read that as
code.

It comes after Tier 1, so a `/command` still wins. It applies only
when the client asks for `saxby`: a `saxby/<model>` name skips
routing as always. It has one model and no fallback. If that model
cannot take the request, the request is refused, as
[Requirements](#requirements) and
[Fitting the context window](#fitting-the-context-window) say below.

A client with no entry goes on to Tier 2, and the reason is recorded
with the signature Saxby looked up.

The client is named by its `User-Agent`, which any client can set.
So a route is a preference, not a restriction. See
[Client routes](configuration.md#client-routes) for the setting.

### Tier 2: structure

Saxby scans the last user message for structure — code, file paths,
stack traces, tables, math — and turns what it finds into tags. The
scan works on structure, not words, so it behaves the same in any
language.

| Found                                            | Tags                        |
| ------------------------------------------------ | --------------------------- |
| Code fences, inline code                         | `TAG_CODER`                 |
| A diff                                           | `TAG_CODER`                 |
| A stack trace                                    | `TAG_CODER`, `TAG_DEBUG`    |
| A file path                                      | `TAG_CODER`                 |
| Two or more distinct file paths                  | also `TAG_MULTI_FILE`       |
| A JSON payload, CSV-style rows, a Markdown table | `TAG_DATA`                  |
| Block math, a LaTeX environment, a TeX macro     | `TAG_MATH`, `TAG_REASONING` |
| An image                                         | `TAG_VISION`                |
| Audio                                            | `TAG_AUDIO`                 |

Single-dollar math is deliberately not detected: currency shows up in
prompts far more often than inline LaTeX, and a `$` inside a code
fence is never math. File paths count wherever they appear, including
inside pasted code, since a path in a diff or stack trace is real
signal. Headings, lists and section headers are recorded as evidence
but produce no tag.

**Tier 2a** looks for catalog models whose `capabilities` claim those
tags. Each model scores one point per matching tag, and the highest
score wins. Ties go to a model some persona uses as its
`default_model`, then to the alphabetically first name, so reordering
your config file never changes a route.

**Tier 2b** runs only if no model matched. It looks for personas whose
`tags` match instead, and sends the request to the best one's
`default_model`. This keeps routing working while a catalog is only
partly tagged.

### Tier 3: meaning

Tier 3 runs only when Tiers 1 and 2 both found nothing. It embeds the
prompt and compares it with every persona's exemplars. If the closest
persona's score clears the profile's `threshold`, its
`default_model` gets the request.

It also records the **margin**, the gap to the closest _other_
persona. A small margin means two personas are fighting over a
prompt, usually because their exemplars overlap. The score and margin
are logged even when Tier 3 loses, because a near miss is exactly the
number threshold tuning needs.

Tier 3 costs one embedding call, which is why it runs last. If the
embedder is down, routing continues without it.

### The fallback

When no tier finds an answer, the request goes to
`global_default_model`.

## Requirements

`TAG_VISION` and `TAG_AUDIO` are not preferences. A model that cannot
see is not a worse choice for an image, it is a broken one. So these
two tags filter instead of score: in both parts of Tier 2, a model
that does not claim the requirement is never considered, however well
it matches otherwise.

If no model in the catalog claims a requirement, nothing can serve
the request. Saxby refuses it instead of guessing, with a 400 and
code `unmet_requirement`:

```json
{
    "error": {
        "message": "No model in this Saxby catalog claims TAG_AUDIO, so nothing here can handle audio. Add TAG_AUDIO to the capabilities of a model that can.",
        "type": "invalid_request_error",
        "code": "unmet_requirement"
    }
}
```

Tier 3 is skipped in that case, and nothing is sent upstream. A
Tier 1 `/command` still goes where it was told.

A client route is held to the same two tags, against the one model
it names. If that model does not claim a requirement, the request is
refused with the same code, even when another model in the catalog
could take it. The message names the route, since that is the line
to change:

```json
{
    "error": {
        "message": "The client route client_routes.leantype sends this client to 'phi4-mini:latest' and nowhere else. That model does not claim TAG_VISION, so it cannot handle images. Point client_routes.leantype at a model that can take the request, or remove it.",
        "type": "invalid_request_error",
        "code": "unmet_requirement"
    }
}
```

## Background requests

A request that sets `stream: false` is treated as background work —
the titles, tags and follow-up questions chat apps generate — and
gets `TAG_BACKGROUND`. Its structure is still recorded as evidence,
but produces no tags. Image and audio
requirements are kept. See [Configuration](configuration.md) for why, and how
to turn it off.

## Fitting the context window

After a tier picks its candidates, Saxby checks that the request
fits. It estimates the size of the **whole** request — system prompt
and every turn, not just the last user message — at roughly four
characters per token. Code blocks in the last user message are
charged at a denser rate, three characters per token. Every other
message counts at four whatever it holds. That includes a tool's
answer, which in an agent's loop comes after the last user message.
The tool schemas sent with the request and the tool calls on any
assistant turn are JSON, so they count at the code rate too. Any
candidate whose `max_context` is smaller is skipped, with the reason
recorded.

If every candidate is too small, Saxby falls back to the global
default, but only if it fits and meets any requirement. Otherwise it
uses the capable model with the largest context window, chosen from
the models routing can reach: one that claims a tag in
`capabilities`, or that a persona names as its `default_model`. A
model with neither is in the catalog to be asked for by name, and it
is never a fallback; see
[The catalog](configuration.md#the-catalog).

If no model routing can reach can take the request, Saxby refuses
it. The refusal gives the size it needed and the largest window in
the catalog. When a model kept out of routing had room, the refusal
names that model instead, and the decision's `skipped` list records
why it was passed over.

A client route has one candidate and no fallback. If the request
does not fit the route's model, Saxby refuses it with the size it
needed, that model's window and the route's name. It does not move
the request to a bigger model: the route says where this client's
requests go, and a quiet move would undo it without anyone seeing.

A model's own `system_prefix` counts against its own window. It is
sent with every request to that model and to no other, so Saxby adds
it model by model: each candidate is weighed as the request plus its
own prefix. A model that has room for the request and not for its
prefix as well is skipped like any other, and the reason gives the
size it was weighed at:

```
context 150 < needed 160
```

The last resort and a client route are held to the same sum. A
refusal names the request's size without any prefix, since the
models it turned down each have their own. If a prefix is what ruled
a model out, the refusal ends by naming that model and its size:

```
No model in this Saxby catalog fits a request of about 60 tokens. The largest context window in the catalog is 150. A model's own system_prefix is counted with the request, which makes it about 160 tokens for 'small-model'.
```

A client route has one model, so its refusal gives the one size,
prefix included, and says so: "This request is about 160 tokens with
that model's system_prefix, and that model's context window is 150."
Through v0.9.10 the check left the prefix out, and a request within a
prefix's length of a model's window was sent to that model.

The estimate reads three things in the request: the text of every
message, the `tools` array, and the name and arguments of every tool
call. Then it adds what Saxby itself will add before the request is
sent:

- The [time note](configuration.md#message-prefix), when it is on:
  one note for each user message, and the line it puts in the system
  prompt. That is about 100 tokens on a request with one user
  message, and about 15 more for each further one. The note is sized
  before a model is picked, so the fit check weighs it for every
  candidate.
- A model's `system_prefix`, at four characters per token. The fit
  check adds each candidate's own, as said above. The logged estimate
  holds the prefix of the model that was picked, so for that model it
  is the size the check weighed.

Nothing else adds to it:

- Images and audio are counted in the request but do not yet add to
  its size.
- No other field of a message is read, such as reasoning text a
  client sends back with an assistant turn.
- The sentence the latest time note may carry about time away, about
  a dozen tokens, is left out. So are the spaces and line breaks
  Saxby joins its own text with.
- The backend wraps the request in its own chat template, which adds
  tokens Saxby never sees.

[Checking the estimate](#checking-the-estimate) shows how close it
runs on your own traffic.

## Audio goes first

A message can hold a sound clip beside its text, as an `input_audio`
part. Before a chat request goes to the backend, Saxby moves every
clip in a message ahead of that message's other parts. Text then
audio goes out as audio then text.

The reason is one measurement. On Dec. 24, 2026, Voxtral Mini 3B was
sent a clip and text in each order, at temperature 0, twice each. The
backend was Ollama build `0.40.25+saxby.7fd0400c`, a patched build;
stock 0.40.25 was not tested.

| Parts in the user message | Prompt tokens | Answer                                     |
| ------------------------- | ------------- | ------------------------------------------ |
| text, then audio          | 392           | "I'm sorry, but I can't transcribe audio." |
| audio, then text          | 393           | the correct transcript                     |
| audio only                | 387           | answered the spoken question               |
| text only                 | 16            | asked for the audio                        |

The token counts show the clip reached the model in both of the first
two rows. Only the order decided whether the model used it. OpenAI's
own examples put the text first, so a client written from them sends
the order that failed. The result was the same straight to Ollama's
`/v1/chat/completions` and through Saxby as it was that day, before
this change, when it passed the parts on in the client's order.
Ollama's own `/api/chat` put the clip first by itself and transcribed
it.

It was measured again on Dec. 25, 2026, with the move in place. The
backend was Ollama build `0.40.26+saxby.421d5fe9`, a newer patched
build; stock Ollama was not tested this time either. The model was
the same Voxtral Mini 3B, at `Q4_K_M`. Twenty clips of one spoken
sentence each, 9 to 11 words and 2.8 to 3.6 seconds long, were sent
as a stock client sends them: the text "Transcribe this audio.", then
the clip. Every request was non-streaming, at temperature 0, one at a
time, with the reply capped at 64 tokens. A reply passed when it held
at least 90% of the sentence's words, a rule fixed before the first
request.

| The same 20 messages, text then audio | Prompt tokens | Passed   |
| ------------------------------------- | ------------- | -------- |
| through Saxby, which moved each clip  | 393           | 18 of 20 |
| straight to `/v1/chat/completions`    | 392           | 0 of 20  |

All 20 replies to the direct requests said the model could not
transcribe audio. A second pass through Saxby scored 17 of 20. In
both passes the model used the words of every clip, and the misses
were replies that answered or reworded the sentence instead of
writing it down.

The same run checked a message that is a clip and nothing else with
the [time note](configuration.md#message-prefix) on. The clip then
goes out ahead of a text part that holds only the note, an order that
had not been measured. Twenty spoken questions, each 1.5 to 2.4
seconds, were answered 19 times of 20 with the note on and 19 of 20
with it off, and both missed the same clip. A message that holds text
and a clip did worse with the note on; see
[Message prefix](configuration.md#message-prefix).

The limits of that run: the speech was synthetic, one clean voice in
English, every clip under four seconds; one model; and one run for
each case. The one repeat moved a count by one, so read each count as
give or take one.

How it works:

- It applies however the request names a model: `saxby`,
  `saxby/<model>` or any other name. There is no setting for it and
  no per-model switch.
- Clips keep their order among themselves. Everything else keeps its
  order too, so an image stays where it was among the text.
- Every message in the conversation is moved, the same way on every
  request, not only the latest one. A client sends its own text-first
  copy of the earlier turns back each time. The backend can reuse its
  cached work on a conversation only if those turns arrive exactly as
  they did the turn before.
- A message with no audio, or with its audio already in front, keeps
  the order it came in.

Only `POST /v1/chat/completions` is reordered, and only at that exact
path: `/v1/chat/completions/`, with a slash on the end, is another
path. Every other path goes to the backend as it came. Nothing on it
is moved, and nothing else Saxby adds to a chat request is added: no
client default, no `system_prefix`, no time note. A clip sent some
other way reaches the backend in the order the client chose. Ollama's
own `/api/chat` put the clip first by itself when it was measured, as
said above.

Three cautions:

- Only that one audio model was tested, and the move is made for
  every model.
- A message that puts text between two clips on purpose loses that
  layout: both clips go first, then the text.
- Images are not moved. Whether their place matters was not tested.

When a clip is moved, the decision log row says in how many messages,
in `audio_moved`, and `--verbose` prints an `AUDIO` line with the
same number. Neither holds anything from the message. With the
[time note](configuration.md#message-prefix) on, a message that is
audio alone counts too: its note is text, and the clip is moved ahead
of it. `/saxby/v1/explain` does not show the move, since it reports
the routing decision and forwards nothing.

The count describes a body that was sent. A request Saxby stops
first is never rewritten, so nothing in it is moved and its row holds
0: one refused by routing or by the memory gate, or one whose client
left while it waited for memory. The other columns that record what
Saxby added follow the same rule; see
[In the decision log](#in-the-decision-log).

## Seeing why

`POST /saxby/v1/explain` takes the same body as a chat request and
returns the whole decision as JSON. It never calls the upstream: no
tokens, no model load. It is the safe way to test routing.

For the same reason it cannot say whether the request would wait for
memory while a `saxby reserve` job holds a reservation. That verdict
depends on what is loaded at that second, a fact about the machine,
not the request. `GET /saxby/v1/reservations` shows the budget now,
and the `memory_events` table records what the gate decided for real
requests ([Memory broker](memory-broker.md#the-log)).

It reads `model` the way a chat request does. Send `saxby` to see
the tiers at work. A `saxby/<model>` or any other name comes back as
tier `bypass` or `raw` with that model selected, the same way the
decision log records it.

It weighs the request the way a chat request is weighed too. The
time note and the picked model's `system_prefix` are sized, never
added, so `evidence.metrics.estimatedTokens` is the number the
decision log's `est_tokens` would hold.

[A body Saxby cannot read](#a-body-saxby-cannot-read) is a 400 here
as well, in the same words. `explain` also asks for `messages`: with
none there is no decision to explain.

```bash
curl -s http://127.0.0.1:11435/saxby/v1/explain \
    -H "Content-Type: application/json" \
    -d '{"model": "saxby", "messages": [{"role": "user",
        "content": "move app/a.js into app/b.js"}]}'
```

`explain` names its caller the way a chat request is named, and a
client route depends on who asks. So `curl` is told what `curl`
would get. To see what another client would get, send that client's
signature in an `X-Title` header:

```bash
curl -s http://127.0.0.1:11435/saxby/v1/explain \
    -H "Content-Type: application/json" \
    -H "X-Title: leantype" \
    -d '{"model": "saxby", "messages": [{"role": "user",
        "content": "fix the grammar in this sentence"}]}'
```

A client route answers with tier `client` and route
`client:<signature>`. If a route you expected did not apply,
`client` says who Saxby took the caller for, and `abstentions` names
the signature it looked up.

The fields worth reading first:

| Field                             | Tells you                                                |
| --------------------------------- | -------------------------------------------------------- |
| `client`                          | Who Saxby took the caller for                            |
| `decision.tier`, `decision.route` | Which tier answered, and how                             |
| `decision.selected_model`         | Where the request would go                               |
| `decision.refusal`                | The message a refused client would get                   |
| `intent.tags`                     | What Tier 2 found                                        |
| `abstentions`                     | Why each tier that declined, declined                    |
| `semantic`                        | Tier 3's best match, score and margin, even when it lost |
| `skipped`                         | Models considered and turned down, and why               |

For many prompts at once, `saxby probe` prints Tier 3 scores and
margins for a list of prompts. Running the daemon with `--trace`
prints every decision and every abstention reason as requests arrive.
Every decision is also stored in the instance's decision log.

## In the decision log

Every chat request is one row in the `decision_log` table. The tiers
read the last user message and the fit check weighs the whole
request, so some columns describe one and some the other:

| Column                               | Describes                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `tags`                               | The last user message, plus `stream: false` on the request                |
| `features`, `histogram`              | The last user message                                                     |
| `lines`, `code_ratio`                | The last user message                                                     |
| `confidence`                         | The last user message: Tier 3's best score for it, or NULL                |
| `prompt_hash`, `prompt`              | The last user message                                                     |
| `chars`                              | The text of every message, and nothing else                               |
| `est_tokens`                         | The whole request: message text, `tools`, tool calls, and what Saxby adds |
| `prompt_tokens`, `completion_tokens` | The backend's own count: the prompt it built, and its reply               |

So `chars` and `lines` do not go together. A one-line question at the
end of a long conversation has 1 in `lines` and tens of thousands in
`chars`. Tool JSON is not text, so it is in `est_tokens` and not in
`chars`, and a request with many tools can show an estimate larger
than its `chars`. What Saxby adds is in `est_tokens` as well and
never in `chars`: the time note, and the picked model's
`system_prefix`. What the estimate leaves out is listed under
[Fitting the context window](#fitting-the-context-window). The last
user message is measured and hashed after a Tier 1 `/command` is
removed.

`confidence` is NULL in three cases: Tier 3 did not run; it ran and
could not score the prompt, as when the embedder is down or the
prompt is empty; or the row's tier is `refused`, even if Tier 3 had
scored the prompt first.

`prompt_tokens` and `completion_tokens` are NULL when the backend
sent no count, and when what it sent is not a whole number, zero or
more. Saxby stores the backend's count or nothing. It does not round
a fraction or read a number out of a string.

A request for `saxby/<model>`, or for any other model by name, is not
routed, so nothing in it is measured. Its row, tier `bypass` or
`raw`, holds zeros and empty values in every column above, except the
backend's two counts and `prompt_hash`, which is the hash of an empty
prompt.

Those zeros are not measurements, so the views leave them out of
anything they average. `v_client_mix` counts a `bypass` or `raw` row
in `requests`, because it is traffic, and leaves it out of
`avg_est_tokens`. A client that only ever names its model has NULL
there, not 0.

[A body Saxby could not read](#a-body-saxby-cannot-read) has a row
too, so a client that sends such bodies is still counted. Its tier is
`refused` and its `route` names the part at fault: `invalid:json`,
`invalid:body`, `invalid:model` or `invalid:messages`. Nothing in it
was measured, so it holds the same zeros, and `v_client_mix` leaves
it out of `avg_est_tokens` the same way. `requested_model` is empty
unless the request's `model` was a string.

Four columns record what Saxby added to a body: `system_prefix`,
`client_defaults`, `message_prefix` with `message_prefix_gap_hours`,
and `audio_moved`. They describe a body that went to the backend. A
row is written when the routing decision is made, with nothing in
them, and they are filled in when the body is rewritten and sent. A
request Saxby stopped was never rewritten, so its row goes on saying
nothing was added: `system_prefix`, `client_defaults` and the gap are
empty, and `message_prefix` and `audio_moved` are 0. That is every row
whose `outcome` is `refused`, `memory_refused` or `router_error`, an
`aborted` row whose client left while the request waited for memory,
and the open row of a request that was still waiting when saxbyd
stopped.

`router_error` is the outcome of a request whose body Saxby itself
failed to rewrite. The client got a 500 and nothing was sent. The row
is closed with that outcome so it does not read as a request that was
in flight when saxbyd stopped. It should not happen: a row that says
it is a bug in Saxby, and worth an issue.

One kind of row can say less than what happened. The log's writes are
queued and written about every half second. If saxbyd is killed
outright just after a request went upstream, by `SIGKILL`, a crash or
a power cut, the row may be on disk already while the write that
fills these four columns is lost. That row is open, with no
`outcome`, and says nothing was added to a request that was in fact
rewritten and sent. A normal stop writes the queue first, so it
leaves no such row.

`est_tokens` is worked out at the decision, before anything is added.
So a stopped row's estimate still counts the time note, and the
picked model's `system_prefix` when a model was picked, though the
row says neither was added. It is the size the request would have
gone out at. A refused row has no picked model, so its estimate holds
no prefix. That is the size a refusal names for the request. The one
exception is a client route to a model with a `system_prefix`: its
refusal names the size with the prefix, and the row's `skipped`
column holds that number while `est_tokens` holds the request
without it.

### Checking the estimate

`est_tokens` is Saxby's guess, made before the request is sent.
`prompt_tokens` is what the backend counted afterward. The
`v_token_estimate` view divides the first by the second, for every
routed request the backend counted:

```bash
sqlite3 -header -column ~/.config/saxby/decision-log.db \
    "SELECT * FROM v_token_estimate;"
```

Each row is one client, in one month, at one prompt size:

| Column                                | Meaning                                                              |
| ------------------------------------- | -------------------------------------------------------------------- |
| `month`                               | From `received_at`, in UTC                                           |
| `client_id`, `client_signature`       | The client, as the log names it                                      |
| `prompt_size`                         | By the backend's count: `<1k`, `1k-10k`, `10k-50k` or `50k+` tokens  |
| `requests`                            | How many requests the row adds up                                    |
| `avg_ratio`, `min_ratio`, `max_ratio` | `est_tokens` divided by `prompt_tokens`                              |
| `under`                               | Requests whose estimate was lower than the count                     |
| `worst_gap`                           | The most tokens one estimate fell short by; negative if all ran over |

A ratio of 1 is an exact estimate. Above 1, Saxby guessed high, which
can send a request to a larger model than it needed. Below 1 is the
unsafe side: the fit check passed a number smaller than the prompt.
Read `min_ratio` and `worst_gap` before `avg_ratio`. A good average
can hide a few requests that ran far under.

Small prompts are the exception. The chat template's few fixed tokens
are a visible share of a short prompt, so in a `<1k` row `under` can
equal `requests` and the ratios can read low on healthy traffic. Read
`worst_gap` there. A shortfall of tens of tokens is noise.

`bypass` and `raw` rows are left out, since they are never
estimated. The view is split by month so that a fix, or a client that
changed what it sends, shows up as a change from one month to the
next. One average over every row would blur it. To split at a release
instead, use `saxby_version`, below.

### Which release wrote a row

A row holds the version of the Saxby that wrote it, in
`saxby_version`: the number `saxbyd --version` prints, such as
`0.9.10`. A fix changes what the rows after it mean, and this column
is where its first row can be read:

```bash
sqlite3 -header -column ~/.config/saxby/decision-log.db \
    "SELECT saxby_version, COUNT(*) AS requests,
            MIN(received_at) AS first_row, MAX(received_at) AS last_row
     FROM decision_log GROUP BY saxby_version ORDER BY first_row;"
```

Two limits. A row written by a build older than the column has NULL,
and nothing can say now which build that was. v0.9.10 as released is
one of those builds, and so is any older build that is run again on
the same file later. And the column tells releases apart, not builds:
a build made from a checkout between two releases, as
`deno task deploy` makes, carries the number of the earlier one. So
`0.9.10` in the column is a build from a checkout after that release,
never the release itself. The rows of `memory_events` hold the same
column.

## Examples

Real decisions from a five-model catalog, as `explain` reports them:

| Prompt                              | Tier     | Why                      | Model            |
| ----------------------------------- | -------- | ------------------------ | ---------------- |
| move app/a.js into app/b.js         | 2        | `CODER`, `MULTI_FILE`    | devstral-small-2 |
| what does src/main.js do            | 2        | `CODER`                  | qwen3-coder-next |
| a Python traceback                  | 2        | `CODER`, `DEBUG`         | qwen3-coder-next |
| a Markdown table                    | 2        | `DATA`                   | mistral-small3.2 |
| a block of LaTeX                    | 2        | `MATH`, `REASONING`      | gemma4:31b       |
| can you make this email friendlier  | 3        | writer                   | gemma4:31b       |
| how long do I boil an egg           | fallback | general 0.545, under 0.6 | gemma4:31b       |
| /writer move app/a.js into app/b.js | 1        | override                 | gemma4:31b       |
| a title request, `stream: false`    | 2        | `BACKGROUND`             | phi4-mini        |
| an image                            | 2        | `VISION`                 | gemma4:31b       |

Tags are shown without their `TAG_` prefix. The egg question is a
near miss: Tier 3's best match scored under the threshold, so it was
recorded and the global default took the request. Adding an exemplar
like it to `general` would make it a Tier 3 match.

The same prompts route differently against a different catalog. That
is the point: the routes come from your config, not from Saxby.
