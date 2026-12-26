# Architecture

How Saxby is put together, for anyone changing it. The reasoning
behind each decision lives in [`AGENTS.md`](../AGENTS.md); this page is the map.

## Packages

```
packages/core            shared contracts: tags, config, instances,
                         service naming, the status probe, backend
                         adapters, memory probes
packages/llm-router      saxbyd — the daemon
packages/cli             saxby — config, instances, services, probe,
                         reserve
packages/vram-guard-mac  Apple Silicon VRAM ceiling LaunchDaemon
```

Everything depends on `core`; nothing depends on `llm-router`. The
config file is a contract between the CLI that writes it and the
daemon that reads it, so its schema and loader live in `core` rather
than in either side. The same goes for the tag vocabulary, which the
extractor emits and the catalog claims.

`vram-guard-mac` is macOS-only on purpose and says so in its name.
Everything else is platform-agnostic.

The build makes two binaries: `saxbyd` from `llm-router`, and `saxby`
from `cli`, which includes the guard's shell script.

## Boot

[`packages/llm-router/src/main.js`](../packages/llm-router/src/main.js),
in order:

1. **Instance.** `--instance`, then `SAXBY_INSTANCE`, then the
   default. This fixes which folder everything else comes from.
2. **Config.** Load and validate. Any problem stops the boot here,
   naming the file.
3. **Tag contract.** Warn about claimed tags that can never match.
4. **Decision log.** Open the SQLite file and apply migrations. A
   failure here costs logging, not routing.
5. **Tier 3.** Check the embedder answers, then embed any exemplars
   not already cached and prune stale ones. A failure here costs
   Tier 3, not routing.
6. **Memory broker.** Read the budget once and print it, with every
   unknown that will refuse jobs, then start the sweep that drops
   reservations whose processes have exited.
7. **Serve.** Listen on `listen_host`, which is `127.0.0.1` unless
   the config says otherwise. A wider bind is named at boot; a
   loopback bind inside a container gets a hint that the published
   port will not answer. A request that does not come straight from
   this machine, through a proxy named in `trusted_proxies` or over
   a wider bind, must carry the API token. A port clash is explained
   by asking the holder who it is.

Steps 4 and 5 can fail without stopping Saxby. Observability and
cleverness are optional; routing is not.

## Reload

After boot, saxbyd watches the instance folder and repeats steps 2,
3 and 5 when the config file is saved
([`config/watch.js`](../packages/llm-router/src/config/watch.js),
[`config/reload.js`](../packages/llm-router/src/config/reload.js)).
The new config is built off to the side and swapped in with one
assignment, so a request sees the old config or the new one, never
part of each. The guard and the memory broker take their share of it
in the same tick; the broker's ledger is not touched.

Where a boot would stop, a reload declines: the old config keeps
serving, and the reason goes to the log and to
`GET /saxby/v1/status`. `listen_host`, `listen_port`, `log_path` and
`memory` are fixed for the life of the process, and an edit to one
declines the whole save.

## The guard

Before any route — chat, `explain`, `status`, the catch-all — every
request passes
[`security/guard.js`](../packages/llm-router/src/security/guard.js). It
refuses, with a 403 and a log line, anything that is not a local,
non-browser client:

- **forwarding headers** (`X-Forwarded-*`, `Forwarded`, `Via` and
  similar): a proxy on this machine makes strangers look local;
- **any `Origin` header**: a web page in a browser;
- **a `Host` that is not a local name**, or one the config's
  `allowed_hosts` adds: DNS rebinding;
- **Ollama's management paths** (`/api/pull`, `push`, `create`,
  `copy`, `delete`, `blobs`): nothing needs them through a router.

It decides "browser" by `Origin` and `Host` only, never `Sec-Fetch-*`,
which Node's own `fetch` sends from server code.

## A routed request

`POST /v1/chat/completions` with `model: "saxby"`, in
[`routes/v1/chat.js`](../packages/llm-router/src/routes/v1/chat.js),
once the guard has let it through:

1. **Check the body**
   ([`pipeline/body-check.js`](../packages/llm-router/src/pipeline/body-check.js)).
   A body Saxby cannot read is refused with a 400 before anything
   reads it, and the refusal is recorded.
2. **Identify the client** from app headers or the `User-Agent`
   ([`log/client.js`](../packages/llm-router/src/log/client.js)).
3. **Extract intent**
   ([`pipeline/extract.js`](../packages/llm-router/src/pipeline/extract.js)).
   Intent comes from the last user message; weight comes from the whole
   payload. Image and audio parts are counted, never stringified. The
   time note, when it is on, is sized and added to the weight here
   ([`pipeline/added-weight.js`](../packages/llm-router/src/pipeline/added-weight.js)),
   so step 5 weighs the request as it will be sent.
4. **Resolve**
   ([`pipeline/resolve.js`](../packages/llm-router/src/pipeline/resolve.js)).
   Tiers 1 and 2 are synchronous and cost microseconds. Tier 3 makes one
   embedding call, so it runs only when both abstain. Every tier that
   declines records why. A `client_routes` entry for the client from
   step 2 answers between tiers 1 and 2 and ends routing there, with
   one model and no fallback.
5. **Select.** The first candidate whose context window fits wins.
   A request that no model routing may pick can serve is refused with
   a 400 here, without touching the backend.
6. **Record.** The decision is queued for the log, before any wait
   at the gate. The row says nothing yet about what Saxby adds to the
   body. A request refused at step 1 or 5 is recorded and closed
   there.
7. **Gate** ([`memory/broker.js`](../packages/llm-router/src/memory/broker.js)).
   Only while a `saxby reserve` job holds memory, and only for a model
   that is not loaded: wait until it fits, or answer 503. With no job
   held this is one synchronous check, and the load is noted in the
   broker's ledger in the same turn, with nothing awaited between the
   two. See [Memory broker](memory-broker.md).
8. **Rewrite.** Only now is the body made what goes upstream: the
   client's defaults, the `/command` strip, the model's
   `system_prefix`, the time note and the audio move. Then the row is
   told what was added. A request stopped at step 5 or 7 is never
   rewritten, so its row never says anything was. If the rewrite
   itself fails, the client gets a 500 and the row is closed with the
   outcome `router_error`.
9. **Proxy.** The request goes upstream with only `Content-Type` and
   `Authorization`, asking the backend to report token usage.
10. **Observe**
    ([`observability/stream.js`](../packages/llm-router/src/observability/stream.js)).
    Each chunk is passed to the client first and inspected second, so
    watching the stream never delays it. Time to first byte and token
    counts are read on the way past.
11. **Complete.** When the stream ends, the log row is updated with
    the outcome and timings.

`saxby/<model>` and other model names skip steps 3 to 5 but are still
recorded, as `bypass` and `raw`.

In all three modes, the last change step 8 makes to the body is to
move each message's audio parts ahead of its other parts
([`pipeline/audio-first.js`](../packages/llm-router/src/pipeline/audio-first.js)).
It runs after the `/command` strip, the catalog's `system_prefix` and
the time note, so nothing can put text back in front of a clip.
[Routing](routing.md#audio-goes-first) has the reason. No other route
rewrites a body.

## The other routes

| Route                    | What it does                                       |
| ------------------------ | -------------------------------------------------- |
| `GET /v1/models`         | Lists `saxby` and `saxby/<model>`                  |
| `POST /saxby/v1/explain` | Runs steps 1 to 5 only; returns the decision       |
| `GET /saxby/v1/status`   | Instance, port, pid and version                    |
| `/saxby/v1/reservations` | The memory broker's API, for `saxby reserve`       |
| anything else            | Proxied to the backend unchanged, minus management |

Each route has its own file under `routes/`, named after it. The
catch-all,
[`routes/catch-all.js`](../packages/llm-router/src/routes/catch-all.js),
is registered last and forwards headers as they arrive, minus
`accept-encoding`, `content-length`, `host` and, unless
`forward_user_headers` is on, Open WebUI's user headers; the chat
route reads the same switch
([Configuration](configuration.md#user-headers)). While a `saxby
reserve` job holds memory, a JSON POST to one of Ollama's inference
paths goes through the same memory gate as chat, on the model its
body names ([Memory broker](memory-broker.md#which-paths-are-gated)).

## The decision log

[`log/db.js`](../packages/llm-router/src/log/db.js) and
[`log/schema.js`](../packages/llm-router/src/log/schema.js). SQLite
through Deno's built-in `node:sqlite`, so there is no dependency and
nothing that complicates cross-compiling.

**Two-phase.** A row is inserted when the decision is made and
updated when the response finishes. A row that never got its update
is a request that never finished, which is worth counting: a request
still waiting at the memory gate when saxbyd stops leaves one. One
more update comes between the two, when the body goes upstream: what
Saxby added to it. Until then the row says nothing was added.

**Off the request path.** `DatabaseSync` is synchronous, so writes
are queued and flushed in batches — every 50 rows or 500 ms,
whichever comes first — in one transaction. The insert and both
updates share one queue, so an update can never land before its row
exists. On `SIGINT` or `SIGTERM` the queue is flushed before exit.

A hard kill flushes nothing, so whatever was queued in the last half
second is lost. For a request that had just gone upstream, that can
be the update that says what Saxby added, with the insert already on
disk from an earlier flush. Its row stays open and says nothing was
added, though the body was rewritten and sent. That is the cost of
writing the row before the body is rewritten.

The flush itself runs on the event loop, from a timer or from the
request that queued the 50th row. It is fast when the file can be
written. When another program holds the file, the flush waits for it
for about five seconds (`busy_timeout`), and nothing else is served
in that time. One flush against a locked file held the loop for
about 5.4 seconds when it was measured on Dec. 25, 2026. That wait
is a known gap.

**One bad row costs only itself.** A batch is one transaction, so a
write SQLite refuses undoes every row in it. When the refusal is the
row's own fault, such as a value of a type SQLite cannot store, the
batch is written again row by row and only that row is dropped.
saxbyd prints a line for it with the reason, and with the request id
when the write carries one. Nothing from the row is printed. When
the fault is the file's, such as a lock or a full disk, the writer
stops at once and drops every row it has not stored: the whole
batch, or what is left of it once the row-by-row pass has begun.
Every row would fail, and each try could wait on the lock. A flush
never throws, so a failed write cannot fail a request. The messages
are in [Troubleshooting](troubleshooting.md#the-decision-log).

**Strict and migrated.** Tables are `STRICT`, so a bad write fails
loudly instead of being coerced. Migrations are append-only and
numbered. The file runs in WAL mode so a reader can open it while
Saxby writes.

**Every row names its release.** The writer stamps `saxby_version`,
the number `saxbyd --version` prints, on each `decision_log` and
`memory_events` row, so the first row a fix wrote can be read from
the log. A row written by a build older than the column has NULL.
[Routing](routing.md#which-release-wrote-a-row) says how to use it,
and what it cannot tell apart.

**Request ids join the tables.** Each request gets an id, `req_` and
16 hex characters, that starts its lines in saxbyd's output and is
stored as `request_id` on its `decision_log` row and on any
`memory_events` row about it. Through v0.9.10 the id had 4
characters and repeated within a log; a row with no `saxby_version`
has one of those.

**Views** for the questions asked most: `v_routing_funnel`,
`v_client_mix`, `v_token_estimate`, `v_unclaimed_tags`,
`v_incomplete`, `v_exemplar_cache` and `v_memory_events`.
`v_token_estimate` sets Saxby's token estimate beside the backend's
own count; [Routing](routing.md#in-the-decision-log) says how to read
it, and which part of a request each `decision_log` column describes.

**Stores no user text by default.** Prompt text is opt-in
(`log_prompts`), and detector evidence is counts, booleans and names
from a fixed vocabulary, never what was matched. The prompt hash is
an HMAC with a per-instance key (`prompt-hash.key`), and every row
names its hash scheme. The file, its WAL files and the folder are
made owner-only on every open, and `secure_delete` is on so a blanked
prompt does not survive in free pages. The reasoning is in
[Configuration](configuration.md#logging).

The log also holds Tier 3's exemplar vectors, keyed by embedding
model, which is why switching embedders back and forth re-embeds
nothing. The memory broker writes its events to `memory_events` and
caches each model's largest measured size in `model_sizes`, through
the same queue. The time note
([`prefix/apply.js`](../packages/llm-router/src/prefix/apply.js))
keeps when each user message was first seen in `message_seen`, hashes
only, written through the queue and read in one indexed lookup when
the note is built.

## The memory broker

How heavy GPU jobs and model loads share memory; the guide is
[Memory broker](memory-broker.md).

```
core/src/memory/probes/       ceiling and usage: macOS, and on Linux
                              NVIDIA, AMD or neither
core/src/backends/ollama.js   fetchResidency: what is loaded, how big
llm-router/src/memory/
  budget.js                   the one formula, pure
  ceiling.js                  the ceiling: measured, configured or
                              the smaller of the two
  ledger.js                   jobs and load holds, synchronous
  broker.js                   waits, the load gate, reaping, logging
  liveness.js                 kill -0
  sizes.js                    each model's last measured size
llm-router/src/routes/saxby/v1/reservations.js
cli/src/reserve/              the wrapper: client and run
cli/src/limiters/             caps: the job's environment, or a
                              wrapper in front of its command, each
                              only where its number fits
```

The broker reads the machine, then decides and changes the ledger in
one synchronous step, so two requests can never be admitted against
the same free memory. Every outside effect is passed in, so its tests
need no backend, no processes and no real time.

`saxbyd` may start exactly the programs the broker needs, by absolute
path: `kill`, plus `sysctl` and `vm_stat` on macOS and `nvidia-smi`
on Linux. `scripts/build.js` holds the list.

## Instances and services

An instance is a folder holding one config, one log and its vectors
([`core/src/config/instance.js`](../packages/core/src/config/instance.js)).
Every command and the daemon resolve the instance the same way, and
`/saxby/v1/status` is how anything finds out which instance owns a
port. See [Instances](instances.md).

`saxby service` drives launchd or `systemd --user` through one
adapter per platform (`cli/src/services/`), each with the same
methods. See [Services](services.md).

## Tests

Colocated as `*.test.js`, run with `deno task test`. They use fixture
catalogs and an injected embedder, so they need no daemon, no
backend and no user config. Assertions about real model names belong
in a personal script against `/saxby/v1/explain`, not the suite: one
machine's catalog is not a project rule.

One test guards a contract that drifted before: the extractor must
emit exactly the tags `EMITTABLE_TAGS` lists. The routing, logging
and config fixes made while writing the M6 docs each came with a test
that fails against the code before the fix.
