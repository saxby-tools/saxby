# Troubleshooting

Each entry starts with what you see, then what it means and what to
do. The messages are quoted as Saxby prints them.

Two tools answer most questions:

```bash
saxby instance list
```

```bash
saxby service status
```

The first shows every instance, its port, whether it is running, and
which build. The second shows what the service manager thinks next to
what the port says. When those two disagree, that disagreement is
usually the answer.

## Saxby will not start

### No config

```
❌ No config found in ~/.config/saxby
Please run 'saxby config generate' to launch the interactive setup guide.
```

The instance has no `config.jsonc` or `config.json`. Run the command
it names. For a named instance, the command includes `-i <name>`.

### The config is broken

```
❌ ~/.config/saxby/config.json is not valid JSON or JSONC:
Cannot parse JSONC: unexpected end of JSONC input
```

A syntax error, often a missing brace or a stray comma. JSONC allows
comments; it does not forgive broken structure.

```
❌ Invalid config in ~/.config/saxby/config.jsonc:
- unknown field 'listen_prot' — check the spelling
```

Wrong values are all listed at once, each with its path. Unknown
fields are listed one for each object that has any: two misspelled
fields in the same entry show one line, and fixing it shows the
next. They are errors on purpose, so a typo cannot be silently
ignored. A model named anywhere — `global_default_model`, a persona's
`default_model`, a client route — must exist in the catalog, and
`semantic.active` must name one of `semantic.profiles`. See
[Configuration](configuration.md).

Two checks run only on a file whose shape is right: first the keys
the validator would leave out with nothing said, all listed together,
then the names that point at something missing, one at a time. So
fixing one message can bring up the next.

```
- personas.prototype: 'prototype' cannot be a name here. The config validator leaves that name out, so the entry would be dropped with nothing said. Use another name.
```

`constructor`, `prototype` and `__proto__` cannot name an entry in
`personas`, `catalog`, `client_names`, `client_defaults`,
`client_routes` or `semantic.profiles`. Rename the entry. Written as
a field anywhere else, each is an unknown field like any other.

```
- client_routes.LeanType: a client signature holds only lowercase letters, digits, '_', '.' and '-', such as 'leantype'
- client_routes.-agent: no client has this signature: none starts with '-', and only one that starts with a letter ends with '-'
```

A key in `client_routes` or `client_defaults` must be a signature a
client could have. `/saxby/v1/explain` shows the signature Saxby
reads for a client; see
[Requests go to the wrong model](#requests-go-to-the-wrong-model). A
`client_names` key that breaks the same rule does not stop the boot;
see [A client name no client can have](#a-client-name-no-client-can-have).

### The port is taken

```
❌ Port 11435 is already in use.
   Another saxbyd is already serving the default instance (pid 13995).
   Usual cause: a second supervisor — brew services, saxby service, or a terminal run left open.
```

Two copies of the same instance. The usual culprit is a terminal run
left open while the service is installed, or both `brew services`
and `saxby service` running it. Stop one. The pid says which process
to stop.

If the message names a **different** instance, two instances share a
`listen_port`; change one. If it says the holder **is not saxbyd**,
something else owns the port; change `listen_port` in the folder the
message names.

Under the service, a refused start retries every few seconds, so the
message repeats in the log until the clash is fixed. That is
deliberate.

## Saxby starts, with warnings

### A tag nothing emits

```
⚠️  Tag 'TAG_WRITER' is claimed in config but the extractor never emits it. Check for a typo — it will never match.
```

A model or persona claims a tag that is not in the vocabulary, so
that claim does nothing. Delete it from the config. Usually it is a
typo. `TAG_WRITER` and `TAG_LONG_CONTEXT` are the other case: they
were removed from the vocabulary, and older generated configs often
claim them.

### An embedding model in the catalog

```
⚠️  Catalog model 'bge-m3' is also the embedding model of semantic.profiles.bge-m3. An embedding model cannot answer a chat request, and any catalog model can be sent one, by name or by routing. If 'bge-m3' is an embedding model, take it out of the catalog. If it is a chat model, point the profile at an embedding model.
```

A model is in the catalog and a semantic profile also embeds with it.
Anything in the catalog can be asked for as `saxby/<model>`, and an
embedding model cannot answer a chat request. Delete its catalog
entry. Tier 3 reads the profile, not the catalog, so it keeps
working; if the entry carried a `size_gib`, move that to the profile.
The warning is printed at every boot, and each time a saved config is
applied, until the entry is gone. Saxby still runs.

### A client name no client can have

```
⚠️  client_names.OpenClaw: a client signature holds only lowercase letters, digits, '_', '.' and '-', such as 'leantype'. No client matches this key, so its name is never used and the log shows the client's own signature. Write the key as the signature, or take the entry out.
```

A `client_names` key is matched against a client's signature, and a
signature is lowercase: `OpenClaw/2026.6.11` in a `User-Agent` is
`openclaw`. So the name under `"OpenClaw"` is never used. Write the
key as the signature. `/saxby/v1/explain` shows the signature Saxby
reads for a client, and the `client_signature` column of the decision
log holds it for every past request.

A key can break a second rule, about how it starts and ends, and the
warning then says so:

```
⚠️  client_names.-agent: no client has this signature: none starts with '-', and only one that starts with a letter ends with '-'. No client matches this key, so its name is never used and the log shows the client's own signature. Write the key as the signature, or take the entry out.
```

The warning is printed at every boot, and each time a saved config is
applied, until the key is fixed or gone. Saxby still runs. The same
key in `client_routes` or `client_defaults` is an error, since a
route or a default that never applies is not harmless.

### Tier 3 is off

```
⚠️  Tier 3 unavailable, continuing without it: Embedding request returned HTTP 404. Is 'bge-m3:latest' pulled? ...
```

The embedding model is missing from the backend. Pull it:

```bash
ollama pull bge-m3
```

```
⚠️  Tier 3 unavailable, continuing without it: Profile declares dim 768 but 'bge-m3:latest' returned 1024. ...
```

The profile's `dim` does not match the model. Set it to the number
the message reports.

```
⚠️  No persona exemplars configured; Tier 3 has nothing to match against.
```

No persona in the config has an `exemplars` entry. Add some; see
[Configuration](configuration.md).

```
⚠️  Tier 3 needs the decision log for its vector cache; semantic routing disabled.
```

The decision log could not be opened, and Tier 3 keeps its vectors in
it. When saxbyd started it printed `Decision log unavailable,
continuing without it`, with the cause.

Routing keeps working on Tiers 1 and 2 either way. A fix in the
config applies when you save it. After a fix outside the config, such
as pulling the model, restart.

A request that falls to the global default while Tier 3 is off says
so in `abstentions`, on `/saxby/v1/explain` and in the decision log.
It gives one of two reasons:

| Reason                                                                                  | Means                                          |
| --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `semantic not configured`                                                               | The config has no `semantic` block             |
| `semantic configured but not running; see saxbyd's output from boot or the last reload` | The config asks for Tier 3 and none is running |

The second reason does not say why. One of the warnings above was
printed when saxbyd started, or when it last reloaded the config, and
that output is the only place that says which. Under a service it is
in the log; see [Services](services.md).

`saxby probe` prints the same reason on each such row:

```
hello there                               tier fallback  (no score — Tier 3 is off: semantic not configured)
```

Through v0.9.10 both cases recorded `semantic not configured`, so an
older row with that reason may be either one.

### A warning about request.signal

```
Deno.serve: request.signal aborts on successful responses (legacy behavior). ...
```

Printed once at boot by compiled binaries. It is expected and
harmless; [Releasing](releasing.md) explains why.

## A config edit did nothing

saxbyd applies a saved config live, and keeps the old one when it
cannot. `saxby status` says which happened; so does the log.

### The file is broken

```
❌ ~/.config/saxby/config.jsonc is not valid JSON or JSONC:
Cannot parse JSONC: unexpected token "," in JSONC at position 79
   A saxbyd that was already running keeps serving the config it had.
```

The same messages as [The config is broken](#the-config-is-broken),
except that saxbyd keeps serving. Its log has the same error under
`⚠️  Config on disk NOT applied`. `saxby status` exits 1 while the
file is broken, because it reads the file to find the port. Fix the
file and save again.

### The edit needs a restart

```
listen_port changed, and that needs a restart. Restart to apply it: 'saxby service restart'.
```

`listen_host`, `listen_port`, `log_path` and `memory` are fixed while
saxbyd runs. Nothing else in that save was applied either. Restart,
or undo that one change and save again.

### Tier 3 could not be rebuilt

```
Tier 3 could not be rebuilt for the new config, and applying it would turn Tier 3 off: ...
```

The edit added or changed an exemplar, or the `semantic` block, and
the embedder did not answer. saxbyd kept the old config so Tier 3
stays on. Check the backend, then save the file again.

### Edits are not being watched

```
⚠️  Config edits are NOT being watched: ...
```

The watch on the config folder failed or ended, or `config.jsonc`
is a symlink that was pointed into a new folder after saxbyd started.
saxbyd still serves; restart it to apply an edit and start a new
watch.

### status says nothing is wrong

saxbyd did not hear of the save. Some file systems send no change
events, a network share among them. Restart after an edit there.

## Requests fail

### 400, invalid_body

```
'messages[2].content' must be a string or an array of parts.
```

The request's body is not one Saxby can read, and the message names
the field at fault. The numbers are positions, counted from 0: this
one is the third message. Nothing was sent to the backend. The fix is
in the client that built the request. `Body must be valid JSON.` and
`Body must be a JSON object.` are the same refusal for a body that is
wrong as a whole. See
[A body Saxby cannot read](routing.md#a-body-saxby-cannot-read).

### 400, unmet_requirement

```
No model in this Saxby catalog claims TAG_VISION, so nothing here can handle images. Add TAG_VISION to the capabilities of a model that can.
```

The request has an image or audio, and no catalog model claims it can
handle that. If one of your models can, add the tag to its
`capabilities`. If none can, the refusal is correct.

### 400, too large for every model

```
No model in this Saxby catalog fits a request of about 1500000 tokens. The largest context window in the catalog is 393216.
```

The whole conversation is bigger than any model's `max_context`.
Start a new conversation, or have the client trim history.

The message can end with one more sentence:

```
A model's own system_prefix is counted with the request, which makes it about 160 tokens for 'small-model'.
```

That model had room for the request and not for its own
`system_prefix` as well, which is sent with every request to it.
Shorten the prefix, or add a model with a larger window to the
catalog. See
[Fitting the context window](routing.md#fitting-the-context-window).

### 400, only a model kept out of routing has room

```
No model that automatic routing may pick fits a request of about 150000 tokens. Large enough, but reachable by name only: 'big-model:70b'. A model with no capabilities that is not a default model is kept out of automatic routing.
```

A model in the catalog has room, and routing may not use it. It
claims no `capabilities`, and it is not `global_default_model` or a
persona's `default_model`, which is how a model is kept for requests
that name it. Ask for it by name, as `saxby/<model>`. To let routing
use it, give it a tag or make it a default; see
[The catalog](configuration.md#the-catalog).

This message can end with the same sentence about a `system_prefix`
as the one above, and it means the same: the model it names had room
for the request and not for its own prefix as well.

### 400, a client route's model cannot take it

```
The client route client_routes.leantype sends this client to 'phi4-mini:latest' and nowhere else. This request is about 7500 tokens, and that model's context window is 4096. Point client_routes.leantype at a model that can take the request, or remove it.
```

The client has a `client_routes` entry, so one model is its only
candidate. That model is too small for the request, or it does not
claim `TAG_VISION` or `TAG_AUDIO` for an image or audio the request
carries. The size counts that model's own `system_prefix`, and the
message then reads "about 7600 tokens with that model's
system_prefix". Saxby refuses instead of moving the request to another
model. Point the entry at a model that can take what this client
sends, or remove it and the request is routed by its content. The
code is `unmet_requirement`, as for the three above. See
[Client routes](configuration.md#client-routes).

### 502, upstream unreachable

```
Saxby could not reach its upstream at http://127.0.0.1:11434: fetch failed
```

Saxby is fine; the backend is not answering. Check that Ollama is
running and that `upstream_url` is right.

## Requests are refused (401)

A request that does not come straight from the machine running Saxby
must carry the API token; see
[The API token](configuration.md#the-api-token). Local clients never
get these.

### token_required

```
Refused: this request did not come straight from the machine running Saxby, so it needs the API token, sent as 'Authorization: Bearer <token>'. Run 'saxby token' on the machine running Saxby to see it.
```

The client sent no token. Run `saxby token` on the machine running
Saxby and paste the result into the client's API key field.

### token_invalid

```
Refused: that is not this Saxby's API token. Run 'saxby token' on the machine running Saxby to see it.
```

The client sent a token, and it is the wrong one. The usual causes
are a placeholder key left over from local use, a token from another
instance, or a token replaced by `saxby token rotate`.

## Requests are refused (403)

Saxby serves clients on the same machine and refuses anything that
looks otherwise. The exceptions are ones you name yourself; see
[Trusted proxies](configuration.md#trusted-proxies) and
[Browser extensions](configuration.md#browser-extensions). Each
refusal is logged as a line starting with `🚫`, with its reason and
source.

### remote_path_not_allowed

```
Refused: 'POST /saxby/v1/reservations' is served only to programs on the machine running Saxby. Other machines get /v1/chat/completions and /v1/models.
```

The request came from another machine with the right token, and
asked for something only a local program may use. Run it on the
machine running Saxby.

### token_unavailable

```
Refused: this Saxby could not read its API token file, so it serves only the machine it runs on. Its log says why.
```

Saxby could not read or create `api-token` in its config folder, so
it cannot check anyone's token. The boot log has a line starting
`⚠️  API token unavailable` with the cause. `saxby token rotate`
writes a fresh file; restart Saxby after.

### proxy_attribution_required

```
Refused: the request carries 'x-forwarded-for', so it came through a proxy. Saxby only serves clients on this machine directly.
```

A reverse proxy — Caddy, nginx, `tailscale serve` — is passing
requests to Saxby. On the same machine, every proxied request looks
local, including ones from strangers, so Saxby refuses them. Point
the client at `127.0.0.1:11435` directly instead of through the
proxy.

If the proxy is Tailscale Serve and the client is one of your own
devices, name it in `trusted_proxies`; see
[Trusted proxies](configuration.md#trusted-proxies). No other proxy
can be trusted.

### proxy_not_trusted

A proxy is named in `trusted_proxies`, and this request does not fit
it. The message says which check failed:

| Message says                                         | Cause                                                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `Host '...' is not a proxy named in trusted_proxies` | The client used a name other than the configured `host`. Use the machine's full tailnet name.                             |
| `carries '...', which Tailscale Serve does not send` | A second proxy sits in front of or behind Serve. Saxby trusts Serve alone.                                                |
| `is not one tailnet address`                         | The caller is not a tailnet device, or the request passed through more than one proxy.                                    |
| `through Tailscale Funnel`                           | The request came from the public internet. Saxby serves your tailnet only; use `tailscale serve`, not `tailscale funnel`. |
| `must reach Saxby from this machine`                 | The proxy is not running on the same machine as Saxby.                                                                    |

### proxy_path_not_allowed

```
Refused: 'GET /api/tags' is not served through a proxy. Proxied clients get /v1/chat/completions and /v1/models.
```

A proxied client asked for something other than chat or the model
list. The memory broker, the status and explain routes and Ollama's
own API stay on this machine. Use them from `127.0.0.1`.

### origin_not_allowed

```
Refused: the request came from a web page (Origin 'https://evil.example'). Saxby does not serve browsers.
```

A web page in a browser tried to call Saxby. Any site you visit can
send requests to `127.0.0.1`, so every request carrying an `Origin`
header is refused. Server-side apps such as Open WebUI's backend send
none.

A browser extension gets a different message, with the fix in it:

```
Refused: the browser extension 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' is not in allowed_origins. Add that origin to the config to let it in.
```

Copy the origin from the message into `allowed_origins` and save;
see [Browser extensions](configuration.md#browser-extensions).

### origin_path_not_allowed

```
Refused: 'GET /api/tags' is not served to a browser extension. Extensions get /v1/chat/completions and /v1/models.
```

An allowed extension asked for something other than chat or the
model list. If it was `/models` or `/chat/completions` with no
`/v1`, the extension's base URL is missing `/v1`.

### host_not_allowed

```
Refused: Host 'attacker.example' is not a local name. Use 127.0.0.1 or localhost, or add it to allowed_hosts in config.jsonc.
```

The request named a host other than `localhost`, `127.0.0.1`, `[::1]`,
`host.docker.internal` or a name in `allowed_hosts`. A site that
points its own name at your machine — DNS rebinding — is refused this
way. A container that reaches Saxby by another name, such as a
Compose service name or Podman's `host.containers.internal`, needs
that name in `allowed_hosts`; see
[Listening](configuration.md#listening). The same refusal answers a
request sent to a machine address, `http://192.168.1.20:11435`, even
when `listen_host` is `0.0.0.0`: the address is the `Host`.

### management_not_allowed

```
Refused: '/api/pull' manages Ollama's models and is not served through Saxby. Call Ollama directly.
```

Pulling, pushing, creating, copying and deleting models are Ollama's
job, not a router's. Run `ollama pull` or call Ollama on port 11434.

### Another machine cannot connect

Saxby listens on `127.0.0.1` by default, so nothing beyond this
machine can reach it directly. There are two ways in, and both need
the API token:

- Tailscale Serve, for devices on your own tailnet; see
  [Trusted proxies](configuration.md#trusted-proxies).
- A wider bind with `listen_host`. The other machine's request then
  also needs its `Host` in `allowed_hosts`; see
  [Listening](configuration.md#listening) before you set either.

### A container's published port does not answer

```
ℹ️  Running in a container with listen_host 127.0.0.1: a published port will not answer. Set listen_host to 0.0.0.0 (docs/docker.md).
```

A container's loopback is its own, so a loopback bind is unreachable
from the host through `-p` or `ports:`. Generate the config with
`--listen-host 0.0.0.0`, or set `listen_host` in it, and publish the
port to the host's loopback: `127.0.0.1:11435:11435`, not
`11435:11435`, which puts it on every host interface. See
[Docker](docker.md).

## Requests go to the wrong model

Start with `explain`. It shows the tags, the tier, and why every tier
that declined, declined — without generating anything:

```bash
curl -s http://127.0.0.1:11435/saxby/v1/explain \
    -H "Content-Type: application/json" \
    -d '{"model": "saxby", "messages": [{"role": "user",
        "content": "the prompt that misrouted"}]}'
```

Then match what you see:

**Everything goes to the global default.** Check `abstentions`. A
Tier 2 reason that says tags matched no capability means no model
claims the tags the prompt produced. A boot warning about tags will
usually say the same thing.

**Short prompts land on the wrong persona.** Tier 3 is choosing by
meaning. Look at `semantic.score` and `semantic.margin`. Add an
exemplar shaped like the prompt to the persona it should reach. Do
not lower the threshold. `saxby probe` checks many prompts at once.

**Requests go to a small model for no reason.** The request probably
sets `stream: false`, which marks it as background work. Many SDKs do
this. See "Background requests" in [Routing](routing.md).

**A model is skipped.** `skipped` in the `explain` output says why,
usually that the conversation does not fit its `max_context`. On a
refused request it also names a model that had room and is kept out
of routing.

**One client always gets the same model, or a client route is
ignored.** `explain` answers for whoever calls it, so ask as that
client by adding `-H "X-Title: <signature>"` to the command above.
Tier `client` means a `client_routes` entry chose the model. If the
entry did not apply, `client` in the answer says who Saxby took the
caller for, and `abstentions` names the signature it looked up. The
entry's key must be that signature exactly.

## The decision log

A failed log write never fails a request. The messages below mean
rows are missing from the log, and every request was still answered.

A log that cannot be written can slow requests down, though. Writes
are batched off the request path, but each flush runs on the same
event loop that serves requests. While another program holds the
file, a flush waits for it, and every request waits with the flush,
for about five seconds. "A whole batch was dropped", below, is that
case.

### A row was dropped

```
⚠️  decision log dropped a decision_log row [req_9f2c4e1a7b3d5f60]: value 4 (client_id) is of type function, which SQLite cannot store
⚠️  decision log stored that batch row by row: 49 of 50 written
```

SQLite refused one row, and that row is the only one lost. The rows
queued with it were stored one at a time, and the second line counts
them. The first line says what was lost and gives the reason: a
column and a type, or SQLite's own message. It names the request
when the write carries its id, as a `decision_log row` does, and a
`memory_events row` about a request's model load. Neither line holds
anything from the request, so both are safe to paste into an issue.
Please open one: a row Saxby builds and cannot store is a bug in
Saxby.

When the first line says `decision_log outcome`, the request's row
was stored and only its ending was refused. That row reads as a
request that never finished, and the line has no request id.

When it says `decision_log additions`, the row was stored and the
write that says what Saxby added to the request's body was refused:
a `system_prefix`, a client's defaults, the time note and the count
of messages whose audio was moved. That row reads as if nothing was
added, though the request was sent. This line has no request id
either.

If the file itself stops taking writes partway through that pass, the
last line is this one instead:

```
⚠️  decision log flush failed partway (5 of 20 rows written, last 14 dropped): database or disk is full
```

The rows already stored are kept, and the rest of the batch is
dropped. The twentieth row is the refused one, named on the line
above. The words after the colon are SQLite's, and the next entry
says what they mean.

### A whole batch was dropped

```
⚠️  decision log flush failed (50 rows dropped): database is locked
```

The file could not be written at all, so nothing in the batch was
stored. The words after the colon are SQLite's.

`database is locked` means another program held the file for writing
for more than five seconds, as a `VACUUM` or a write left open in
`sqlite3` does. saxbyd waited about five seconds before it gave up,
and while it waited it did nothing else: no request was routed and
no response moved. Every flush waits again for as long as the file
is held, and a flush starts half a second after a row is queued, or
at once when 50 are waiting. So let the other program finish, or
close it, before anything else.

`database or disk is full` and `disk I/O error` are about the disk
the instance's folder is on. The five-second wait is for a lock
only, so a full disk is refused at once.

Later batches are tried as usual, so the log picks up again once the
cause is gone.

## The service

### install refuses

```
❌ No 'saxbyd' on PATH. Deploy a build first (docs/releasing.md) or pass --bin <path>.
```

The service runs a compiled binary. Build and install one first, as
[Releasing](releasing.md) describes.

```
❌ /Users/you/bin/saxbyd is not an executable file.
```

The path given to `--bin` is missing, is a folder, or is a file that
is not marked executable. The message shows the full path install
looked at, which helps when you passed a relative one. Point `--bin`
at the `saxbyd` binary itself.

```
❌ /Users/you/.deno/bin/saxbyd is a 'deno install' wrapper script, not a compiled saxbyd.
   A service starts with a short PATH, so the wrapper may not find 'deno'.
   Install Saxby with Homebrew, from the AUR or from a release (docs/getting-started.md), or pass --bin <path> to a compiled saxbyd.
   Running 'saxbyd' in a terminal still works.
```

The `saxbyd` that install found came from `deno install`. That file
is a script that runs `deno`, and a service needs a compiled binary.
Install Saxby with Homebrew, from the AUR or from a release, as
[Getting started](getting-started.md) describes. If you already have
a binary and the wrapper only comes first on `PATH`, name the binary:

```bash
saxby service install --bin ~/.local/bin/saxbyd
```

Passing the wrapper itself to `--bin` gets the same refusal.
[Services](services.md) has the reasons.

```
❌ :11435 is already served by the default instance (pid 80797) outside this service. Stop it first.
```

A saxbyd started by hand — usually a terminal run of the source as
the default instance — already holds the port. Stop it, then install.
`deno task dev` runs the dev instance on its own port, so it never
blocks this.

```
❌ :11435 is held by a process that is not saxbyd. Stop it, or change listen_port in ~/.config/saxby.
```

Another program owns the port. Stop it, or give this instance a
different `listen_port`.

```
❌ systemd --user is not available in this session: ...
```

Linux only. There is no user service manager here, which is common
in containers and some minimal installs.

```
❌ systemctl was not found. Is this a systemd host?
```

Linux only. Install could not find the `systemctl` program. Either
the machine does not use systemd, or `PATH` does not reach it. On
Linux, Saxby installs a `systemd --user` unit and nothing else.
Without systemd, start `saxbyd` with whatever starts programs on that
machine. In a container, see [Docker](docker.md).

```
❌ "/home/you/it's here/saxbyd" cannot run as a systemd service: its path holds an apostrophe.
   systemd does not start a program whose path holds a quote, an apostrophe, a backslash or a control character, such as a tab or a line break.
   Link or move the program to a path with none of them, and pass that path with --bin.
```

Linux only. The path to `saxbyd` holds a character systemd will not
have in the path of a program it runs, however the unit file is
written. So install stops before it writes one. The first line names
the character it found. The path is printed the way JSON writes text,
so a tab shows as `\t` and a line break as `\n`.

Give systemd a path without the character. A link is enough:

```bash
ln -s "/home/you/it's here/saxbyd" ~/.local/bin/saxbyd
saxby service install --bin ~/.local/bin/saxbyd
```

The same characters in `XDG_CONFIG_HOME` are fine.
[Services](services.md) has the reasons.

```
❌ No service manager is supported on windows.
```

`saxby service` works with launchd on macOS and `systemd --user` on
Linux. The last word of the message is the system it found instead,
and there is nothing for install to write there. Start `saxbyd` with
that system's own tools, or in a terminal.

```
❌ HOME is not set. launchd keeps a user's services under ~/Library/LaunchAgents, and without HOME that folder cannot be found. Set HOME and run the command again.
```

macOS only. The service file and the service's logs live under your
home folder, and `HOME` is not set where the command ran. Setting
`XDG_CONFIG_HOME` does not help here: it says where the config is,
not where launchd keeps services. Every `saxby service` command stops
this way, before it reads the config or asks launchd anything. Set
`HOME` and run it again.

Install also reads the instance's config, so it can stop with a
message from [No config](#no-config) or
[The config is broken](#the-config-is-broken). A bad `-i` name stops
it with the message under [Instances](#instances). On Linux, with
neither `HOME` nor `XDG_CONFIG_HOME` set, it can stop with the one
under [The shell and the system](#the-shell-and-the-system).

### install stops part way

Every message above comes before install changes anything. These
come after it has started.

```
❌ tools.saxby.router is still loaded 25 s after launchctl bootout. Check it with 'launchctl print gui/501/tools.saxby.router'.
```

macOS only, when a service was already installed. Install unloads the
old service first and waits for launchd to let it go. After 25
seconds launchd still held it. The service file was not touched. Run
the command the message names. Once its answer is
`Could not find service`, launchd has let go, and
`saxby service install` goes through.

```
❌ launchctl bootstrap gui/501 /Users/you/Library/LaunchAgents/tools.saxby.router.plist failed: Bootstrap failed: 5: Input/output error
```

macOS only. launchd refused a step, and everything after `failed:` is
launchd's own text. With `bootstrap` in the line, the service file
was written and launchd would not load it; `saxby service status`
then shows the file with `Loaded` as `no`. With `bootout` in the
line, launchd would not unload the old service, and the file was not
touched. Run `saxby service install` again. If launchd refuses
again, open an issue with the whole line.

```
❌ systemctl --user restart saxbyd.service failed: ...
```

Linux only. A `systemctl` step failed: `daemon-reload`, `enable` or
`restart`, whichever the line names. Everything after `failed:` is
systemd's own text. The unit file is written before the first of
those steps, so it is in place. These say more:

```bash
systemctl --user status saxbyd
```

```bash
journalctl --user -u saxbyd
```

```
❌ Permission denied (os error 13): writefile '/Users/you/Library/LaunchAgents/tools.saxby.router.plist'
```

Install could not make a folder or write the service file. The text
is the system's own, and the path in it is the one that failed.
Install writes to `~/Library/LaunchAgents/` and
`~/Library/Logs/saxby/` on macOS. On Linux it writes to
`~/.config/systemd/user/`, or to `systemd/user/` under
`XDG_CONFIG_HOME` when that is set. Make sure your user owns that
folder and can write to it.

The same kind of line with `readfile` and the config's path, and no
`❌`, means install could not read the config. That one comes before
anything is changed.

### install says it is not answering yet

```
⚠️  Not answering yet. Check the logs: /Users/you/Library/Logs/saxby/tools.saxby.router.out.log
```

Install did its part: the service file is written and the service
manager started it. Then install waited 30 seconds, and no newly
started saxbyd answered for this instance on its port. It is a
warning, not a refusal, and the command exits 0.
`saxby service restart` can end the same way.

A first start can take longer than that while Tier 3 embeds its
exemplars. Ask again in a moment:

```bash
saxby service status
```

If the port still does not answer, read the log. On macOS, errors go
to the `.error.log` file beside the one the message names. On Linux
the message names a `journalctl` command, not a file. The usual
causes are under [Saxby will not start](#saxby-will-not-start).

### restart says nothing is loaded

```
❌ tools.saxby.router is installed but not loaded, so there is nothing to restart. Run 'saxby service install' to load it.
```

macOS only. The service file exists, but launchd is not running it.
Run `saxby service install`, which loads it again.

Before v0.9.3, a reinstall could end this way, with `Bootstrap failed:
5: Input/output error`. The old service was still shutting down when
the new one tried to load. Install now waits for it.

### The service stopped when I logged out

Linux only. User services stop at logout unless lingering is on for
your user:

```bash
loginctl enable-linger
```

### Where the logs are

| Platform | Logs                                                               |
| -------- | ------------------------------------------------------------------ |
| macOS    | `~/Library/Logs/saxby/tools.saxby.router.out.log` and `.error.log` |
| Linux    | `journalctl --user -u saxbyd`                                      |

Warnings print to the error log on macOS.

### It is running an old build

`saxby instance list` shows each instance's version. Code changes
reach the service on your machine only after a deploy. From a
checkout, `deno task deploy` builds, installs, restarts and checks
the version in one step. See [Releasing](releasing.md).

If the deploy says the service reports an older version than it
built, the service file points at a `saxbyd` in another folder. Run
`saxby service install` to point it at the one on `PATH`.

## Instances

```
❌ Invalid instance name 'Dev': use lowercase letters, digits and hyphens, starting with a letter or digit.
```

```
ℹ️  'default' is reserved for the default instance. Using ~/.config/saxby.
```

Not an error: `-i default` and `SAXBY_INSTANCE=default` select the
default instance, and the note says which folder that is.

See [Instances](instances.md) for naming. A **blocked** state in
`instance list` means something else holds this one's port: another
instance, or a program that is not saxbyd. The line under the table
says which.

## The shell and the system

**"zsh: correct 'saxby' to 'shout'".** zsh has not noticed the new
command yet. Run `rehash`, or open a new terminal.

**"Background Items Added".** macOS shows this the first time a
service is installed. It is expected.

**"FATAL: Could not determine user home directory."** Saxby keeps
its config under `XDG_CONFIG_HOME`, or under `~/.config` when that is
not set, and here neither it nor `HOME` is set. `saxby` and `saxbyd`
both stop this way. Set `HOME`, or set `XDG_CONFIG_HOME` to the
folder that holds `saxby/`. On macOS, set `HOME`: the `saxby service`
commands need it whatever `XDG_CONFIG_HOME` says, and stop with a
message of their own, under [install refuses](#install-refuses).

**A downloaded binary will not open on macOS.** Releases after
v0.9.9 are signed with a Developer ID and notarized, so Gatekeeper
lets them run however they were downloaded. Binaries from v0.9.9 and
earlier are not, and Gatekeeper blocks them when the archive came
through a browser. For one of those, clear the quarantine flag
yourself, only on a download you trust:

```bash
xattr -d com.apple.quarantine saxbyd saxby
```

## Generating a config

```
❌ Could not detect any active local AI backends.
```

Ollama is not running, or not at the default address. Start it, or
pass `--host <url>`.

```
❌ Generator Error: No models found in Ollama at http://127.0.0.1:11434. Please pull a model first (`ollama run <model>`).
```

Ollama is running but has no models. Pull at least one chat model,
and an embedding model such as `bge-m3` for Tier 3.

## Still stuck

Search the [open issues](https://github.com/saxby-tools/saxby/issues),
including the `known-gap` label, which lists every known limitation.
Open a new issue with the `explain` output for a routing problem, or
the log lines for anything else.
