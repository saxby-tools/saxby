# Configuration

Saxby reads one config file per instance: at boot, and again each
time the file is saved. The quickest way to get one is to let `saxby`
write it from what your backend has installed:

```bash
saxby config generate
```

It finds the backend, asks which model plays which role, suggests
capability tags, and writes the file. Everything below is for reading
and editing that file afterward.

## Where it lives

The default instance reads `~/.config/saxby/config.jsonc`. A named
instance reads `~/.config/saxby/instances/<name>/config.jsonc`. If
`XDG_CONFIG_HOME` is set, it replaces `~/.config`. See
[Instances](instances.md).

The file is JSONC, so comments are allowed. A plain `config.json`
works too. If both exist, Saxby loads `config.jsonc` and warns that
it is ignoring the other one, so an edit to the wrong file does not
silently do nothing.

## Edits apply on save

saxbyd watches the file and applies an edit when you save it. There
is nothing to restart. A request already in flight finishes on the
config it started with. The log says what changed:

```
🔄 Config reloaded: catalog, personas changed.
```

An edit is applied whole or not at all. If saxbyd cannot apply the
file, it keeps the config it had and says why. You are looking at an
editor, not at its log, so ask:

```bash
saxby status
```

```
✅ saxbyd 0.9.8 is serving the default instance on 127.0.0.1:11435 (pid 4598)
⚠️  The config on disk is NOT applied; saxbyd still runs the one loaded 2026-11-09T17:12:50.429Z.
memory changed, and that needs a restart. Restart to apply it: 'saxby service restart'.
```

`saxby service status` shows the same warning. If the file itself is
broken, `saxby status` reads it too, so it prints the file's error
and exits 1:

```
❌ Invalid config in ~/.config/saxby/config.jsonc:
- unknown field 'listen_prot' — check the spelling
   A saxbyd that was already running keeps serving the config it had.
```

Either way, fix the file and save again.

Four settings cannot change while saxbyd runs: `listen_host`,
`listen_port`, `log_path` and everything under `memory`. An edit that
touches one is declined, along with anything else saved with it,
until you restart:

```bash
saxby service restart
```

Everything else applies on save, including `allowed_hosts`,
`allowed_origins` and `trusted_proxies`. saxbyd prints the same lines
for those as it does at boot, so a way in never opens silently.

Tier 3 is rebuilt only when an exemplar, the `semantic` block or
`upstream_url` changed. If the embedder cannot embed a new exemplar,
the edit is declined: a save never turns off a Tier 3 that is
working.

Three things a save does not reach:

- **The API token.** saxbyd reads it at boot only; see
  [The API token](#the-api-token).
- **A file system that sends no change events.** Some network
  shares send none, and saxbyd then never hears of the save. Restart
  after an edit there.
- **A changed model on the backend.** Pulling or removing a model
  changes no config file. Restart if Tier 3 was off for want of its
  embedder.

A `config.jsonc` that is a symlink into another folder, as GNU Stow
and dotfile repos make it, is watched where the real file lives. If
you later point the link into a different folder, saxbyd says edits
are no longer watched; restart once.

`deno task dev` restarts on code changes and applies config changes
live, like any other saxbyd.

## A complete example

```jsonc
{
    "listen_port": 11435,
    "upstream_url": "http://127.0.0.1:11434",
    "global_default_model": "gemma4:31b",

    "catalog": {
        "gemma4:31b": {
            "name": "gemma4:31b",
            "max_context": 131072,
            "capabilities": ["TAG_REASONING", "TAG_VISION"]
        },
        "qwen3-coder-next:latest": {
            "name": "qwen3-coder-next:latest",
            "max_context": 262144,
            "capabilities": ["TAG_CODER", "TAG_MULTI_FILE"]
        },
        "phi4-mini:latest": {
            "name": "phi4-mini:latest",
            "max_context": 131072,
            "capabilities": ["TAG_BACKGROUND"]
        }
    },

    "personas": {
        "coder": {
            "tags": ["TAG_CODER", "TAG_MULTI_FILE", "TAG_DEBUG"],
            "exemplars": [
                "refactor this",
                "the loop runs one too many times"
            ],
            "default_model": "qwen3-coder-next:latest"
        },
        "general": {
            "exemplars": ["what's the weather like", "tell me a joke"],
            "default_model": "gemma4:31b"
        }
    },

    "semantic": {
        "active": "bge-m3:latest",
        "profiles": {
            "bge-m3:latest": {
                "model": "bge-m3:latest",
                "dim": 1024,
                "threshold": 0.6
            }
        }
    }
}
```

## Top-level fields

| Field                    | Default                  | Meaning                                                                                 |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------------------- |
| `listen_port`            | `11435`                  | Port Saxby listens on, 1024 to 65535                                                    |
| `listen_host`            | `127.0.0.1`              | Address Saxby binds; see [Listening](#listening)                                        |
| `allowed_hosts`          | `[]`                     | Extra `Host` names the guard accepts; see [Listening](#listening)                       |
| `upstream_url`           | `http://127.0.0.1:11434` | The OpenAI-compatible backend                                                           |
| `global_default_model`   | required                 | Catalog key used when nothing matches                                                   |
| `catalog`                | required                 | The models Saxby may route to                                                           |
| `personas`               | required                 | Named routing roles; may be empty                                                       |
| `semantic`               | off                      | Tier 3 settings; leave out to disable                                                   |
| `route_background_tasks` | `true`                   | Treat `stream: false` as background                                                     |
| `log_prompts`            | `false`                  | Store prompt text in the decision log                                                   |
| `log_proxy_users`        | `false`                  | Store who called through a trusted proxy; see [Logging](#logging)                       |
| `forward_user_headers`   | `false`                  | Pass Open WebUI's user headers to the backend; see [User headers](#user-headers)        |
| `client_names`           | `{}`                     | Friendly names for client signatures                                                    |
| `client_defaults`        | `{}`                     | Request fields filled in for a client; see [Client defaults](#client-defaults)          |
| `client_routes`          | `{}`                     | One model for one client; see [Client routes](#client-routes)                           |
| `message_prefix`         | off                      | A time note on every user message; see [Message prefix](#message-prefix)                |
| `log_path`               | instance folder          | Where the decision log lives                                                            |
| `memory`                 | all defaults             | Memory broker settings; see [Memory](#memory)                                           |
| `trusted_proxies`        | `[]`                     | Proxies allowed to pass requests in; see [Trusted proxies](#trusted-proxies)            |
| `allowed_origins`        | `[]`                     | Browser extensions allowed to call Saxby; see [Browser extensions](#browser-extensions) |

The API token is not in this file; see [The API token](#the-api-token).

Unknown fields are an error, not a warning. A misspelled key such as
`listen_prot` stops the boot instead of being ignored. That holds at
the top of the file and inside every entry, and for a field with a
name JavaScript's own objects answer to, such as `constructor` or
`toString`.

Three names cannot name an entry either: `constructor`, `prototype`
and `__proto__`. The validator leaves them out of every map keyed by
a name you choose, which is `personas`, `catalog`, `client_names`,
`client_defaults`, `client_routes` and `semantic.profiles`. A
persona, a model or a client entry under one of them would be dropped
with nothing said. Saxby stops the boot and names the line instead:

```
❌ Invalid config in ~/.config/saxby/config.jsonc:
- personas.prototype: 'prototype' cannot be a name here. The config validator leaves that name out, so the entry would be dropped with nothing said. Use another name.
```

## The catalog

Each key is a model id exactly as the backend knows it. The key is
what Saxby sends upstream, and what `global_default_model`,
`default_model` and the `saxby/<model>` bypass refer to.

| Field           | Meaning                                                               |
| --------------- | --------------------------------------------------------------------- |
| `name`          | Required. Set it to the key; routing uses the key                     |
| `max_context`   | The model's context window in tokens                                  |
| `capabilities`  | Tags this model should win, default none                              |
| `system_prefix` | Optional text sent as a system message to this model only             |
| `description`   | Optional note for humans                                              |
| `pinned`        | `true` keeps this model's space safe from heavy jobs, default `false` |
| `size_gib`      | Optional size in GiB; the least the memory broker counts the model at |

`max_context` matters. Saxby estimates the size of the whole
request, every message and not just the last one, and skips any model
the request would not fit. `config generate` reads it from the
backend.

`system_prefix` is merged into the first system message if there is
one, or added as a new first message. Several local models honor
only the first system message. Whatever was applied is recorded in
the decision log, so a response shaped by an injected prompt is never
invisible. Its size counts against this model's `max_context`: a
request is checked against each model with that model's own prefix
added, and a long prefix leaves that much less room on every request.
The logged estimate holds the prefix of the model that was picked;
see
[Fitting the context window](routing.md#fitting-the-context-window).

**An embedding model must never be in the catalog.** Anything in the
catalog can be picked as a chat target, and an embedder cannot answer
a chat request. Embedders belong only in `semantic.profiles`.
`config generate` keeps them out of the chat pickers.

saxbyd warns when a catalog model is also the `model` of a semantic
profile, active or not. It says so at every boot and each time a
saved config is applied:

```
⚠️  Catalog model 'bge-m3' is also the embedding model of semantic.profiles.bge-m3. An embedding model cannot answer a chat request, and any catalog model can be sent one, by name or by routing. If 'bge-m3' is an embedding model, take it out of the catalog. If it is a chat model, point the profile at an embedding model.
```

It is a warning, not an error. The config still loads, so this check
never stops a config that ran before it existed. A profile is the
only place this file says a model is an embedder, so an embedder that
no profile names is not caught, and the two names are compared as
written.

**To keep a model out of routing, leave it unclaimed.** Give it no
`capabilities`, and do not name it as `global_default_model` or as a
persona's `default_model`. It stays in the catalog and takes a
request that asks for it by name, as `saxby/<model>` or through a
[client route](#client-routes). Routing never picks it. That holds
even when every model routing can reach is too small for a request:
the request is refused, and the 400 names the model that had room.

`pinned` and `size_gib` belong to the memory broker. A pinned model's
space counts as taken whether it is loaded or not, so a job started
with `saxby reserve` can never displace it. Pin the models you keep
loaded. `size_gib` is a floor: a loaded model is counted at the
larger of what the backend reports and this number.

**A model on Ollama's MLX runner needs `size_gib` if you use
`saxby reserve`.** For such a model stock Ollama reports the runner's
last reading of what it holds, which is the weights after a load and
grows with every conversation. Some builds report the larger of that
and a prediction instead, and `/api/ps` does not say which. Saxby
takes neither for a size, so with no `size_gib` the model's size is
unknown, and jobs are refused while it is pinned or loaded. Set it to
the most the model holds at the context length it is loaded with.
`config generate` cannot work that number out and writes none; it
names the models that need one in the comment above the catalog, and
saxbyd names them at boot. See
[Memory broker](memory-broker.md#the-budget).

## Capability tags

Tags are how Tier 2 routes. Each request is scanned for structure —
code fences, file paths, stack traces, tables, math — and gets tags.
A model that claims a tag in `capabilities` is a candidate for it.

| Tag              | Emitted for                                               |
| ---------------- | --------------------------------------------------------- |
| `TAG_CODER`      | Code fences, inline code, diffs, stack traces, file paths |
| `TAG_MULTI_FILE` | Two or more distinct file paths                           |
| `TAG_DEBUG`      | Stack traces                                              |
| `TAG_DATA`       | JSON payloads, CSV-style rows, Markdown tables            |
| `TAG_MATH`       | Block math, LaTeX environments, TeX macros                |
| `TAG_REASONING`  | Math, alongside `TAG_MATH`                                |
| `TAG_BACKGROUND` | Requests that set `stream: false`                         |
| `TAG_VISION`     | Image parts — a requirement                               |
| `TAG_AUDIO`      | Audio parts — a requirement                               |

That is the whole vocabulary: every tag in it is emitted. Writing
prompts have no structure to detect, so they reach a writer persona
through its Tier 3 exemplars, and a request too long for a model is
already caught by the context-fit check. `TAG_WRITER` and
`TAG_LONG_CONTEXT` once held places for those two and were removed;
a config that still claims one gets the typo warning below. Delete
the claim.

[Routing](routing.md) covers exactly how each one is detected.

**A tag is a routing preference, not a capability claim.** A model
that _can_ write code should not claim `TAG_CODER` unless it is the
model code should go to. If two models claim the same tag, the tag
stops telling them apart. For that reason `config generate` suggests
`TAG_REASONING` for reasoning specialists only; a generalist that
should take reasoning work gets the tag by hand.

**`TAG_VISION` and `TAG_AUDIO` are the exception.** They are
requirements. A request with an image only considers models that
claim `TAG_VISION`, because a model that cannot see is not a worse
choice for an image, it is a broken one. Claim them on every model
that genuinely can, and on none that cannot. They are separate
because a model may see without hearing.

`config generate` sets these two from what the backend reports for
each model, never from its name. One family can ship sizes with and
without them: gemma4's small E2B and E4B take audio, and its 31B does
not. If you add a model by hand, check what it accepts first. With
Ollama, `ollama show <model>` lists `vision` or `audio` under
Capabilities.

If no model in the catalog claims a requirement, nothing can serve
the request, and Saxby refuses it rather than guess. The client gets
a 400 with code `unmet_requirement` and a message naming the missing
tag. The refusal is logged with tier and outcome `refused`, and
`/saxby/v1/explain` shows it. An explicit `/command` still routes
where it was told to.

At boot, Saxby checks the tags in both directions and warns when:

- a claimed tag is not in the vocabulary, which is a typo or a tag
  that has since been removed, and can never match;
- nothing claims a tag that can match, which leaves Tier 2 doing
  nothing;
- nothing claims `TAG_CODER` or `TAG_BACKGROUND`.

These are warnings, not errors. The router still runs, but the
symptom — everything falls back to the global default — looks like
working software, so read them.

## Background tasks

With `route_background_tasks` on, which is the default, any request
that sets `stream: false` is tagged `TAG_BACKGROUND` and skips the
structural scan. Image and audio requirements are kept: a
non-streaming request with an image still only goes to a model that
claims `TAG_VISION`. Chat UIs generate titles, tags and follow-up
questions this way, and those prompts are full of headings, lists and
example file paths that belong to the template, not the user. Reading
intent from them once sent a title generator to a 51 GB coding model.

Claim `TAG_BACKGROUND` on a small, fast model so this work never
evicts a large one.

Most API clients and SDKs can also send non-streaming requests. If
yours does, those requests take the background route too. Set
`route_background_tasks` to `false` to turn the shortcut off;
non-streaming requests are then routed like any other.

## Personas

A persona is a named role with a `default_model`.

| Field           | Meaning                                                   |
| --------------- | --------------------------------------------------------- |
| `default_model` | Required. The catalog key this persona routes to          |
| `tags`          | Tags that route to this persona when no model claims them |
| `exemplars`     | Example prompts for Tier 3                                |
| `description`   | Optional note for humans                                  |

Persona tags are Tier 2's second chance. If a request's tags match no
model's `capabilities` but do match a persona's `tags`, it goes to
that persona's `default_model`. Model capabilities win when both
match.

Exemplars are Tier 3's raw material. Each one is embedded once and
cached in the decision log. A prompt that no earlier tier claimed is
compared against all of them, and the closest persona wins if the
score clears the threshold. Two habits make them work:

- **Give each persona its own vocabulary.** For short prompts,
  sentence shape outweighs subject, so personas need nouns the others
  never use.
- **Cover requests and symptoms.** "Refactor this" and "the loop runs
  one too many times" sit in different parts of the vector space.

Keep a `general` persona with no tags and everyday exemplars. Tier 2
can never reach it, so off-topic prompts land there instead of on
whichever specialist happens to be nearest.

When a prompt lands on the wrong persona, **add an exemplar shaped
like it. Do not lower the threshold.** A missing exemplar looks
exactly like a threshold that is too high, and lowering the threshold
widens every persona at once. `saxby probe` shows scores and margins
without generating a token.

## Semantic (Tier 3)

```jsonc
"semantic": {
    "active": "bge-m3:latest",
    "profiles": {
        "bge-m3:latest": {
            "model": "bge-m3:latest",
            "dim": 1024,
            "threshold": 0.6
        }
    }
}
```

`active` names the profile in use. Each profile gives the embedding
model, its vector size `dim`, and a `threshold` from 0 to 1. The
threshold lives inside the profile because a score from one embedder
means nothing for another.

Vectors are cached per embedding model, so switching `active` to
another profile and back does not re-embed anything. That makes
comparing two embedders a one-line change.

Tier 3 is optional. If the embedder cannot be reached at boot, Saxby
warns and keeps routing with Tiers 1 and 2. It tries again at the
next restart, or the next time a config edit is applied.

The active profile's model is pinned for the memory broker without
being asked, since Tier 3 loads it. A profile may carry `size_gib`
like a catalog entry, and an embedder on Ollama's MLX runner needs
it for the same reason a catalog model does
([The catalog](#the-catalog)). A profile that is not the active one
is not pinned, but its `size_gib` still counts while its model is
loaded.

## Message prefix

Off by default. When on, every user message reaches the model with a
note in front saying when Saxby first saw it, in your zone:

```
[It is 1:30 a.m. on Monday, October 26, 2026 (America/Chicago).] any news on the dry run?
```

The latest message's note also says how long the conversation was
idle, when it was: "This conversation resumed after 12 days away."
One line goes into the system prompt telling the model what the notes
are, never to write one itself, and to speak of time the way a person
would.

```jsonc
"message_prefix": {
    "enabled": true,
    "timezone": "America/Chicago",
    "gap_sentence": true
}
```

| Field          | Default            | Meaning                                                         |
| -------------- | ------------------ | --------------------------------------------------------------- |
| `enabled`      | `false`            | Put the note on every user message                              |
| `timezone`     | the machine's zone | An IANA name such as `Europe/Berlin`; the note is written in it |
| `gap_sentence` | `true`             | Say how long the conversation was idle on the latest note       |

Why every message, and why this shape, is in the lab's report
[A sense of time](https://saxby-tools.github.io/lab/reports/003-time-notes/).
In short: a model resuming a conversation needs to know when the
earlier words were said, not only what time it is now, and a date
line in the system prompt does not give it that. A note fixed on each
message when it is first seen does, and it leaves the runner's prompt
cache intact, since nothing already sent is edited. A clock with the
weekday is read as a fact; a word such as "evening" was read as a
span and lost after midnight. The gap sentence was the larger lever:
hours under two days, then days, weeks and months, rounded, and no
sentence under an hour or on a fresh conversation.

`timezone` must be an IANA name, and an unknown one is a config error.
The default is the machine's zone, which is right for a tool that
serves one person. Set it to where you are if the machine is
elsewhere. `CST` and `+05:30` are refused: an abbreviation is
ambiguous, and an offset was read worse than a name. Saxby never
guesses a zone from anything else. With the note in the wrong zone
the model answers from the wrong day and does not ask, however the
system prompt tells it to; that is the report's round 3.

How the earlier times are known: Saxby keeps nothing between requests
and sees the whole conversation each time, so an earlier message gets
the time of the first request that carried it. That is kept in the
decision log's `message_seen` table as keyed hashes only, the same
scheme as the prompt hash: the conversation's first user message,
each message, and the time. Never text. A conversation idle for
ninety days is dropped from it. The table is observability's: with no
decision log, every message gets the arrival time, and `--verbose`
prints a `NOTE` line saying so. A request Saxby refuses is not
stamped, so it leaves no time behind: a message is first seen when a
request that carries it is sent.

A message's hash covers everything the message holds: its text, and
every image, sound clip or other part. Two voice messages are two
messages, and the same clip sent back on the next turn is the same
message it was. Nothing of an image or a clip is stored, and no hash
of one by itself: the table holds one hash for the whole message.
Through v0.9.10 the hash covered the text alone. Every message with
no text was then the same message, so a new conversation that opened
with a voice message was stamped with the time of the oldest one and
could be told it had resumed after weeks away. A message that is text
alone hashes as it always has. One that holds an image or a clip
hashes differently now. If an older build saw it first, it gets the
time of the next request that carries it, once, and keeps that time.
In a conversation that old it can then carry a later date than the
messages after it. If it is the conversation's first message, every
message gets the new time.

Covering them means reading them. A client sends every image and clip
in the conversation back on each turn, and with the note on Saxby
hashes them all each time, one after another. Measured on Dec. 25,
2026, on an M5 Max: 0.65 ms for a message with a 30-second WAV clip,
and 11.6 ms for a conversation of twenty such messages, a request of
24 MiB. That is about half a millisecond for each MiB of images and
clips. Each part also costs about 13 microseconds whatever its size,
which shows only when a message holds very many: one with 1,000 small
parts took 14 ms. With the note off, nothing is hashed.

A message with a sound clip keeps the clip first. The note goes in
front of the message's text, behind the audio; see
[Audio goes first](routing.md#audio-goes-first).

The decision log records that the note was on (`message_prefix`) and
the gap in hours the latest note named (`message_prefix_gap_hours`),
never the note's text: when you were at the keyboard is yours. The
row of a request that was never sent reads as off, since nothing was
stamped.

The notes make a request larger, and Saxby counts them when it checks
that a request fits a model; see
[Fitting the context window](routing.md#fitting-the-context-window).

Edits apply on save. `config generate` does not ask about it; add the
block by hand.

Known limits, all named in the report: a user who moves zones without
saying so; half-hour offsets; a daylight saving change inside one
conversation; any model but Gemma 4.

Four more are Saxby's own. A client that drops the oldest message
from the history is treated as a new conversation, so every message
gets that request's time. Two conversations that open with the same
first message are one conversation to Saxby, which knows a
conversation by that message and nothing else: a new chat that opens
with "hello", three weeks after another one did, has that message
stamped with the old date on its second turn, and can be told it
resumed after 3 weeks away. A message that holds an image or a clip
is the same message only while the client sends that part back
exactly as it did. If anything in the part changes between turns, the
message is new and gets that request's time: an image URL with a
signature that is reissued, the part's fields in another order, a
cache marker a client moves from one message to the next. When it is
the conversation's first message, every message is new, on every turn
it changes, and no time away is named. No real client was checked for
this. And a client that states the user's zone itself (Open WebUI
puts the browser's zone in its prompt variables) is not read yet.
That is a separate issue once a client sends it in a header.

"Any model but Gemma 4" has a number for one more model. On Dec. 25,
2026, an audio model, Voxtral Mini 3B, was sent 20 short spoken
sentences, each as one message holding the text "Transcribe this
audio." and the clip. The backend was a patched Ollama 0.40.26 build,
and requests were non-streaming at temperature 0. A reply passed when
it held at least 90% of the sentence's words.

| The message held | Time note | Passed                       |
| ---------------- | --------- | ---------------------------- |
| text and a clip  | off       | 18 of 20, and 17 on a repeat |
| text and a clip  | on        | 12 of 20                     |
| a clip alone     | off       | 19 of 20                     |
| a clip alone     | on        | 19 of 20                     |

The clip-alone rows are 20 spoken questions, passed when the reply
held the answer. In this run a spoken-only message was not hurt, and
a message that held text and a clip was. The note's two parts were
then sent apart, straight to the backend with the clip first. The
note in front of the text, with no line in the system prompt, passed
12 of 20. The line in the system prompt, with no note, passed 10 of
20. On that backend the line also takes the place of the model's own
default system prompt, which is added only to a request that has
none.

It was synthetic speech, one model and one run for each case, and the
one repeat moved a count by one. The note is one setting for every
model, the audio model included.
[Issue #101](https://github.com/saxby-tools/saxby/issues/101) holds
the numbers and the choices.

## Listening

Saxby listens on `127.0.0.1` by default, so only programs on this
machine can reach it. Two fields change that. Both are accepted as
written, because the machine is yours; Saxby's part is to say plainly
what each one means, and to ask every other machine for
[the API token](#the-api-token).

| Field           | Default     | Meaning                                      |
| --------------- | ----------- | -------------------------------------------- |
| `listen_host`   | `127.0.0.1` | The address saxbyd binds                     |
| `allowed_hosts` | `[]`        | `Host` names accepted besides the local ones |

`listen_host` takes any address the system accepts. `0.0.0.0` binds
every interface, and saxbyd says so at every boot. A request from
another machine must then carry the API token, and reaches
`/v1/chat/completions` and `/v1/models` only. The case that needs a
wider bind is a container; see [Docker](docker.md). A container's loopback is its
own, so a loopback bind never answers on a published port, and saxbyd
says so at boot when it finds itself in one. Publish the port to the
host's loopback, `127.0.0.1:11435:11435`, and the reach is the same
as a native install. Binding one interface, such as `10.0.0.5`, is
accepted and warned about the same way.

`allowed_hosts` adds names to the guard's `Host` check, which
otherwise accepts `localhost`, `127.0.0.1`, `[::1]` and
`host.docker.internal`. A client in the next container over reaches
Saxby by its Compose service name and sends that as `Host`, so list
it: `["saxby"]`. Podman's `host.containers.internal` goes here too.
The check exists against DNS rebinding, where a web page points its
own name at your machine. A browser cannot forge `Host`, so a name
you list loosens nothing. It also means a wide bind alone opens
little: a request to `http://192.168.1.20:11435` carries that address
as `Host` and is refused unless you list it.

Both can be written at generation time, without prompts:

```bash
saxby config generate --listen-host 0.0.0.0 --allowed-hosts saxby
```

## Logging

The decision log is a plain SQLite file in the instance's folder,
`decision-log.db`, with no password and no encryption. Anyone who can
read the file reads everything in it, and whoever runs Saxby always
can. So the log stores as little as it can.

**Prompt text is off unless you turn it on.** With `log_prompts`
unset or `false`, each prompt is stored as a keyed hash, which groups
repeats and regenerations without keeping the words. Routing
decisions, tags, timings and token counts are logged either way.
`saxby config generate` asks, and writes the answer to the file.
saxbyd says which way it is set at every boot.

```jsonc
"log_prompts": true
```

What the log keeps about a prompt with text off: its length in
characters and lines, an estimated token count, how much of it was
code, and counts of what the structural detectors saw, such as how
many file paths or code fences it held. Never the paths, never the
code, never a heading. A fence's language name is kept when it looks
like one (`js`, `c++`), and dropped when it does not. Some of those
numbers describe the last user message and some the whole request;
[Routing](routing.md#in-the-decision-log) says which.

**A reordered message is counted, not kept.** Saxby moves a
message's audio ahead of its other parts before a chat request goes
to the backend; [Audio goes first](routing.md#audio-goes-first) says
why. The row's `audio_moved` column holds how many messages that
changed: a number, and nothing from any message. 0 means nothing was
moved. A row written before Saxby did this has NULL there. No setting
turns the move off. The count describes a body that was sent: a
request refused by routing or by the memory gate was never rewritten,
and its row holds 0.

**Who called through a proxy is off unless you turn it on.** A
request that came in through a [trusted proxy](#trusted-proxies)
always records which kind of proxy it took, in `proxy_kind`; every
other row has NULL there. The caller's login, from
`Tailscale-User-Login`, and the device's tailnet address, from
`X-Forwarded-For`, name a person or a device, so they are stored, in
`proxy_user` and `proxy_addr`, only with `log_proxy_users` set to
`true`. A tagged device sends no login, so its row keeps the address
alone. The display name is never stored. `client_id` stays the app,
from its `User-Agent`, so client counts are unchanged. All three
columns come from the guard's own judgement that the request came
through the proxy: a program on this machine that sends the same
headers directly is logged as a local client, with nothing in them.
Edits apply on save. `saxby config generate` writes the key off, with
a comment saying what it stores.

```jsonc
"log_proxy_users": true
```

**The hash is keyed per instance.** The key is 32 random bytes in
`prompt-hash.key`, beside the config, made on first boot and never
rotated by Saxby. A plain hash would let anyone with the file hash a
guess and confirm a short prompt. The key sits next to the log, so it
protects a log you share on its own, not a stolen folder, which holds
both. Delete the file to start a new key; grouping starts over from
there. Rows written before v0.9.7 keep their plain hashes, and every
row says which it has in `prompt_hash_scheme`: `sha256` or
`hmac-sha256`. Rows from either side cannot be grouped together.

**Files are owner-only.** saxbyd makes the log, its `-wal` and `-shm`
files and the folder holding them readable by you alone on every
boot, and says so when it changed something. `config generate`
creates the folder that way from the start.

**Removing text already stored.** If an older install logged prompt
text you no longer want, stop the service, then:

```bash
sqlite3 ~/.config/saxby/decision-log.db \
    "UPDATE decision_log SET prompt = NULL; VACUUM;"
```

Then start it again. `VACUUM` rewrites the file, which is why the
service has to be stopped, and it is what removes the old text from
the file's free pages. Rows written by v0.9.7 or later are zeroed as
they go. Backups made before this keep the text regardless.

The log also holds a copy of each persona's exemplars, since Tier 3
caches their vectors there. That is your config, not anyone's chat,
but it is in the file.

`client_names` turns a client's signature into a friendly name in the
log. The signature is the first word of the `User-Agent` in
lowercase — `OpenClaw/2026.6.11` becomes `openclaw` — or `open-webui`
when Open WebUI's own headers are present, or the client's own name
when it sends an `X-Title` header; see
[Naming a client](clients.md#naming-a-client):

```jsonc
"client_names": { "python-httpx": "my-script" }
```

Write the key as the signature. A key such as `"OpenClaw"` matches no
client, since the signature is `openclaw`, so its name is never used.
Saxby still starts, and warns about the key at every boot and each
time a saved config is applied:

```
⚠️  client_names.OpenClaw: a client signature holds only lowercase letters, digits, '_', '.' and '-', such as 'leantype'. No client matches this key, so its name is never used and the log shows the client's own signature. Write the key as the signature, or take the entry out.
```

Through v0.9.10 such a key passed with nothing said. The name itself
can be any text.

The raw `User-Agent` is stored on every row too, so a name added
later still applies to old traffic.

### Client defaults

`client_defaults` fills in a request field for one client when the
request leaves it out. It is for a client you cannot configure, such
as a phone keyboard that sends a fixed request. The key is the same
signature `client_names` uses:

```jsonc
"client_defaults": {
    "leantype": { "reasoning_effort": "none" }
}
```

A key here, or in `client_routes`, must be a signature a client could
have. That is lowercase letters, digits, `_`, `.` and `-`. It never
starts with a hyphen, and it ends with one only if it starts with a
letter. A signature read from an `X-Title` header may start with a
digit, as `3d-studio` does. Any other key could never match a
client, so the config is refused, and the message says which rule
the key broke:

```
- client_defaults.LeanType: a client signature holds only lowercase letters, digits, '_', '.' and '-', such as 'leantype'
```

A `client_names` key that breaks the same rule is warned about, not
refused. A default or a route that never applies changes what a
request gets. A name that never applies changes nothing.

`reasoning_effort` is the only field, and `"none"` is its only value.
It turns off a model's reasoning for that client. `saxby config
generate` writes the key empty, with a comment, since it knows no
client to name; add the entry by hand. On the reference
setup, one grammar fix on a 31B model took 5.2 seconds with reasoning
and 0.6 without, with the same answer.

Three rules:

- A value the client sends always wins. Saxby only fills a gap.
- It applies however the request names a model: `saxby`,
  `saxby/<model>` or a raw name.
- What Saxby added is stored on the row, in the `client_defaults`
  column, and printed by `--verbose` as a `DEFAULT` line. A row with
  nothing there was sent as the client wrote it, or was refused and
  never sent.

Only `"none"` is accepted because it is the only value safe on every
model. Ollama answers 400 to any other value when the model has no
reasoning to turn down, and routing may pick such a model.

The signature comes from the `User-Agent`, which any client can set.
That is fine for a preference like this one. It is not a way to
restrict what a client may do.

### Client routes

`client_routes` sends one client to one model whenever it asks for
`saxby`. It is for a client whose text says nothing about the job. A
grammar checker is handed prose about code, routing by content reads
that as code, and the check lands on the coder. The key is the same
signature `client_names` uses, checked as a
[client default's](#client-defaults) key is, and the value is a
catalog key:

```jsonc
"client_routes": {
    "leantype": "gemma4:31b"
}
```

Four rules:

- What the request says still wins. A `saxby/<model>` name goes to
  that model, and a `/command` goes to its persona. A raw model name
  is passed through, as always.
- The text is not read for intent. Tiers 2 and 3 do not run and no
  embedding is made. A `stream: false` request from that client goes
  to the route's model too, not to the background model.
- The model must be able to take the request. The context-fit check
  and the image and audio requirements still apply, and a request the
  model cannot take is refused with a 400 that names the route. It is
  never moved to another model; see
  [Routing](routing.md#the-client-route).
- The row is logged with tier `client` and route
  `client:<signature>`, so a `GROUP BY tier` counts these rows apart
  from `bypass` rows and from tiers 1 to 3. A refused one has tier
  `refused` and the same route.

A route names a catalog model, never a backend or a URL. A model
that is not in the catalog is an error, at boot and on save, and the
message names the client and the model:

```
❌ Invalid config in ~/.config/saxby/config.jsonc:
- client_routes.leantype 'gemma4:13b' is not in the catalog
```

Edits apply on save. `saxby config generate` writes the key empty,
with a comment, since it knows no client to name; add the entry by
hand. To check a route, ask `explain` as that client; see
[Seeing why](routing.md#seeing-why).

The signature comes from the `User-Agent`, which any client can set.
So a client route is a preference, not a restriction, the same as a
[client default](#client-defaults). It does not stop a client from
reaching another model, and any client can send another's name.

`log_path` moves the decision log. Leave it unset in a named instance:
its log then stays in the instance's folder. See
[Instances](instances.md).

## User headers

Open WebUI can name the person at the keyboard on every request it
sends. With `ENABLE_FORWARD_USER_INFO_HEADERS` set, each one carries
`X-OpenWebUI-User-Name`, `-Id`, `-Email` and `-Role`, or one signed
`X-OpenWebUI-User-Jwt`. Saxby reads them only to tell Open WebUI
apart in the decision log, stores none of their values, and by
default strips them before anything reaches the backend. That holds
on every route: chat, which never passed them on, and everything
Saxby proxies through, such as embeddings, which passed them on
through v0.9.9. A local backend ignores them, so stripping costs
nothing there.

```jsonc
"forward_user_headers": true
```

A backend such as LiteLLM can use them for per-user budgets or
audit. With `forward_user_headers` set to `true`, both routes pass
them on exactly as Open WebUI sent them. Edits apply on save. `saxby
config generate` writes the key off, with a comment saying when to
flip it.

## The API token

A client on the same machine sends Saxby nothing to prove itself. A
request that does not come straight from this machine must carry the
API token, as `Authorization: Bearer <token>`. That means a request
through a [trusted proxy](#trusted-proxies), and every request over
a [bind wider than loopback](#listening), which includes every client
of a Saxby that itself runs in a container.

The token lets a client in. It does not make it a local program: a
client on another machine reaches `/v1/chat/completions` and
`/v1/models`, and not the memory broker or Ollama's own API.

```bash
saxby token
```

That prints the token and nothing else, so it can be piped:
`saxby token | pbcopy`. Paste it into the client's API key field.

The token is one shared secret per instance, in a file named
`api-token` beside `config.jsonc`, readable only by you. It is kept
out of the config on purpose: a config gets pasted into bug reports.
Saxby writes a random token the first time it starts.

To replace it:

```bash
saxby token rotate
```

Then restart Saxby, which reads the token at boot, and give every
client on another machine the new one. Restart before using the new
token anywhere: until then Saxby does not know it, and a local
client that sends it would have it passed on to the backend like any
other key.

You may put your own token in the file: one line, no spaces. Saxby
accepts a short one and warns about it at every boot, because a
short token can be guessed by anyone who can reach Saxby.

Three things it is not:

- **Not per client.** Every client holds the same token, so it says
  nothing about who is calling. The decision log still names clients
  by `User-Agent`. Per-client keys are planned after v1.
- **Not sent to the backend.** Saxby drops its own token before
  passing a request on. Any other `Authorization` value is passed on,
  as before.
- **Not needed locally.** A local client that sends the wrong key,
  or none, is served as always.

If Saxby cannot read the file, it says so at boot and serves only
this machine until that is fixed.

**Never forward Saxby's port at the TCP level.** `ssh -L`, `socat`
and `tailscale serve --tcp` pass bytes along and add no header, so
what they carry arrives looking like a local program and is asked
for nothing. Use `tailscale serve` in its default HTTPS mode, which
marks every request it forwards.

**A container on Docker Desktop counts as this machine.** Docker
Desktop hands a container's request for `host.docker.internal` to
your machine's loopback, so Saxby sees a local program. It asks for
no token, and the container reaches everything a local program does,
the memory broker included. Run only containers you would trust with
that. Checked on Docker Desktop for macOS, with Saxby installed on
the Mac and listening on `127.0.0.1`.

## Trusted proxies

Saxby listens on `127.0.0.1` and refuses every request that came
through a proxy. `trusted_proxies` names the one exception: Tailscale
Serve, so your own devices can reach Saxby over your tailnet.

```jsonc
"trusted_proxies": [
    { "kind": "tailscale-serve", "host": "my-mac.my-tailnet.ts.net" }
]
```

`kind` is always `tailscale-serve`; no other proxy can be named.
`host` is the machine's full tailnet name, with no `https://` and no
port. It is empty by default. `saxby config generate` asks whether to
name one and writes the tailnet name you type; it never runs
`tailscale` to find it.

Saxby does not set Tailscale up. On the machine running Saxby,
something like this publishes it to your tailnet over HTTPS:

```bash
tailscale serve --bg --https 11435 http://127.0.0.1:11435
```

Clients then use `https://my-mac.my-tailnet.ts.net:11435/v1`.

**Every proxied request needs the API token.** Set it as the
client's API key; see [The API token](#the-api-token). A request
without it gets a 401 that says nothing else about this Saxby. Every
boot prints the trusted proxy, so it is never on quietly.

Saxby also checks that a proxied request fits Serve and nothing
else. All of these must hold:

- The connection comes from this machine.
- `Host` is the configured `host`.
- The only forwarding headers are the three Serve sends:
  `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`.
- `X-Forwarded-For` is one tailnet address.
- It did not come through Tailscale Funnel, which is the public
  internet.
- It did not come from a web page.

A request that fails one gets a 403 that says which; see
[Troubleshooting](troubleshooting.md#proxy_not_trusted).

Proxied clients reach `/v1/chat/completions` and `/v1/models` only.
The memory broker, the status and explain routes and Ollama's own API
stay on this machine.

The decision log names the app, from its `User-Agent`, as it does
for local clients, and marks every row that came through the proxy
with its kind. Which person or device called is stored only with
`log_proxy_users` on; see [Logging](#logging).

One limit to know: a program on this machine can send the same
headers Serve does. It could already call Saxby directly, so this
gives it nothing new, and it would need the token to be treated as
proxied.

## Browser extensions

Saxby refuses every request from a browser, because any web page you
visit can send requests to your machine. `allowed_origins` lets in a
browser extension you chose, by its exact origin:

```jsonc
"allowed_origins": [
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
]
```

The easiest way to get the value is to try the extension once. The
403 it gets back names the origin to add:

```
Refused: the browser extension 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' is not in allowed_origins. Add that origin to the config to let it in.
```

Three rules:

- **One extension per entry, spelled out.** `chrome-extension://*`
  is refused: it would let in every extension installed in the
  browser. Firefox gives each install its own id, so the value from
  one browser will not work in another.
- **Extensions only, never web pages.** A browser sets the `Origin`
  header itself, so a web page cannot claim an extension's. A web
  page of your own would also need CORS answers, which Saxby does
  not give, so `https://` origins are refused in the config.
- **Chat and the model list only.** An extension reaches
  `/v1/chat/completions` and `/v1/models`, the same two routes a
  proxied client gets.

An extension on another machine also needs the way in from that
machine; see [Trusted proxies](#trusted-proxies).

In the decision log an extension is named by its id, as `ext-<id>`,
since every extension sends the browser's own `User-Agent`. Use that
signature in `client_names` and `client_defaults`:

```jsonc
"client_names": {
    "ext-abcdefghijklmnopabcdefghijklmnop": "grammar-check"
},
"client_defaults": {
    "ext-abcdefghijklmnopabcdefghijklmnop": { "reasoning_effort": "none" }
}
```

Every boot prints the allowed extensions.

## Memory

```jsonc
"memory": {
    "margin_gib": 8,
    "wait_timeout_s": 120,
    "heartbeat_interval_s": 10
}
```

Settings for the memory broker, which keeps heavy GPU jobs and model
loads from overfilling GPU memory. The section is optional and the
broker is always on.

| Field                  | Default | Meaning                                                  |
| ---------------------- | ------- | -------------------------------------------------------- |
| `margin_gib`           | `8`     | Kept free beyond every model and job                     |
| `wait_timeout_s`       | `120`   | How long a job or model load waits for room              |
| `heartbeat_interval_s` | `10`    | How often jobs check in and dead ones are dropped        |
| `ceiling_gib`          | none    | The GPU's maximum when unmeasured; on Linux, a lower one |

On Linux, the ceiling is measured only with one NVIDIA card, or one
AMD card or shared-memory chip. With anything else, set
`ceiling_gib`, or every job is refused.

When the ceiling is measured, `ceiling_gib` can still lower it on
Linux: the smaller of the two counts, and the config never raises a
measured ceiling. saxbyd names both numbers when it starts, if they
differ. On macOS a measured ceiling wins, and `ceiling_gib` only
fills a gap.

When a reading looks and gives no ceiling, `ceiling_gib` stands in
for it, on every platform. On Linux it is then held to the last total
saxbyd measured, if a reading has worked since it started. If none
has, it counts as set, so do not set it above what the GPU holds.

A reading that could not be made at all is never filled. On Linux
that is while an `nvidia-smi` is stuck: jobs are refused until it is
gone or saxbyd restarts, whatever `ceiling_gib` says. While a job
holds memory, a request that has to load a model that is not pinned
gets a 503 at once.

A `ceiling_gib` above 65,536 is not used: the broker takes no more
than that for one machine. Neither is a measured number that cannot
be a ceiling, such as one that is infinite, and `ceiling_gib` does
not take its place. While nothing else gives a ceiling, every job is
refused.

Lower `margin_gib` for a card: the default leaves a card of 8 GiB or
less no room at all. saxbyd warns about that when it starts, and
each refused job is told to set `memory.margin_gib`.

The Linux readings have not run on real hardware yet. See
[Memory broker](memory-broker.md#config).

## When the file is wrong

A config that fails validation stops the boot. Saxby prints
`❌ Invalid config in <path>:` and the problems it found, one to a
line. That is not always every problem in the file. Wrong values are
all listed, but one unknown field is named for each object that has
any, and two checks run only on a file whose shape is right: first
the names the validator would leave out, then the names that point at
something missing, one at a time. So fixing one message can bring up
the next; see
[Troubleshooting](troubleshooting.md#the-config-is-broken).

Besides the field rules above, it checks that every model named
anywhere exists in the catalog: `global_default_model`, each
persona's `default_model` and each client route. It also checks that
`semantic.active` names one of `semantic.profiles`.

A config that is not valid JSON or JSONC also stops the boot and
names the file.

Once saxbyd is running, the same file does not stop it. It keeps the
config it had and reports the same message; see
[Edits apply on save](#edits-apply-on-save).
