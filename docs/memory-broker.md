# Memory broker

Saxby keeps heavy GPU jobs and model loads from overfilling GPU
memory. Put `saxby reserve` in front of a heavy command:

```bash
saxby reserve --gib 12 -- upscayl-bin -i in.png -o out.png
```

The job waits until 12 GiB is free, then runs. On macOS it runs with
PyTorch capped at 12 GiB. On Linux nothing caps what a job holds on a
GPU card; only a shared-memory chip gets a cap, on the job's RAM
([The cap on Linux](#the-cap-on-linux)). It never takes the space of
a model you marked as pinned. If it can't get the memory in time, it
is refused with a reason. If saxbyd can't be asked at all, the job
does not run.

While a job holds memory, Saxby also makes requests wait before they
load a model that would not fit, whether they come to its chat route
or to one of Ollama's own inference paths through the catch-all. With
no job running, requests are not checked, but every model a request
loads, on either path, is counted until the backend lists it, so a
job cannot start in its space.

## Why it exists

On Oct. 27, 2026, a PyTorch job on a Mac's GPU grew to 122 GiB while
two models held about 40 GiB. On Apple Silicon, GPU memory is
"wired": it cannot be paged out. Wired memory reached 123.7 of
128 GiB, the system froze, and the kernel panicked.

Two things were missing. Nothing kept the job from starting while the
models were loaded, and nothing kept it from growing once it ran. The
broker fixes the first; the PyTorch cap fixes the second.

## Using it

```
saxby [-i <name>] reserve --gib <N> [--timeout <s>] [--label <text>]
    [--no-broker] -- <command> [args...]
```

| Flag          | Meaning                                                    |
| ------------- | ---------------------------------------------------------- |
| `--gib`       | Required. GPU memory to reserve, in GiB; decimals are fine |
| `--timeout`   | Seconds to wait for room. Default: `memory.wait_timeout_s` |
| `--label`     | Name in the log. Default: the command's name               |
| `--no-broker` | Run without asking saxbyd. Prints a warning                |
| `-i`          | Ask a named instance's saxbyd instead of the default one   |

The `--` is required. Everything after it is the job, passed through
untouched, so the job's own flags are never read as Saxby's.

Messages from `saxby reserve` go to stderr. The job's stdout stays
its own.

Size the reservation to the job's peak, not its average. The PyTorch
cap makes a job that goes over fail with an out-of-memory error.

### Exit codes

| Code      | Meaning                                                     |
| --------- | ----------------------------------------------------------- |
| the job's | The job ran; this is its own exit code                      |
| 128 + n   | The job was killed by signal n (143 for SIGTERM)            |
| 2         | A usage error, such as no command after `--`                |
| 69        | saxbyd could not be asked, so nothing ran                   |
| 75        | saxbyd refused: no room within the timeout, or never enough |
| 127       | The command could not be started                            |
| 130       | You pressed Ctrl-C while it waited; nothing ran             |

75 means "try again later." 69 means "the broker is missing." A skill
can retry on the first and should stop on the second.

### Signals

`SIGTERM` sent to `saxby reserve` is passed on to the job. Ctrl-C in
a terminal already reaches the job, because both share the terminal's
process group, so the wrapper does not pass it on a second time. A
second Ctrl-C can cut a job's own cleanup short.

## The budget

One formula decides both jobs and model loads:

```
free = ceiling - margin - pinned - loaded - reserved
```

| Term     | What it is                                                    |
| -------- | ------------------------------------------------------------- |
| ceiling  | The most the GPU may hold. On macOS, `iogpu.wired_limit_mb`   |
| margin   | Kept free beyond everything else. `memory.margin_gib`         |
| pinned   | Every pinned model at full size, loaded or not                |
| loaded   | Every other model the backend holds now, `size_gib` or more   |
| reserved | Every job, plus forwarded loads the backend does not list yet |

A job of N GiB runs when N fits in `free`.

**Pinned models count even when they are not loaded.** That is what
"a job never takes a pinned model's space" means. If a pinned model
has unloaded, its space is still held for it.

**Other loaded models count too.** A job cannot evict a model, so a
model loaded for one request holds its space until the backend
unloads it. That includes models loaded straight through Ollama, by
clients that skip Saxby.

**A loaded model is counted at the larger of what the backend reports
and its `size_gib`.** Pinned or not. The `size_gib` is the model's
catalog entry's or, for an embedder, a semantic profile's: the active
profile's always, and any other profile's while its model is loaded.
When two give a size for one loaded model that is not pinned, two
profiles or a profile and a catalog entry, the larger counts. The
active embedder is pinned by its profile. If the catalog has an entry
of the same name, which the rule against embedders in the catalog
forbids and nothing stops, the larger of the two `size_gib` counts
for it too, loaded or not. A model the config gives no size keeps the
backend's number. A larger report always wins, since a bigger size
only makes the broker more careful; a smaller one never lowers the
count, because the backend's number can be less than the model needs.

When the backend lists one name twice, which Ollama can do for a tag
that holds a build per runner, each row is counted on its own. For a
pinned model, the largest row is the pinned model itself, and each
further row is counted as loaded, with the same `size_gib` as its
floor. A second build goes when the backend unloads it, so a job may
wait for its space.

**A `size_gib` is a floor whatever case the name is in.** Ollama
ignores case in a model's name. It lists a model under the spelling
it was stored with, whatever spelling a request used. So a catalog
key written `foo:q4` for a model that `ollama list` shows as `Foo:Q4`
still loads the model, and `/api/ps` then lists it as `Foo:Q4`. That
is read from Ollama's source, v0.40.0 through v0.40.26, and has not
been watched on a running backend. A size the broker knows is raised
to the largest `size_gib` that would count for the name were it
spelled the same way: a catalog entry's and the active profile's at
any time, and any other profile's only while the model is loaded.

That is all a case difference does. The broker does not take the two
spellings for one model anywhere that would make it count less
([Limits](#limits)). Spell each name the way `ollama list` shows it.

**A model on Ollama's MLX runner is sized by `size_gib` alone.** What
Ollama reports for such a model depends on the build:

- **Stock Ollama reports the runner's last reading of what it
  holds.** It asks the runner each time `/api/ps` is called and keeps
  the last answer that came back, so a runner too busy to answer
  leaves an older number in place. Right after a load the reading is
  the weights. The KV cache then grows with every conversation. That
  is a reading, not a size: a job that asks beside a freshly loaded
  model would be let into memory the model has yet to take.
- **A build with upstream pull request
  [19419](https://github.com/ollama/ollama/pull/19419) reports the
  larger of that reading and a prediction** made when the model
  loads: the weights, the KV cache at the context it serves, the
  state of its recurrent layers and a budget for cached prefixes. It
  leaves out the runner's compute buffers and MLX's own allocator
  cache. The pull request is not merged. The reference machine's
  build carries it as a patch.

Both are read from the code, Ollama's source at v0.40.25 and the pull
request's patch. Neither has been watched on a loaded model.

On Oct. 30, 2026, before that prediction existed, a model booked at
16.9 GiB when it loaded held 78.8 GiB when the reference machine
panicked ([#45](https://github.com/saxby-tools/saxby/issues/45)).
MLX's memory is pageable, so the Mac's wired-memory probe does not
see it either.

**`/api/ps` reads the same on both kinds of build, so nothing Saxby
reads says which kind of number it got.** A patched build's
`/api/version` does carry a private build stamp, but a stamp names no
capability, and Saxby does not read it. So Saxby takes neither number
for the model's size, and asks for `size_gib` on both kinds of build.
On one that books a prediction, that is stricter than its number may
deserve; it is the price of not being able to tell. Saxby makes no
estimate of its own either: Ollama does not report the attention
layout one needs for these models, and a ratio in its place would be
a guess the budget then trusts. The broker's own rule applies
instead:

- **With no `size_gib`, the model's size is unknown**, wherever it
  would count: pinned, loaded or loading. An unknown admits nothing,
  so jobs are refused while such a model is pinned or loaded. The
  refusal names the model, says why and says to give it `size_gib`. A
  size remembered from an earlier load does not stand in for it: that
  is the same reading, only older.
- **With `size_gib`, it is sized like any other model.** The larger
  of what the backend reports and `size_gib` wins.

Set `size_gib` to the most the model holds at the context length it
is loaded with, not to the weights alone. Saxby cannot tell you that
number, and cannot check the one you set. What Ollama reports after a
long conversation is the least to set, not the answer: on Oct. 30
the runner's own log gave a peak of 44.5 GiB, and the process held
78.8. Err high. A `size_gib` that is too large only makes the broker
more careful.

Which runner a model is on comes from the backend. Ollama has named
it since v0.40.0, for loaded models on `/api/ps` and for every
installed model on `/api/tags`. A backend that does not name it, such
as an older Ollama, is budgeted as before: at the larger of its
number and `size_gib`, with no check for MLX.

**A request that can never fit is refused at once.** If N is more
than the ceiling minus the margin and the pinned models, waiting
would not help, so there is no wait. When the margin alone is at or
above the ceiling, nothing of any size fits, and the refusal names
`memory.margin_gib` ([Config](#config)).

**An unknown is never free memory.** If any term cannot be known,
nothing is admitted. The refusal says which term:

- the ceiling cannot be measured, or one reading of it failed (see
  [Platforms](#platforms)), or the number handed over cannot be a
  ceiling
- the backend did not answer `/api/ps`, or `/api/tags`, which says
  which runner serves each model
- a pinned model has no known size
- a model on the MLX runner has no `size_gib`, and is pinned, loaded
  or loading
- a model Saxby is loading has no known size

A ceiling that cannot be measured and a pinned model with no size,
on any runner, are treated as config gaps: a job is refused at once
rather than after `wait_timeout_s`. On macOS waiting cannot fill
either.

On Linux a ceiling can also be unknown for one reading, when
`nvidia-smi` fails or gives no answer. saxbyd runs it a second time
before it gives up. If that fails too, and `memory.ceiling_gib` is
not set, the job is refused at once all the same, but the reason is a
different one:

```
the memory ceiling could not be read this time (try again; if it keeps failing, set memory.ceiling_gib): /usr/bin/nvidia-smi gave no answer in 5 s, tried twice
```

"Try again" means run the job again: the next job reads the card
again. Some failures do not pass by themselves, such as a driver
updated with no reboot since. For those the reason names the setting
that gets jobs running in the meantime.

A third reason is for an `nvidia-smi` that hung and could not be
stopped. saxbyd starts no other beside it, so the next job would not
read the card either, and the reason does not say to try again:

```
the memory ceiling cannot be read until a stuck program is gone or saxbyd restarts: /usr/bin/nvidia-smi was not started: the one before it gave no answer and is still running after SIGKILL
```

This one is refused with or without `memory.ceiling_gib`. The card
was not looked at, so nothing says what is there now, and an unknown
is never free memory. It reaches chat too. While a job holds memory,
a request that has to load a model that is not pinned gets a 503 at
once, for the same reason ([Model loads](#model-loads)). A request
for a model that is already loaded passes, and with no job holding
memory nothing is checked.

A ceiling nobody set says "the memory ceiling is unknown", and that
one needs the config.

With `memory.ceiling_gib` set, a reading that looked and failed is
not refused for its ceiling: the config stands in for it, held to the
last total that was measured ([Config](#config)).

The rest may clear in time, so a job waits for them. The backend may
answer on the next poll, a loaded model goes when the backend unloads
it, and a load ends with its request.

**A ceiling that cannot be one is no ceiling.** The broker checks the
number it is handed, from the probe or from `memory.ceiling_gib`. It
must be a finite number above 0 and no more than 65,536 GiB (64 TiB).
Anything else is an unknown ceiling, on every platform, and the
refusal says what was wrong with the number and where it came from:

```
1.0 GiB wanted, but free memory is unknown: the memory ceiling is unknown: a ceiling of Infinity bytes is not finite; it came from memory.ceiling_gib, because iogpu.wired_limit_mb is 0, the macOS default, which only Metal reports
```

The check is there because the budget only asks whether a request is
more than what is left. Nothing is more than an infinite ceiling, and
no request is "more than" a value that is not a number, so without
the check a job of any size would fit. 64 TiB is all the memory Linux
maps on an x86-64 machine with four-level page tables. A GPU's memory
is part of a machine's memory at most, so a larger ceiling was not
measured. The bound catches a counter that overflowed or a field read
in the wrong unit. It does not check that a smaller number is right.

The boot line says what to do about it. When the number is
`memory.ceiling_gib`'s own, it says to set that to what the GPU
holds. When the probe gave the number, no setting replaces it, and
the line says that instead:

```
🧮 Memory broker: ceiling unknown (a ceiling of Infinity bytes is not finite; it came from iogpu.wired_limit_mb); that reading is wrong, and memory.ceiling_gib does not replace it, so every job is refused until it reads right, margin 8.0 GiB
```

On macOS, set `iogpu.wired_limit_mb` right, with
`saxby vram-guard-mac`. On Linux the fault is in Saxby or in the
driver, so open an issue. `saxby reserve --no-broker` still runs a
job in the meantime, with nothing to keep a model from loading on top
of it ([When saxbyd cannot be asked](#when-saxbyd-cannot-be-asked)).

### Six refusals and what each one says

Each state below can turn away a job or a load that releases through
v0.9.10 let in. Three give a reason of their own. Three show only in
the arithmetic, so the table says where to look.

| State                                                                                              | Turned away                                           | What the reason says                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The ceiling handed over cannot be one                                                              | Every job, at once, and every load that is not pinned | `the memory ceiling is unknown: a ceiling of … bytes …; it came from …`, naming whichever gave the number, the probe's setting or `memory.ceiling_gib`. It does not say that a bad number from the probe is not replaced by `memory.ceiling_gib`; the boot line does |
| A pinned model has no known size, and a request names it while a job holds memory                  | That request, at once                                 | `'x' is pinned, but no space is held for it: …`, then the fix                                                                                                                                                                                                        |
| The budget is over, and a request names a pinned model that is not loaded while a job holds memory | That request, after the wait                          | `'x' is pinned, but the budget is over by N GiB, so its space is not free; …`, then the arithmetic. `by at least N GiB` when a term is unknown, with the known terms and then the unknown one                                                                        |
| A pinned name is on two rows of `/api/ps`                                                          | A job or load that fit when one row was counted       | The arithmetic only. `pinned` holds the largest row and `loaded` each further one. Both rows are in `GET /saxby/v1/reservations`                                                                                                                                     |
| A `size_gib` sits under another spelling of a model that is loaded, loading or pinned              | A job or load that fit at the backend's number        | The arithmetic only. The model counts at the `size_gib`, and its entry in `pinned` or `loaded` reads `"source": "size_gib"`. The other spelling is named only when the size is unknown                                                                               |
| The active embedder is also a catalog key, and the catalog's `size_gib` is the larger of the two   | A job or load that fit at the profile's `size_gib`    | The arithmetic only. `pinned` counts the larger, and the embedder's entry reads `"source": "size_gib"`                                                                                                                                                               |

The current budget, in bytes:

```bash
curl -s http://127.0.0.1:11435/saxby/v1/reservations
```

The same answer lists, under `needs_size_gib`, each catalog model and
the active embedder that is on the MLX runner with no `size_gib`,
loaded or not. The gap can be read there before a job is refused for
it. A catalog model that a semantic profile gives a `size_gib` is
left out unless it is pinned: once it is loaded that profile sizes
it, so no job is refused for it. When the backend does not answer
`/api/tags`, the list holds only the ones `/api/ps` shows loaded on
that runner.

## Pinned models

Mark a model pinned in the catalog:

```jsonc
"gemma4:31b-128k": {
    "name": "gemma4:31b-128k",
    "max_context": 131072,
    "pinned": true,
    "size_gib": 26
}
```

Pin the models you keep loaded all the time: the default model, a
background model. Leave a model you load now and then unpinned.

The active embedder in `semantic` is pinned without asking. Tier 3
loads it for routed requests, and embedders never sit in the catalog,
where the `pinned` field lives. Its profile takes `size_gib` too.

A pinned model's size comes from, in order:

1. what the backend reports now, if it is loaded
2. the largest size the backend has reported for it loaded whole
3. `size_gib` in the config

`size_gib` is also a floor under the first two: a report smaller than
it is counted at `size_gib`, as for any loaded model
([The budget](#the-budget)).

A pinned model on Ollama's MLX runner is the exception. The first two
are readings of that runner, not sizes, so only the third sizes it,
and with no `size_gib` every job is refused.

Only a whole load is a measurement. When memory is tight, Ollama
spills layers to the CPU, and the GPU part it reports then is less
than the model needs to load whole; remembering it would undercount
the pinned model from then on. Such a load still counts as loaded,
at the GPU size it holds now, but it is not remembered.

The largest whole load wins, not the latest. A model's size depends
on the context length it was loaded with, and that differs by
client: Saxby's chat route sends `/v1/chat/completions`, which
ignores `num_ctx`, so Ollama loads the model at its own default,
while a client on Ollama's `/api` paths can ask for a smaller one.
Had the smaller load replaced the bigger size, the broker would have
counted less than Saxby's own load of the model needs once it
unloaded, and a job could have been admitted into the difference. An
unusually large load inflates the number instead, which errs the safe
way: a bigger size only makes the broker more careful.

Sizes from the backend are kept in the decision log's file, in the
table `model_sizes`, so a saxbyd restart does not forget them. A row
from the MLX runner is kept too, and counts only above that model's
`size_gib`, never in its place. They are read at boot, so to start
over, stop saxbyd, clear the table, and start it again:

```bash
sqlite3 ~/.config/saxby/decision-log.db "DELETE FROM model_sizes;"
```

Every model is then unknown until it loads whole again or `size_gib`
fills in. If none of the three exists, the size is unknown, and
**every job is refused until it is known**. The boot log says so:

```
🧮 Memory broker: ceiling 96.0 GiB (iogpu.wired_limit_mb), margin 8.0 GiB
   pinned: gemma4:31b (size unknown), granite4:micro-h 4.5 GiB (size_gib)
⚠️  Jobs will be refused until this is fixed: pinned model 'gemma4:31b' has no known size; load it once, whole, or give it size_gib
```

That fixes itself the first time the model loads whole. Set
`size_gib` to skip the wait. A measured size larger than `size_gib`
wins, since the real size grows with the context length the backend
loads; a smaller one does not, so `size_gib` is the least the model
is ever counted at, loaded or not.

A model on the MLX runner with no `size_gib` is named at boot too,
and no load fixes it. Pinned or loaded, it is a warning, since jobs
are refused now. Otherwise it is a note, since nothing is refused
until it loads:

```
   on Ollama's MLX runner with no size_gib: qwen3.8:27b
   jobs are refused while one of them is loaded; give each size_gib (docs/memory-broker.md)
⚠️  Jobs will be refused until this is fixed: pinned model 'gemma4:31b' is on Ollama's MLX runner and has no size_gib: what Ollama reports for that runner may be only what it holds so far; give it size_gib in the config, sized at the context length it is loaded with
```

## Model loads

Ollama decides whether a model fits by looking at memory that is free
right now. A job that has reserved 40 GiB but not used it yet looks
free. So while a job holds a reservation, Saxby checks each request
that names a model before it is sent to the backend:

- **No job held:** not checked. No call to the backend, no wait. The
  load is still counted, as described below.
- **The model is loaded:** sent at once.
- **The model is pinned, its size is known and the budget is not
  over:** sent at once. Its space is already held.
- **The model is pinned and its size is not known:** HTTP 503 at
  once. No space is held for a model with no size, so its load would
  land beside the job in memory nothing set aside.
- **The model is pinned and the budget is over:** it waits like any
  other load. With `free` below 0, more is counted than fits, so
  some of the pinned model's space is in use by something else.
- **The model is not pinned and the ceiling is unknown:** HTTP 503 at
  once. Nothing says there is room, and waiting is not what fills the
  gap. On Linux this is also what a request meets while an
  `nvidia-smi` is stuck, with `memory.ceiling_gib` set or not.
- **Otherwise:** sent once its size fits in `free`. Until then it
  waits, up to `memory.wait_timeout_s`, then gets HTTP 503.

A real one, from a test with a 5-second wait:

```json
{
    "error": {
        "message": "Saxby is holding GPU memory for a running job: waited 5 s; 'e2e-mid:1b' needs 40.0 GiB; 10.3 GiB free (ceiling 96.0 GiB - margin 8.0 GiB - pinned 30.5 GiB - loaded 26.2 GiB - reserved 21.0 GiB)",
        "type": "server_error",
        "code": "memory_unavailable"
    }
}
```

A model's size is the larger of the biggest whole load the backend
has reported for it and the catalog's `size_gib`, as for a pinned
model. A model with neither waits until no job is held. So does a
model on the MLX runner with no `size_gib`, whatever the backend has
reported for it: its load waits while a job holds memory, and the 503
says why and what to set. A model that is already loaded always
passes. So does a pinned one whose size is known, while the budget is
not over.

A pinned model with no known size cannot be met by a new job: every
job is refused while one exists ([Pinned models](#pinned-models)).
But a job can already be running when it appears. A job registers
again, with no budget check, after saxbyd restarts. A saved config
can pin a model under a job that was admitted before. In both cases
a request that names the pinned model gets the 503 until the job
ends, and the message names the fix:

```
Saxby is holding GPU memory for a running job: 'gemma4:31b' is pinned, but no space is held for it: it has no known size; give it size_gib, or load it once, whole, while no job holds memory
```

That is the gate, and the gate sees requests. It does not see Saxby's
own call to the active embedder, which Tier 3 makes at boot, on a
reload and for routed requests. An embedder with no known size can
still load that way beside a running job ([Limits](#limits)).

**A pinned model's space is held only while the budget is not over.**
`free` already has every pinned model taken out. So when `free` is
below 0, that much of what is counted is not there. A new job is
admitted only when it fits, so the budget goes over only when a term
rises, or the ceiling falls, after that. While a job runs, any of
these does it:

- a saved config pins a model, or raises a `size_gib`
- a job registers again after saxbyd restarts, beside a model that
  loaded while no job was known
- a client that skips Saxby loads a model straight through Ollama
- a loaded model is reported larger than it was counted at when the
  job was admitted. For a pinned model the larger size is remembered,
  so it still counts once the model has unloaded
- the measured ceiling drops, as when `iogpu.wired_limit_mb` is
  lowered

A request for a pinned model that is not loaded then waits, up to
`memory.wait_timeout_s`, for a job to end or a model to unload, and
gets the 503 if neither happens:

```
Saxby is holding GPU memory for a running job: waited 120 s; 'gemma4:31b' is pinned, but the budget is over by 23.0 GiB, so its space is not free; -23.0 GiB free (ceiling 96.0 GiB - margin 8.0 GiB - pinned 51.0 GiB - loaded 0.0 GiB - reserved 60.0 GiB)
```

An overrun too small to show in GiB is given in bytes, as is `free`
below 0: "over by 1 byte ... -1 byte free".

**The terms that are known decide whether the budget is over.** When
one term cannot be known, `free` is unknown. The rest can still add
up to more than fits, and an unknown term is a model or a load, so it
can only add to them. The broker sums what it does know. If that
alone is over, the load keeps waiting, and the reason gives the
figure as a least, then the terms it comes from, then what is
unknown:

```
Saxby is holding GPU memory for a running job: waited 120 s; 'gemma4:31b' is pinned, but the budget is over by at least 23.0 GiB, so its space is not free; that counts only what is known (ceiling 96.0 GiB - margin 8.0 GiB - pinned 51.0 GiB - loaded 0.0 GiB - reserved 60.0 GiB), and free memory is unknown: the backend could not say what is loaded: Could not reach Ollama at http://127.0.0.1:11434: Connection refused (os error 61)
```

So one read of the backend that fails in the middle of a wait does
not end the wait. It does not run the other way: a term that is
missing is not counted as anything. If what is known fits, a pinned
model of known size passes at once, whatever is unknown, and with no
ceiling at all nothing is called over. One overrun goes unseen that
way. When the backend cannot say what is loaded, the loaded models
are out of the sum for that poll, so an overrun that only they make
is missed, and the load goes through.

**On Linux a ceiling that can't be read does not end the wait
either.** There one reading can fail where the last one worked, or a
stuck `nvidia-smi` can keep Saxby from looking. The sum is then held
to the last ceiling there was a number for: the smaller of
`memory.ceiling_gib` and the last total measured. The reason calls it
the "last known ceiling". This only ever makes a pinned model's load
wait. No job and no other load is let in against it. With neither
number, and on macOS whenever its ceiling is unknown, nothing is
called over.

A pinned model that is already loaded always passes, since it holds
its memory.

**If a pinned model gets this 503.** While a job holds a reservation
and the budget is over, by even one byte, a request for a pinned
model that is not loaded waits and then gets the 503, on every try,
until the job ends or the budget fits again. A job that itself needs
that model gets the 503 on each try too. It can stall that way: it
cannot finish without the model, and the model cannot load until it
finishes.

To get out of it, read `GET /saxby/v1/reservations` for the term that
is larger than you expect. Unload a model that does not need to be
loaded, with `ollama stop <model>`, or end the job. With no job held
nothing is checked.

To stay out of it:

- Load the pinned models a job needs before you start the job, and
  keep them loaded. A loaded model always passes.
- Set each pinned model's `size_gib` to its size at the largest
  context it is loaded with. A job is then admitted against the real
  number, not one the model outgrows while the job runs.
- Do not pin a model, or raise a `size_gib`, in the config while a
  job runs.
- Point every client at Saxby, so no model loads beside a job unseen
  ([Limits](#limits)).

With no job held, requests are not checked, so the model loads. Its
size is recorded the next time the broker reads what the backend
holds, if the model is still loaded whole then: at the next
`saxby reserve`, the next `GET /saxby/v1/reservations`, or the next
start of saxbyd.

`saxby/<model>` bypass requests and raw model names are checked the
same way. They load models too.

`POST /saxby/v1/explain` reports the routing decision and never
calls the backend, so it cannot say whether a request would wait.
That verdict depends on what is loaded at that second, a fact about
the machine, not the request. `GET /saxby/v1/reservations` shows the
budget now, and the `memory_events` table records what the gate
decided for real requests ([The log](#the-log)).

### Which paths are gated

Saxby's own chat route, `POST /v1/chat/completions`, and the six
paths the catch-all forwards whose body names a model:

| Path                                | What it is                       |
| ----------------------------------- | -------------------------------- |
| `/api/chat`, `/api/generate`        | Ollama's own chat and completion |
| `/api/embed`, `/api/embeddings`     | Ollama's own embedding           |
| `/v1/completions`, `/v1/embeddings` | OpenAI-style, passed through     |

On the catch-all paths, a POST is read for its `model` field on every
request, job or no job: the broker needs the name to gate the load
while a job holds memory, and to count it while none does. Reading a
JSON body is one small wait, and the price of leaving no load
uncounted. On every other path and method, the request streams
through untouched and nothing is read. A body that is not JSON, or
names no model, is forwarded as it came and takes no hold: the broker
cannot judge a load it cannot name, and the backend answers for the
request.

A catch-all request has no decision-log row, so a refused one has no
`memory_refused` outcome there, but its `memory_events` row is
written like any other. Logging `/v1/embeddings` as a route of its
own is post-v1 backlog.

Clients that call Ollama directly, on its own port, never pass
through Saxby and cannot be gated by it (see [Limits](#limits)).

Every forwarded request's model, through the chat route or one of
the catch-all paths above, is held in the ledger until the response's
first byte arrives, job or no job. By then the backend lists the
model, and its size counts as loaded instead; a model the backend
lists is never counted twice. Until then, the space the model is
about to take is not free: without the hold, two different models
could both be let through into the same free space, and a job that
arrives while a model is still loading could be admitted into its
space. The hold costs no call to the backend: the model is counted
at the larger of the size the backend last reported for it and its
`size_gib`. With neither, its size is unknown, and a job waits until
the hold ends. The same goes for a model on the MLX runner with no
`size_gib`. A pinned model needs no hold; its space is already held.

A second request for the same model, while it is still loading,
joins that hold rather than adding one: the backend loads the model
once, so its size counts once. The hold stays until the last request
sharing it has let go
([How long a load is counted](#how-long-a-load-is-counted)). A load
can still be counted twice for a while, when requests for it arrive
together or under two names ([Limits](#limits)).

A hold can end while the backend is being asked what it has loaded.
The answer may then be from before the model was listed, and the
model would count nowhere. The broker notes how many holds have
ended before each read and, when the count moved during it, reads
again before deciding. After three such reads in a row the answer is
treated as unknown for that poll, which makes the job or load wait.

### How long a load is counted

**A hold lasts as long as its request waits on the load.** It has no
time limit. A request lets go of its hold when:

- the first byte of the response arrives, however long the response
  then runs. A reply that streams for an hour holds nothing after its
  first byte.
- the backend answers with an error, or cannot be reached
- the client leaves before the backend has answered. On the chat
  route that ends Saxby's call to the backend, and the hold with it.
  On the catch-all paths Saxby's call goes on until the backend
  answers, and the hold goes on with it.

A request can wait a long time for its first byte. On the reference
machine, 164 requests for one model each waited more than 10 minutes
for theirs, the longest for 2.8 hours. The load a hold stands for is
still coming for all of that time.

Through v0.9.10 a hold was dropped once it was 10 minutes old,
whether or not its request still waited. After that the model's space
read as free until the backend listed it, so a job could have been
admitted into memory a load was about to take. In six weeks on the
reference machine that happened 18 times, each time with 1 to 27
requests still waiting on the hold. No job asked for memory in those
windows, so no job was let in.

**A backend that never answers keeps its hold until a restart.**
Saxby sets no time limit on its call to the backend, and on the
catch-all paths that call outlives the client. So when the backend
takes such a request and then hangs, the hold stays for good, even
after the client has left, and jobs that need its room are refused.
Through v0.9.10 the hold was dropped after 10 minutes. It is
kept now because Saxby cannot tell a backend that hangs from one that
is slow, and a load that may still come is not free memory. The way
out is to restart the backend: that ends the call, and the hold with
it. Restarting saxbyd works too, since it empties the ledger, and each
running job then registers again
([Reservations end with their process](#reservations-end-with-their-process)).
`GET /saxby/v1/reservations` lists the hold under `holds`, with its
model and the time it was opened. On the chat route the hold goes when
the client leaves.

**The backend's list decides whether a hold counts.** While the
backend lists the model, it counts as loaded and the hold adds
nothing. If the backend drops the model while a request still waits
on it, the hold is what counts it until it is listed again.

**A shared hold counts at the largest size of its requests.** Each
request that joins is sized as if it had opened the hold itself. If
more is known by then, such as a larger load that was measured or a
`size_gib` that a saved config raised, the hold counts at the larger
size from then on. If the joining request's model has no known size,
the hold's size is unknown from then on, which refuses every job. The
largest size any of its requests did know still counts beside the
unknown, because a pinned model's load is judged by what is known
([Model loads](#model-loads)). So a hold never counts less because of
a later request.

**While a job holds memory, a request joins a hold with no check only
in the hold's first 10 minutes.** After that it is checked against the
budget like a first request for the model, and it waits, or gets the
503, when the model does not fit. The model's own hold is left out of
that one sum, since it is the same load and not a second one. When
the model fits, the request joins the hold, and the `memory_events`
row says whose hold it is. That is the check such a request met
through v0.9.10, when a hold that old was gone. With no job held,
nothing is checked, as always.

**A load on its way is never counted for less than it was through
v0.9.10, except in one race.** Two requests for one model arrive
together while a job holds memory, and the model's hold is past its
10th minute. v0.9.10 had dropped that hold, so each request could open
a new one, and the one load was counted twice until those were about
10 minutes old. In that time it could refuse the second request, or a
job, for room the second count took. Now both requests join the hold
that is there. The load counts once, at its full size, and the second
request and the job can be let in.

That is about what a load counts for, not about which jobs get in. A
hold that lasts longer can refuse a job that used to be let in, and a
smaller job that asks next may then fit where it did not before.

**A load held twice counts once after 10 minutes.** Requests for one
model that reach the check together, while a job holds memory, are
each judged before any of them has a hold. If there is room, each
opens one, and the one load counts once per hold. When such a hold is
10 minutes old, the next sweep moves its requests into another hold
for the model. Through v0.9.10 the double count ended at the same age,
when the holds were dropped. Ending it sooner would let in jobs and
loads that were refused before.

**saxbyd sweeps for a hold that was left behind.** Every route frees
its hold itself. In case some path does not, each heartbeat interval
saxbyd looks for a hold that no request is waiting on. It drops a
hold only when both are true of every request sharing it:

- the request is over. saxbyd's HTTP server says when it is done
  with a request, however it ended.
- the request took its share of the hold at least 10 minutes ago, so
  no hold ends sooner than it did through v0.9.10.

One request that still waits keeps the hold for all of them. A drop
is logged as a `reap` ([The log](#the-log)) and should never happen:
it means a path forgot to free a hold. The holds in the ledger now,
each with the time it was opened, are in
`GET /saxby/v1/reservations`.

The decision-log row of a refused request has the outcome
`memory_refused`. Its `request_id` matches a row in `memory_events`
that says why. The row is written before the wait begins, so a
request that is still waiting when saxbyd stops has left an open row.
A request the gate refuses, or one that never gets past it, was never
rewritten, and its row says nothing was added to it
([Routing](routing.md#in-the-decision-log)).

## Reservations end with their process

A reservation lists two processes: the `saxby reserve` wrapper and
the job it started. Every heartbeat interval, saxbyd asks whether
each is still alive, with `kill -0`. When both have exited, the
reservation is dropped and the drop is logged as a reap. A crashed
job cannot leak its memory.

If the wrapper is killed with `SIGKILL`, its job keeps running, and
so does the reservation, until the job exits too.

`kill -0` only answers for processes of the user saxbyd runs as. A
reservation for any other process, such as pid 1, is refused.

If saxbyd restarts, it forgets every reservation. Each running
wrapper finds out on its next check-in and registers again with the
same id, without a budget check, since its job already holds the
memory. The log row shows the budget anyway, and says if it is over.

If saxbyd cannot check processes at all, it keeps every reservation
and warns once. Dropping one whose job still holds memory is the
unsafe direction.

## The cap inside a job

On macOS, `saxby reserve` sets two variables in the job's
environment:

```
PYTORCH_MPS_HIGH_WATERMARK_RATIO=0.125000
PYTORCH_MPS_LOW_WATERMARK_RATIO=0.102941
```

That is a 12 GiB reservation under a 96 GiB ceiling. PyTorch's GPU
allocator then stops at 12 GiB with an out-of-memory error. Its
default ratio, 1.7, is no limit on unified memory.

Both are set because of two traps in PyTorch's allocator:

- **A ratio of 0 turns the cap off.** A reservation too small to show
  as a ratio is refused instead of sent as 0.
- **The low watermark may not be above the high one.** The low one
  defaults to 1.4. Setting only the high one below 1.4 makes PyTorch
  fail at startup. The low one is set at PyTorch's own 1.4 : 1.7
  proportion.

Ratios round down, so the cap never lands above the reservation.

**The cap is set only when the ceiling was measured.** PyTorch's
ratio is a ratio of Metal's own number, which `iogpu.wired_limit_mb`
equals when it is set. When it is 0, the macOS default, the broker's
ceiling comes from `memory.ceiling_gib`, which may sit anywhere
relative to Metal's default, and a ratio of it would land the cap
above or below the reservation by the same error. `saxby reserve`
then says the cap was not set and why; the reservation still stands.
Set the ceiling with `saxby vram-guard-mac` to get the cap.

**MLX jobs cap themselves.** MLX reads no environment variable for
its memory limit. Its Metal allocator picks a default at startup,
1.5 times Metal's recommended working set, and only a call changes it
(`mlx/backend/metal/allocator.cpp`, checked at v0.32.4). So on every
platform `saxby reserve` puts the reservation in the job's
environment, in whole bytes:

```
SAXBY_RESERVED_BYTES=12884901888
```

An MLX script reads it and sets the limit before it allocates:

```python
import os
import mlx.core as mx

reserved = os.environ.get("SAXBY_RESERVED_BYTES")

if reserved:
    mx.set_memory_limit(int(reserved))
```

`mx.set_memory_limit` is the current name; `mx.metal.set_memory_limit`
is deprecated and prints a warning. MLX's limit is softer than
PyTorch's. When active memory is over it, `mx.eval` waits for the
work already in flight to finish before it goes on, so freed buffers
come back sooner; an allocation fails only once RAM and swap are
gone. A job whose live arrays need more than the limit still grows
past it, so size the reservation to the job's peak, as with PyTorch.

Two other MLX calls are not caps. `mx.set_cache_limit` bounds the
pool of freed buffers MLX keeps for reuse; mflux's `--low-ram` and
`--mlx-cache-limit-gb` set that one, for `mflux-generate` and
`mflux-upscale-seedvr2` alike. `mx.set_wired_limit` says how much to
keep resident, and mlx-lm sets it to Metal's recommended working set.
Neither stops a job from growing. `saxby reserve` cannot make the
call for a job: the limit lives inside the process, and mflux and
mlx-lm take no flag for it. The ledger counts an MLX job either way,
so it cannot start beside models it would not fit with.

## When saxbyd cannot be asked

The broker fails closed. `saxby reserve` refuses to run the job, and
exits 69, when:

- saxbyd does not answer on the instance's port
- the instance has no config, so there is no port to ask
- saxbyd answers but has no broker (a saxbyd older than the CLI)

`--no-broker` runs the job anyway. It prints a warning and still sets
the PyTorch cap if it can measure the ceiling itself, or on Linux the
RAM cap if it reads a shared-memory chip itself. The job is invisible
to saxbyd: model loads will not wait for it.

If saxbyd restarts while a job runs, the wrapper registers the job
again on its next heartbeat. Should saxbyd refuse that, the wrapper
says so once, and the job runs on uncounted; saxbyd is not asked
again.

## Config

```jsonc
"memory": {
    "margin_gib": 8,
    "wait_timeout_s": 120,
    "heartbeat_interval_s": 10
}
```

The whole section is optional. The broker is always on.

| Field                  | Default | Meaning                                              |
| ---------------------- | ------- | ---------------------------------------------------- |
| `margin_gib`           | `8`     | Kept free beyond every model and job                 |
| `wait_timeout_s`       | `120`   | How long a job or model load waits for room          |
| `heartbeat_interval_s` | `10`    | How often wrappers check in and dead jobs are reaped |
| `ceiling_gib`          | none    | The ceiling when unmeasured; on Linux, a lower one   |

**The margin** is room for what the budget cannot see: memory the
kernel wires for itself, and a model whose real size has drifted from
its last report. Every log row stores the wired memory the system
observed beside the budget, so the margin can be tuned against
evidence later.

A margin at or above the ceiling leaves no room for any job. The
default of 8 is sized for a large machine and does that to a GPU of
8 GiB or less. saxbyd warns about it when it starts, and every
refusal names the same setting:

```
⚠️  Jobs will be refused until this is fixed: memory.margin_gib (8.0 GiB) is at or above the memory ceiling (4.0 GiB), which leaves no room for any job; set memory.margin_gib below the ceiling
```

Saxby does not shrink the default for a small GPU. How much to hold
back depends on what else uses that GPU, which Saxby cannot see.

**The wait** is long enough for a short job ahead to finish. It
applies to model loads too, so a client waits this long before it
gets a 503.

**The heartbeat** sets how long a dead job's memory stays held: at
most one interval.

**`ceiling_gib`** fills in when the probe cannot measure the ceiling.
Set it to the GPU's real maximum; a guess that is too high lets the
broker overfill the GPU. It is checked like a measured ceiling. Above
65,536 GiB it is not used, and while nothing else gives a ceiling,
every job is refused ([The budget](#the-budget)).

**It does not stand in for a number the probe got wrong, on any
platform.** It is for a machine that cannot measure. A probe that
hands over a broken number, such as one that is infinite or below 0,
is a fault to fix, not a gap to fill, so every job is refused. On
Linux the smaller of the two counts, as the next part says, and a
broken number is left out of that too: `ceiling_gib` is less than
infinity, and it still does not count. The Linux probes check their
own readings first. A card that reports `[N/A]`, or more than 1 TiB,
is reported as having no ceiling at all, and for that `ceiling_gib`
does stand in ([Platforms](#platforms)).

**On Linux it can also lower a ceiling that was measured.** When both
are known, the smaller one counts. So the config can bring a ceiling
down, and can never raise one. The boot line names both numbers when
they differ:

```
🧮 Memory broker: ceiling 3.0 GiB (memory.ceiling_gib at 3.0 GiB, below the 4.0 GiB from nvidia-smi memory.total), margin 0.5 GiB
🧮 Memory broker: ceiling 4.0 GiB (nvidia-smi memory.total; memory.ceiling_gib is 24.0 GiB, and the config can only lower a measured ceiling), margin 0.5 GiB
```

The second line is what a machine sees if it set `ceiling_gib` before
Saxby could read its card, and set it higher than the card. The
card's own size counts from then on.

**When a reading looks and gives no ceiling, `ceiling_gib` stands in
for it.** That was always so, and it is the one case where the
config's number counts with no measurement taken beside it. On Linux
Saxby holds it down with the last total it measured. Once a card has
been read, a later reading that fails counts the smaller of that
total and `ceiling_gib`:

```
nvidia-smi memory.total as last read, 4.0 GiB, because /usr/bin/nvidia-smi gave no answer in 5 s, tried twice; memory.ceiling_gib is 24.0 GiB, and the config can only lower a measured ceiling
```

That kept total is never the ceiling by itself. With no
`ceiling_gib`, a reading that fails is refused, whatever was read
before. Because it only ever lowers what the config would give, one
that has gone out of date cannot let in more. It is dropped by the
next reading that measures, and when saxbyd stops. If the machine
changes so that no reading measures any more, as when a second card
is added, the config stays held to the old total until saxbyd
restarts.

**A reading that could not be made is never filled.** While an
`nvidia-smi` is stuck, Saxby starts no other and does not look at the
card. `ceiling_gib` does not stand in then, with a kept total or
without one, and jobs are refused until that program is gone or
saxbyd restarts. While a job holds memory, so is a request that has
to load a model that is not pinned: it gets a 503 at once. The card
may not be the one that was read before, and only a look can say.

That leaves two cases where a `ceiling_gib` set above what the GPU
holds counts for more than the GPU has. Both need a reading that
looked and failed:

1. **No reading has measured since saxbyd started.** There is no
   total to hold the config down, so it counts as set.
2. **The card was changed for a smaller one while saxbyd ran.** The
   kept total is the old card's, so it holds the config down only to
   that. A total that is too high holds nothing down.

Both end at the next reading that measures. They are why
`ceiling_gib` should never be above what the GPU holds.

**On macOS a measured ceiling still wins**, and `ceiling_gib` only
fills a gap. PyTorch's cap is a ratio of the measured number
([The cap inside a job](#the-cap-inside-a-job)), so a ceiling lowered
in the config would turn that cap off. Lower it with
`saxby vram-guard-mac`, which changes the number macOS reports.

## The API

All under `/saxby/v1/reservations`, behind the same guard as every
route: local, non-browser clients only. Sizes are whole bytes.

`POST /saxby/v1/reservations` asks for memory. The request stays open
while saxbyd waits.

```json
{ "gib": 12, "pid": 4242, "label": "upscayl-bin", "timeout_s": 120 }
```

201, admitted:

```json
{
    "reservation": {
        "id": "0b6c1a6e-8f8e-4c55-9d1a-2f4f6f0e9a11",
        "bytes": 12884901888,
        "label": "upscayl-bin",
        "pid": 4242,
        "child_pid": null,
        "created_at": "2026-10-28T00:21:03.512Z",
        "last_heartbeat_at": "2026-10-28T00:21:03.512Z"
    },
    "heartbeat_interval_s": 10,
    "ceiling_bytes": 103079215104,
    "ceiling_source": "iogpu.wired_limit_mb",
    "waited_ms": 0
}
```

`ceiling_source` says where the ceiling came from; the PyTorch cap
is set only when it is `iogpu.wired_limit_mb`, and the RAM cap on
Linux only when it names a shared-memory chip's GTT.

503, refused, with `error.code` `memory_unavailable` and the whole
`budget`. 400 for a bad body or a pid that is not this user's.

A wrapper registering again after a restart sends the same body plus
`"id"`, `"child_pid"` and `"reregister": true`.

`POST /saxby/v1/reservations/:id/heartbeat` with
`{ "child_pid": 4243 }` checks in. 404 with `reservation_unknown`
means saxbyd restarted.

`DELETE /saxby/v1/reservations/:id` releases.

`GET /saxby/v1/reservations` returns `budget`, `reservations`,
`holds` and `needs_size_gib`.

Each model in the budget's `pinned` and `loaded` lists carries the
`runner` the backend names for it, and its `bytes` are `null` when
its size is unknown; `unknowns` then says why. Such a model also
carries `alias` when the config gives a `size_gib` to the same name
in another case: the config's spelling. `needs_size_gib` names
each catalog model and the active embedder that is on the MLX runner
with no `size_gib`. `pinned` and `loaded` say whether one is refusing
jobs now:

```json
{
    "model": "qwen3.8:27b",
    "runner": "mlx",
    "pinned": false,
    "loaded": false,
    "reason": "'qwen3.8:27b' is on Ollama's MLX runner and has no size_gib: what Ollama reports for that runner may be only what it holds so far; give it size_gib in the config, sized at the context length it is loaded with"
}
```

## The log

Every wait, admission, refusal, release and reap is a row in the
`memory_events` table of the instance's decision log. Each row holds
the budget it was judged by, term by term, plus the wired memory the
system observed at that moment. Only a command's name is stored,
never its arguments. Each row also names the release that wrote it,
in `saxby_version`, as `decision_log` rows do
([Routing](routing.md#which-release-wrote-a-row)).

Logging is best-effort, like the rest of the decision log. A failed
write changes no decision.

The `v_memory_events` view shows the rows in GiB, newest first:

```bash
sqlite3 -header -column ~/.config/saxby/decision-log.db \
    "SELECT at, subject, event, what, gib, free_gib, reason
     FROM v_memory_events LIMIT 20;"
```

`subject` is `job` or `load`. `event` is one of `wait`, `admit`,
`refuse`, `abandon` (the client left while waiting), `reregister`,
`release` and `reap`.

`wait_ms` runs from the request to the decision, including the time
to read the probe and the backend. On an M5 Max that is about 50 ms,
so an admission with no wait still shows a small number.

A `reap` row for a load is a hold that was left behind: every request
sharing it had ended without freeing it
([How long a load is counted](#how-long-a-load-is-counted)). Its
`request_id` is the oldest of those requests. Rows written through
v0.9.10 mean something else. Their reason is "the load hold outlived
600 s without being released", and each was written when a hold
turned 10 minutes old, whether or not a request still waited on it.
The row does not say which. On the reference machine a request still
waited at every one of the 18, but a hold that a path forgot to free
would have left the same row. Such a row names the request that opened
the hold, which may have been answered long before, when other
requests had joined the hold since.

Chat requests that were refused, with their reasons:

```bash
sqlite3 -header -column ~/.config/saxby/decision-log.db \
    "SELECT d.received_at, d.requested_model, m.reason
     FROM decision_log d JOIN memory_events m USING (request_id)
     WHERE d.outcome = 'memory_refused' AND m.event = 'refuse';"
```

A request id is `req_` and 16 hex characters, and it names one
request. Through v0.9.10 it had 4 characters, and ids repeated within
a log, so the join above can pair an old refusal with another
request's reason. Rows that old have no `saxby_version`. For them,
keep only an event from the time the request was open by adding one
line to the `WHERE`:

```sql
AND m.at BETWEEN d.received_at AND d.completed_at
```

## Platforms

Each platform's code sits behind a small adapter, like the service
and backend adapters.

**macOS on Apple Silicon** is complete. The ceiling is
`iogpu.wired_limit_mb`, which `saxby vram-guard-mac` sets. When it is
0, macOS uses its own default, and only Metal reports that. Ollama
logs it but has no API for it, so the broker calls the ceiling
unknown and uses `memory.ceiling_gib`; the boot line says so, and
the PyTorch cap is then not set (see [The cap inside a job](#the-cap-inside-a-job)). Usage is wired pages from `vm_stat`.

On macOS, saxbyd may start exactly three programs, by absolute path,
for this: `/bin/kill`, `/usr/sbin/sysctl` and `/usr/bin/vm_stat`. It
may start nothing else there.

**Linux is built, and has not run on real hardware.** Everything in
this part was written from documentation and tested on a Mac against
made-up readings. No NVIDIA card, no AMD chip and no `systemd-run`
has been part of a test, and neither has `kill -0` on Linux
([#36](https://github.com/saxby-tools/saxby/issues/36)). Until that
run, take what Saxby reports on Linux as unchecked.

When saxbyd starts, it looks at the machine once and picks what to
read. A driver that loads later is read only after a restart. In
between, Saxby does not keep a reading from the wrong device. Once
the NVIDIA driver is loaded, a ceiling that came from an AMD device
turns unknown, and the reason says to restart saxbyd. A machine that
had neither says the same.

| The machine has                                        | The ceiling                           | Read from             |
| ------------------------------------------------------ | ------------------------------------- | --------------------- |
| The NVIDIA driver and one card                         | The card's total memory               | `nvidia-smi`          |
| One AMD card, on the `amdgpu` driver                   | Its VRAM                              | `mem_info_vram_total` |
| One AMD shared-memory chip, such as Strix Halo         | Its GTT size, if no more than the RAM | `mem_info_gtt_total`  |
| More than one NVIDIA card, or more than one AMD device | Unknown                               | —                     |
| Anything else                                          | Unknown                               | —                     |

**An unknown ceiling means every job is refused until you set
`memory.ceiling_gib`.** The boot line and every refusal say why it is
unknown. Two kinds can end without it. A reading that failed this
once is read again at the next job, and its message says to try
again, and to set `memory.ceiling_gib` if it keeps failing. A reading
blocked by a stuck `nvidia-smi` is read again once that program is
gone ([The budget](#the-budget)).

**`memory.ceiling_gib` can lower a measured ceiling on Linux, and
never raises one.** When a reading looks and gives no ceiling, it
stands in, held to the last total that was measured. When a reading
could not be made, nothing stands in ([Config](#config)).

**NVIDIA** is checked first, and only when `/proc/driver/nvidia`
exists, so a machine without the driver never starts `nvidia-smi`.
saxbyd runs `/usr/bin/nvidia-smi` and reads each card's total and
used memory. It runs that path and no other. If your system keeps
`nvidia-smi` somewhere else, the ceiling is unknown and the reason
names the path. A driver that is not loaded, a card that reports
`[N/A]` and an `nvidia-smi` that gives no answer in five seconds are
unknowns too, never zero. So is a total too large to be a card: more
than 1 TiB, or a number too long to be held exactly, which is what a
driver's mistake looks like. The total includes what the driver keeps
for itself, so the margin has to cover that.

**A slow or failed `nvidia-smi` is run a second time, and is
stopped, not left to pile up.** A card woken from sleep may need
longer than five seconds once, so one failure is not the end of a
reading. Whether the second run then answers has not been measured
yet. Two failures in a row are the end, and the reason then says
"tried twice". A total from an earlier reading is never the ceiling
by itself; Saxby keeps the last one only to hold `memory.ceiling_gib`
down when a later reading fails ([Config](#config)).

An `nvidia-smi` out of time is sent `SIGTERM`, then `SIGKILL` a
second later. saxbyd runs one at a time: readings that overlap share
it. A program stuck inside the driver can outlive `SIGKILL`. While it
does, saxbyd starts no other and says so in the reason, the card is
not read, and every job is refused, with `memory.ceiling_gib` set or
not. While a job holds memory, a request that has to load a model
that is not pinned is refused too, with a 503 at once. So a card that
has dropped off the bus costs one stuck process, not one per job. At
worst a reading takes about 14 seconds to give up, and saxbyd's start
waits for the first one.

**AMD** is read when there is no NVIDIA driver and a device under
`/sys/class/drm` has AMD's vendor id. Saxby reads the `amdgpu`
driver's `mem_info_*` files, so saxbyd starts no program for it. A
GPU card's ceiling is its VRAM. On a shared-memory chip the VRAM
figure is a small carve-out, and the GPU's real share is its GTT
size, which kernel parameters set at boot, so the ceiling is the GTT.
An AMD device on another driver has none of those files, so its
ceiling is unknown and the reason names the missing file. **This
probe has never run on AMD hardware**; it follows the kernel's
description of those files.

Some readings are refused as unknown, because a ceiling read too high
is wrong with nothing to say so:

- A VRAM total of 0. A zero does not say whether the device is a card
  or a chip. Set `memory.ceiling_gib` there.
- A card's VRAM of more than 1 TiB, or any number too long to be held
  exactly.
- A chip's GTT that is more than the machine's own RAM, `MemTotal` in
  `/proc/meminfo`. GTT is system RAM, so a figure above the RAM is a
  limit, not memory the GPU could hold. If `MemTotal` cannot be read,
  the GTT cannot be checked and is not used.
- A card whose vendor cannot be read. It might be a second AMD
  device.

**A GTT limit set above the machine's RAM reads as unknown.** Of the
four, this is the one a real machine is most likely to meet. The
usual cause is a kernel parameter, `ttm.pages_limit` or
`amdgpu.gttsize`, set to the size on the box: 128 GiB on a machine
sold as 128 GB, where Linux counts a little less as RAM. On some
kernels the file then shows the limit as it was set, and Saxby
refuses it. On others the driver holds a chip's GTT to the RAM, and
the reading is used. The refusal gives both sizes. If you get it, set
`memory.ceiling_gib`, or set the limit at or under `MemTotal`.

The files do not say which kind a device is, so Saxby goes by size: a
device with less than 1 GiB of VRAM is read as a shared-memory chip.
That gets two cases wrong:

- A chip whose firmware sets aside 1 GiB or more is read as a card,
  and its ceiling is that carve-out: too low, never too high.
  `memory.ceiling_gib` cannot raise it, because the config can only
  lower a measured ceiling. A smaller carve-out in the firmware's
  settings can. Its usage in the log is low as well: only what sits
  in the carve-out is counted, and what the chip holds in GTT is left
  out. `saxby reserve` takes it for a card too, and sets no RAM cap.
- A card with less than 1 GiB of VRAM would be read as a chip, and
  its ceiling would be too high. Set `memory.ceiling_gib` to the
  card's size to lower it.

**More than one card is an unknown.** The broker keeps one budget.
The cards' sum is too much for a job that uses one card, and one
card's size is too little for a backend that spreads a model across
them, so Saxby reports neither and lists each card's size in the
reason. Set `memory.ceiling_gib` to one card's size, the smaller if
they differ, unless every job and model you run can use all of them.
On a machine with an NVIDIA card and an AMD device, only the NVIDIA
card is read.

**With neither**, such as an Intel chip or no GPU, the probe reads
`/proc/meminfo` for usage and reports no ceiling. If Saxby cannot
read `/proc` or `/sys` at all, as in some containers, the reason says
it could not look, not that there is no GPU.

**Lower the margin for a card.** `memory.margin_gib` defaults to 8,
sized for a large machine. A card of 8 GiB or less has no room left
under it, and every job is refused as one that can never fit. saxbyd
warns about that when it starts, and each refusal names the setting
([Config](#config)). Set it to what else holds memory on the card:
the driver, the desktop, a browser. The budget cannot see those, and
the `used_gib` column in [the log](#the-log) shows what the card held
at each decision.

Usage, logged beside every decision, is the card's used memory with
NVIDIA, VRAM used with an AMD card, and VRAM plus GTT used with a
shared-memory chip. With more than one card it is their sum.

On Linux, saxbyd may start two programs, by absolute path:
`/usr/bin/kill` and `/usr/bin/nvidia-smi`. It may start nothing else
there.

### The cap on Linux

**Nothing caps what a job holds on a GPU card on Linux.** The ledger
keeps the reservation: it decides whether the job may start. Once the
job runs, Saxby does not stop it from growing on the card. The job is
handed its size in `SAXBY_RESERVED_BYTES`, in whole bytes, and a job
that can cap itself should use it
([The cap inside a job](#the-cap-inside-a-job)).

On a machine with a card, `saxby reserve` says so in one line and
runs the job as it is:

```
⚠️  saxby reserve: systemd-run RAM cap not set: the ceiling came from nvidia-smi memory.total, and the RAM cap is set only when the ceiling was read from a shared-memory chip, where GPU memory is system RAM; nothing caps what the job holds on a GPU card.
```

**Only a shared-memory chip gets a cap, and it is a cap on system
RAM.** There `saxby reserve` starts the job like this:

```
/usr/bin/systemd-run --user --scope --property=MemoryMax=<bytes> --property=MemorySwapMax=0 -- <command>
```

`MemoryMax` is a cgroup limit on system RAM, set to the reservation's
size in bytes. That size is a number you chose for GPU memory. On a
chip such as Strix Halo, GPU memory is system RAM, so it is the right
number. On a machine with a card it is the wrong one. A job that
reserves 3 GiB on a 4 GiB card can hold more than 3 GiB of RAM while
doing nothing wrong, and the cap would slow it or stop it. It would
also cap nothing on the card, whose memory is not counted against the
job's cgroup. So Saxby sets no RAM cap there. An earlier draft set it
on every Linux machine; this was changed on Dec. 25, 2026, before any
release.

Saxby knows the machine by where the ceiling came from. The cap is
set when the ceiling was read from a chip's GTT, and stays set when
`memory.ceiling_gib` lowers that ceiling. It is not set when the
ceiling came from the config alone, as for a chip whose GTT limit is
above the machine's RAM: nothing was read from the chip then. To get
the cap on such a chip, set the GTT limit at or under `MemTotal`, so
that Saxby reads the ceiling from the chip.

Even on a chip, do not rely on the cap for GPU memory. Whether a
chip's GPU memory is counted against the job's cgroup depends on the
kernel and the driver, and this has not been checked on a real chip.
What the cap does hold is the job's own RAM.

**`MemorySwapMax=0` keeps the cap from being dodged through swap.**
With `MemoryMax` alone and swap on, the kernel moves a job at its cap
out to swap, and the job slows down and keeps growing there. With no
swap allowed, a job at its cap is stopped by the kernel's
out-of-memory killer. A job that would have got by on a little swap
is stopped too.

The cap is set only when all of these hold. Otherwise
`saxby reserve` says which one failed and runs the job without the
cap, still under its reservation:

- The ceiling was read from a shared-memory chip, as above.
- `/usr/bin/systemd-run` exists.
- A systemd user manager is running: `XDG_RUNTIME_DIR` is set and
  holds the manager's socket.
- The memory controller is handed to that manager, which needs the
  unified (v2) cgroup hierarchy. Without it systemd would make the
  scope and the kernel would enforce nothing. This must list
  `memory`:

```bash
cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers
```

With `--scope`, `systemd-run` does not start the job as a child. It
becomes the job. So the process `saxby reserve` holds, and saxbyd
checks with `kill -0`, is the job itself, and its exit code and
signals pass straight through, as on macOS. Where the cap is set,
four things differ:

- A command that cannot be started is reported by `systemd-run` with
  its own exit code, not 127.
- `systemd-run` itself can fail after the checks above pass, when the
  user manager will not make the scope. The job then never runs, and
  `saxby reserve` exits with `systemd-run`'s code, which reads as the
  job's own. Only `systemd-run`'s message on stderr tells them apart.
- `systemd-run` prints the scope's name before the job starts.
- The scope belongs to your systemd user manager, which stops when
  you log out of your last session. A job still running then is
  stopped with it, unless lingering is on for your user
  (`loginctl enable-linger`), as for [the service](services.md).

There is no MLX cap to build: MLX takes its limit from a call, not
the environment, so an MLX job sets it from `SAXBY_RESERVED_BYTES`
(see [The cap inside a job](#the-cap-inside-a-job)).

## Limits

- **Clients that call Ollama directly cannot be gated.** A client
  pointed at Ollama's own port, such as OpenClaw's memory search,
  never passes through Saxby, so it can still load a model while a
  job runs. Its models do count as loaded once they are. Point every
  client at Saxby, which gates its own routes and the inference paths
  it forwards ([Which paths are gated](#which-paths-are-gated)).
- **MLX jobs cap themselves, or not at all.** `saxby reserve` hands
  them the size in `SAXBY_RESERVED_BYTES`; the call is the job's, and
  mflux and mlx-lm do not make it. The call has not yet been run
  under a reservation with a small cap.
  [Issue #34](https://github.com/saxby-tools/saxby/issues/34).
- **An MLX model's size is yours to set, and Saxby cannot check it.**
  A model on Ollama's MLX runner counts only once it has a
  `size_gib`, and then at the larger of that and Ollama's number
  ([The budget](#the-budget)). A `size_gib` that is too low, such as
  the weights alone, still lets a job into memory the model will grow
  into, and nothing measures what the runner grows to: stock Ollama
  reports its last reading, and the wired-memory probe does not see
  MLX's pageable memory. Saxby asks for `size_gib` even on a build of
  Ollama that books a prediction, because `/api/ps` does not say
  which kind of number it reports. The check is not made at all on a
  backend that does not name the runner, such as Ollama before
  v0.40.0.
  [Issue #102](https://github.com/saxby-tools/saxby/issues/102).
- **A model outside the config has nowhere to carry a `size_gib`.**
  Jobs are refused while one is loaded on the MLX runner, until it
  unloads or is given a size. For a chat model that is a catalog
  entry. For an embedder, which never goes in the catalog, it is a
  semantic profile, and not only the active one: any profile's
  `size_gib` counts while its model is loaded. Before the model
  loads, a profile that is not active sizes nothing. A load of its
  model through Saxby is then judged by the catalog alone, so on the
  MLX runner it waits while a job holds memory. The reason says the
  profile's `size_gib` counts only once the model is loaded.
- **Saxby's own call to the embedder is not checked or counted.**
  Tier 3 calls the active embedder straight at the backend: when
  saxbyd starts, when a saved config changes the exemplars or the
  embedder, and for each routed request that reaches Tier 3. That
  call does not pass the load gate and takes no hold, job or no job.
  The embedder is pinned, so while its size is known and the budget
  is not over, its space is held and the load fits. With no known
  size nothing is held for it: no `size_gib` on its profile and never
  seen loaded whole, or on the MLX runner with no `size_gib`. No new
  job is admitted then, but a job that is already running, one that
  registered again after a restart or one admitted before a reload
  changed the embedder, has the embedder load beside it with nothing
  checked. The same goes for an embedder of known size while the
  budget is over ([Model loads](#model-loads)): a request that names
  it waits, and Saxby's own call does not. Give the active profile a
  `size_gib`.
- **One load can be counted twice.** There are two ways. Both can
  refuse work that would fit, and neither lets in work that does not:
  - Requests for one model that arrive together while a job holds
    memory can each open a hold. That lasts until the holds are 10
    minutes old
    ([How long a load is counted](#how-long-a-load-is-counted)).
  - A request holds a model under the name it used. When the backend
    lists the model under another name, or another request holds it
    under one, both are counted until the request has its first byte.
    There is no time limit. Two spellings are the next entry. Two tags
    of one stored model do it too: Ollama keeps track of what it has
    loaded by the model's file, so it loads such a model once. That is
    read from its source at v0.40.25, not watched.
- **Two spellings of one name are two models to the broker.** Ollama
  ignores case in a model's name. The broker does not, except to
  raise a size it already knows to the `size_gib` of another spelling
  ([The budget](#the-budget)). When the config spells a name in
  another case than `ollama list` shows:
  - A pinned model and its own loaded row are both counted.
  - A request under the config's spelling is checked as a new load
    while the model is already loaded.
  - A load forwarded under one spelling while the backend lists the
    model under the other is counted twice, as held and as loaded,
    until the request has its first byte. Through v0.9.10 that ended
    after 10 minutes at most.
  - A model on the MLX runner with a `size_gib` only under the other
    spelling stays unknown. The reason names that spelling.
  - A size the backend reported is kept under the backend's spelling
    and is not found for the config's. A model that is not loaded
    then counts at its `size_gib` alone, even where a larger load was
    measured, and with no `size_gib` its size is unknown.

  The first four err toward refusing. The last can count a model
  that is not loaded below what it measured at, as it did before.
  Treating the two spellings as one would fix all five. It would
  also let in jobs that are refused today, so it waits on a decision.
  Spell each name the way `ollama list` shows it.
- **A model unpinned while it loads is not counted until the backend
  lists it.** A request for a pinned model takes no hold, since its
  space is held already. If a saved config then unpins the model, or
  makes another embedder the active one, nothing counts that load, and
  a job can be let into its space. Unpin a model while it is loaded or
  idle, not while a request waits for it to load.
- **A load that finishes at the moment a job is decided can be
  missed.** The broker checks that no hold ended while it read the
  backend, and decides the job one step later. A first byte that lands
  in that step leaves the model counted nowhere for that one decision.
  It has been seen only in made-up traffic timed to hit it.
- **Waiters are not in line.** Each waiting job or load checks again
  once a second. A big job can be passed by smaller ones that fit
  sooner. [Issue #35](https://github.com/saxby-tools/saxby/issues/35).
- **Linux has not run on real hardware**, and nothing there caps
  what a job holds on a GPU card, as described under Platforms. A
  job on a card caps itself from `SAXBY_RESERVED_BYTES`, or not at
  all. [Issue #36](https://github.com/saxby-tools/saxby/issues/36).
- **Instances do not share a ledger.** Each instance's broker is its
  own, so a job reserved through the dev instance is invisible to the
  default instance's gate. Reserve through the instance your clients
  use. At boot, saxbyd names every other instance running on this
  machine, with its port, so the gap is seen rather than silent.
