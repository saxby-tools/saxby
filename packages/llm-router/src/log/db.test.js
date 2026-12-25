import { assertEquals, assertMatch, assertNotEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { openDecisionLog } from "./db.js";
import { MIGRATIONS } from "./schema.js";
import { resolvePipeline } from "../pipeline/resolve.js";
import packageConfig from "../../deno.json" with { type: "json" };

//  An in-memory database needs no file permission and leaves nothing
//  behind. The writer adds signal listeners for a clean shutdown, so
//  the resource sanitizer is off for these cases. The file-mode cases
//  use a temp folder, which is why `deno task test` may read and write.

const GIB = 2 ** 30;

function openLog() {
    return openDecisionLog(":memory:", { log_prompts: false });
}

function modeOf(path) {
    return Deno.statSync(path).mode & 0o777;
}

//  The least a routed request needs for record().
function entryFor(log, prompt) {
    return log.hashPrompt(prompt).then((promptHash) => ({
        requestId: "req_0001",
        receivedAt: "2026-10-28T00:00:00.000Z",
        client: { id: "curl", signature: "curl", userAgent: "curl/8.0" },
        requestedModel: "saxby",
        stream: true,
        decision: {
            tier: 2,
            route: "capability",
            model: "model-a",
            candidates: ["model-a"],
            scores: [],
            skipped: [],
            abstentions: [],
            exhausted: false,
        },
        intent: {
            override: null,
            tags: [],
            features: {},
            histogram: {},
            metrics: { estimatedTokens: 2, chars: 5, lines: 1, codeRatio: 0 },
        },
        prompt,
        promptHash,
        semantic: null,
    }));
}

//  A log as v0.9.6 left it: schema v4, one row with a plain hash.
function writeV4Log(path) {
    const db = new DatabaseSync(path);

    for (const migration of MIGRATIONS.slice(0, 4)) {
        db.exec(migration);
    }

    db.exec("PRAGMA user_version = 4");

    db.prepare(`
        INSERT INTO decision_log (
            log_id, request_id, received_at, client_id, client_signature,
            requested_model, tier, route, selected_model, tags, candidates,
            abstentions, exhausted, features, est_tokens, chars, lines,
            code_ratio, prompt_sha256
        ) VALUES (
            'old-1', 'req_0000', '2026-10-01T00:00:00.000Z', 'curl', 'curl',
            'saxby', '2', 'capability', 'model-a', '[]', '["model-a"]',
            '[]', 0, '{}', 2, 5, 1, 0.0, 'abc123'
        )
    `).run();

    db.close();
}

const BUDGET = {
    ceilingBytes: 96 * GIB,
    ceilingSource: "iogpu.wired_limit_mb",
    marginBytes: 8 * GIB,
    pinnedBytes: 31 * GIB,
    loadedBytes: 25 * GIB,
    reservedBytes: 0,
    freeBytes: 32 * GIB,
    usedBytes: 24 * GIB,
    usedSource: "vm_stat wired",
    pinned: [{ model: "gemma4:31b-128k", bytes: 26 * GIB, source: "loaded" }],
    loaded: [{ model: "qwen3.8:27b", bytes: 25 * GIB }],
    unknowns: [],
};

Deno.test({
    name: "log — a memory event lands with its budget",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.memory({
            at: "2026-10-27T23:00:00.000Z",
            subject: "job",
            event: "admit",
            reason: "1.0 GiB fits",
            reservationId: "res-1",
            label: "sleep",
            pid: 4242,
            bytes: GIB,
            waitMs: 0,
            budget: BUDGET,
        });

        log.flush();

        const row = log.db.prepare("SELECT * FROM memory_events").get();

        assertEquals(row.event, "admit");
        assertEquals(row.free_bytes, 32 * GIB);
        assertEquals(row.used_bytes, 24 * GIB);
        assertEquals(row.child_pid, null);
        assertEquals(JSON.parse(row.budget).pinned[0].source, "loaded");

        log.close();
    },
});

Deno.test({
    name: "log — an event with no budget leaves its terms empty",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.memory({
            at: "2026-10-27T23:00:00.000Z",
            subject: "job",
            event: "reap",
            reason: "no process left",
            reservationId: "res-1",
            pid: 4242,
            bytes: GIB,
        });

        log.flush();

        const row = log.db.prepare("SELECT * FROM memory_events").get();

        assertEquals(row.ceiling_bytes, null);
        assertEquals(row.budget, null);

        log.close();
    },
});

Deno.test({
    name: "log — the GiB view reads by eye",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.memory({
            at: "2026-10-27T23:00:00.000Z",
            subject: "load",
            event: "refuse",
            reason: "'voxtral:32k' needs 10.0 GiB",
            model: "voxtral:32k",
            requestId: "req_7f3a",
            bytes: 10 * GIB,
            budget: BUDGET,
        });

        log.flush();

        const row = log.db.prepare("SELECT * FROM v_memory_events").get();

        assertEquals(row.what, "voxtral:32k");
        assertEquals(row.gib, 10);
        assertEquals(row.free_gib, 32);

        log.close();
    },
});

Deno.test({
    name: "log — model sizes save and load back",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.saveModelSize("bge-m3:latest", GIB, "2026-10-27T23:00:00.000Z");
        log.saveModelSize("bge-m3:latest", 2 * GIB, "2026-10-27T23:05:00.000Z");
        log.flush();

        assertEquals(log.loadModelSizes(), [{
            model: "bge-m3:latest",
            bytes: 2 * GIB,
            measuredAt: "2026-10-27T23:05:00.000Z",
        }]);

        log.close();
    },
});

//  =====================================================================
//  The estimate view
//  =====================================================================
//  v_token_estimate sets Saxby's est_tokens beside the backend's
//  prompt_tokens (#46). The clients and sizes here are made up.

const SELECT_ESTIMATE = "SELECT * FROM v_token_estimate";

//  Records one request and closes it with the backend's count. With
//  no `actual`, the row closes the way one does when the backend sent
//  no usage. With no `signature`, the client's name is its signature,
//  as it is for a client `client_names` does not rename.
async function recordSized(log, sized) {
    const entry = await entryFor(log, "hello");

    entry.receivedAt = sized.receivedAt ?? "2026-11-20T00:00:00.000Z";
    entry.client = {
        id: sized.client,
        signature: sized.signature ?? sized.client,
        userAgent: null,
    };
    entry.decision.tier = sized.tier ?? 2;
    entry.decision.route = sized.route ?? entry.decision.route;
    entry.intent.metrics.estimatedTokens = sized.est;

    const logId = log.record(entry);

    log.complete(logId, {
        outcome: "completed",
        promptTokens: sized.actual,
    });
}

Deno.test({
    name: "log — the estimate view divides the estimate by the count",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        await recordSized(log, { client: "agent", est: 8000, actual: 20000 });
        await recordSized(log, { client: "agent", est: 12000, actual: 12000 });
        await recordSized(log, { client: "agent", est: 30000, actual: 60000 });
        await recordSized(log, { client: "chat", est: 330, actual: 300 });
        log.flush();

        assertEquals(log.db.prepare(SELECT_ESTIMATE).all(), [
            {
                month: "2026-11",
                client_id: "agent",
                client_signature: "agent",
                prompt_size: "10k-50k",
                requests: 2,
                avg_ratio: 0.7,
                min_ratio: 0.4,
                max_ratio: 1,
                under: 1,
                worst_gap: 12000,
            },
            {
                month: "2026-11",
                client_id: "agent",
                client_signature: "agent",
                prompt_size: "50k+",
                requests: 1,
                avg_ratio: 0.5,
                min_ratio: 0.5,
                max_ratio: 0.5,
                under: 1,
                worst_gap: 30000,
            },
            //  An estimate that ran over: nothing under, and a gap
            //  below zero.
            {
                month: "2026-11",
                client_id: "chat",
                client_signature: "chat",
                prompt_size: "<1k",
                requests: 1,
                avg_ratio: 1.1,
                min_ratio: 1.1,
                max_ratio: 1.1,
                under: 0,
                worst_gap: -30,
            },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — the estimate view skips rows with nothing to compare",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        //  bypass and raw rows are never estimated: est_tokens is 0
        //  there, whatever the backend counted.
        await recordSized(log, {
            client: "agent",
            tier: "bypass",
            est: 0,
            actual: 20000,
        });
        await recordSized(log, {
            client: "agent",
            tier: "raw",
            est: 0,
            actual: 20000,
        });

        //  A routed row the backend sent no count for.
        await recordSized(log, { client: "agent", est: 5000 });

        //  A count of zero is no count either, and nothing divides
        //  by it.
        await recordSized(log, { client: "agent", est: 5000, actual: 0 });

        await recordSized(log, { client: "agent", est: 5000, actual: 5000 });
        log.flush();

        const rows = log.db.prepare(SELECT_ESTIMATE).all();

        assertEquals(rows.length, 1);
        assertEquals(rows[0].requests, 1);
        assertEquals(rows[0].avg_ratio, 1);

        log.close();
    },
});

Deno.test({
    name: "log — the estimate view keeps one name's two signatures apart",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        //  `client_names` can give two signatures one name. They are
        //  still two programs, and what one sends says nothing about
        //  the other, so their ratios must not be averaged.
        await recordSized(log, {
            client: "agent",
            signature: "sdk-python",
            est: 5000,
            actual: 10000,
        });
        await recordSized(log, {
            client: "agent",
            signature: "sdk-js",
            est: 10000,
            actual: 10000,
        });
        log.flush();

        const rows = log.db.prepare(
            "SELECT client_id, client_signature, requests, avg_ratio " +
                "FROM v_token_estimate",
        ).all();

        assertEquals(rows, [
            {
                client_id: "agent",
                client_signature: "sdk-js",
                requests: 1,
                avg_ratio: 1,
            },
            {
                client_id: "agent",
                client_signature: "sdk-python",
                requests: 1,
                avg_ratio: 0.5,
            },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — the estimate view lists newest month, then small to large",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const november = "2026-11-30T23:59:59.999Z";
        const december = "2026-12-01T00:00:00.000Z";

        //  One on each side of every size boundary, written largest
        //  first so the order below is the view's and not arrival's.
        for (const actual of [50000, 49999, 10000, 9999, 1000, 999]) {
            await recordSized(log, {
                client: "agent",
                est: actual,
                actual,
                receivedAt: november,
            });
        }

        await recordSized(log, {
            client: "agent",
            est: 100,
            actual: 100,
            receivedAt: december,
        });
        log.flush();

        const rows = log.db.prepare(
            "SELECT month, prompt_size, requests FROM v_token_estimate",
        ).all();

        assertEquals(rows, [
            { month: "2026-12", prompt_size: "<1k", requests: 1 },
            { month: "2026-11", prompt_size: "<1k", requests: 1 },
            { month: "2026-11", prompt_size: "1k-10k", requests: 2 },
            { month: "2026-11", prompt_size: "10k-50k", requests: 2 },
            { month: "2026-11", prompt_size: "50k+", requests: 1 },
        ]);

        log.close();
    },
});

//  =====================================================================
//  The client mix
//  =====================================================================
//  bypass and raw rows are traffic, so v_client_mix counts them. They
//  are never estimated, so est_tokens is 0 there, and the average
//  estimate must not take those zeros for small prompts.

const SELECT_MIX = "SELECT client_id, requests, avg_est_tokens " +
    "FROM v_client_mix ORDER BY client_id";

Deno.test({
    name: "log — the client mix averages only the rows that were estimated",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        //  Two routed requests, and two that named their model.
        await recordSized(log, { client: "agent", est: 100 });
        await recordSized(log, { client: "agent", est: 300 });
        await recordSized(log, { client: "agent", tier: "bypass", est: 0 });
        await recordSized(log, { client: "agent", tier: "raw", est: 0 });

        //  A client that only ever names its model.
        await recordSized(log, { client: "direct", tier: "raw", est: 0 });
        log.flush();

        assertEquals(log.db.prepare(SELECT_MIX).all(), [
            { client_id: "agent", requests: 4, avg_est_tokens: 200 },

            //  Nothing was estimated, which is not an estimate of 0.
            { client_id: "direct", requests: 1, avg_est_tokens: null },
        ]);

        log.close();
    },
});

//  A body Saxby could not read has a row with tier 'refused' and
//  nothing measured. A refusal for size or for a missing capability
//  has the same tier and a real estimate. Only the first stays out of
//  the average, and it is told apart by its route.
Deno.test({
    name: "log — the client mix leaves out a body nobody could read",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const unread = { tier: "refused", est: 0 };

        await recordSized(log, { client: "agent", est: 100 });
        await recordSized(log, { client: "agent", est: 300 });

        await recordSized(log, {
            ...unread,
            client: "agent",
            route: "invalid:messages",
        });

        await recordSized(log, {
            ...unread,
            client: "agent",
            route: "invalid:json",
        });

        //  Too large for every model: refused, and estimated.
        await recordSized(log, {
            client: "agent",
            tier: "refused",
            route: "unmet:context",
            est: 800,
        });

        //  A client that only ever sends bodies nobody can read.
        await recordSized(log, {
            ...unread,
            client: "broken",
            route: "invalid:body",
        });

        log.flush();

        assertEquals(log.db.prepare(SELECT_MIX).all(), [
            { client_id: "agent", requests: 5, avg_est_tokens: 400 },
            { client_id: "broken", requests: 1, avg_est_tokens: null },
        ]);

        log.close();
    },
});

//  =====================================================================
//  Privacy
//  =====================================================================

Deno.test({
    name: "log — freed text is zeroed, not left in free pages",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        const row = log.db.prepare("PRAGMA secure_delete").get();

        assertEquals(row.secure_delete, 1);

        log.close();
    },
});

Deno.test({
    name: "log — the file and its folder become owner-only",
    sanitizeResources: false,
    fn: async () => {
        const dir = await Deno.makeTempDir();
        const path = join(dir, "decision-log.db");

        await Deno.chmod(dir, 0o755);

        const log = await openDecisionLog(path, { log_prompts: false });

        log.flush();

        assertEquals(modeOf(dir), 0o700);
        assertEquals(modeOf(path), 0o600);
        assertEquals(log.tightened.includes(dir), true);
        assertEquals(log.tightened.includes(path), true);

        //  WAL files take the main file's mode once it is set.
        for (const suffix of ["-wal", "-shm"]) {
            try {
                assertEquals(modeOf(`${path}${suffix}`), 0o600);
            } catch (err) {
                if (!(err instanceof Deno.errors.NotFound)) {
                    throw err;
                }
            }
        }

        log.close();

        //  A second open finds nothing to fix.
        const again = await openDecisionLog(path, { log_prompts: false });

        assertEquals(again.tightened, []);

        again.close();
        await Deno.remove(dir, { recursive: true });
    },
});

Deno.test({
    name: "log — setLogPrompts changes what the next row stores",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.record(await entryFor(log, "before"));
        log.setLogPrompts(true);
        log.record(await entryFor(log, "kept"));
        log.setLogPrompts(false);
        log.record(await entryFor(log, "after"));
        log.flush();

        //  Read back by hash: log ids do not sort by arrival.
        const find = log.db.prepare(
            "SELECT prompt FROM decision_log WHERE prompt_hash = ?",
        );

        const stored = [];

        for (const text of ["before", "kept", "after"]) {
            stored.push(find.get(await log.hashPrompt(text)).prompt);
        }

        assertEquals(stored, [null, "kept", null]);
    },
});

Deno.test({
    name: "log — the prompt hash is keyed and stamped with its scheme",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.record(await entryFor(log, "hello"));
        log.flush();

        const row = log.db.prepare(
            "SELECT prompt_hash, prompt_hash_scheme, prompt FROM decision_log",
        ).get();

        assertEquals(row.prompt_hash, await log.hashPrompt("hello"));
        assertEquals(row.prompt_hash_scheme, "hmac-sha256");
        assertEquals(row.prompt, null);

        log.close();
    },
});

Deno.test({
    name: "log — the key file is made once, owner-only, and reused",
    sanitizeResources: false,
    fn: async () => {
        const dir = await Deno.makeTempDir();
        const path = join(dir, "decision-log.db");
        const keyPath = join(dir, "prompt-hash.key");

        const first = await openDecisionLog(path, {}, keyPath);
        const hashA = await first.hashPrompt("hello");

        first.close();

        assertEquals(modeOf(keyPath), 0o600);
        assertEquals(
            /^[0-9a-f]{64}$/.test((await Deno.readTextFile(keyPath)).trim()),
            true,
        );

        const second = await openDecisionLog(path, {}, keyPath);

        assertEquals(await second.hashPrompt("hello"), hashA);

        second.close();

        //  No key path: a key for this process only.
        const ephemeral = await openLog();

        assertNotEquals(await ephemeral.hashPrompt("hello"), hashA);

        ephemeral.close();
        await Deno.remove(dir, { recursive: true });
    },
});

Deno.test({
    name: "log — rows from before the keyed hash keep their scheme",
    sanitizeResources: false,
    fn: async () => {
        const dir = await Deno.makeTempDir();
        const path = join(dir, "decision-log.db");

        writeV4Log(path);

        const log = await openDecisionLog(path, { log_prompts: false });

        assertEquals(log.migration.from, 4);
        assertEquals(log.migration.to, 10);

        const old = log.db.prepare(
            "SELECT prompt_hash, prompt_hash_scheme FROM decision_log",
        ).get();

        assertEquals(old.prompt_hash, "abc123");
        assertEquals(old.prompt_hash_scheme, "sha256");

        //  New rows land beside it under the new scheme.
        log.record(await entryFor(log, "hello"));
        log.flush();

        const schemes = log.db.prepare(
            "SELECT prompt_hash_scheme AS s FROM decision_log ORDER BY id",
        ).all().map((row) => row.s);

        assertEquals(schemes, ["sha256", "hmac-sha256"]);

        log.close();
        await Deno.remove(dir, { recursive: true });
    },
});

Deno.test({
    name: "log — fields Saxby added for a client land on the row",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const added = log.record(await entryFor(log, "hello"));

        log.record(await entryFor(log, "hello"));

        log.sent(added, {
            ...NOTHING_ADDED,
            clientDefaults: { reasoning_effort: "none" },
        });

        log.flush();

        const rows = log.db.prepare(
            "SELECT client_defaults AS d FROM decision_log ORDER BY id",
        ).all().map((row) => row.d);

        assertEquals(JSON.parse(rows[0]), { reasoning_effort: "none" });
        assertEquals(rows[1], null);

        log.close();
    },
});

//  =====================================================================
//  Client routes
//  =====================================================================
//  A client route's rows carry a tier and a route of their own, so the
//  funnel counts them apart from bypass rows and from the tiers, and
//  one WHERE finds everything a route decided, refusals included.
//
//  The decisions come from resolvePipeline, not from literals here.
//  The values under test are the ones the resolver writes, so this
//  fails if it ever writes another tier or route. Only the bypass row
//  is made by hand, in the shape the chat route gives it.

const ROUTED_CLIENT = {
    id: "grammar-check",
    signature: "grammar-check",
    userAgent: "GrammarCheck/2.1",
};

const OTHER_CLIENT = { id: "curl", signature: "curl", userAgent: "curl/8.0" };

//  `model-a` holds 8,192 tokens. `code-model` claims TAG_CODER, so
//  content routing sends code-shaped text there.
const ROUTE_CONFIG = {
    global_default_model: "model-a",
    catalog: {
        "model-a": { name: "model-a", max_context: 8192 },
        "code-model": {
            name: "code-model",
            max_context: 8192,
            capabilities: ["TAG_CODER"],
        },
    },
    personas: {},
    client_routes: { "grammar-check": "model-a" },
};

//  What extractIntent hands the resolver for code-shaped text of a
//  given size. The log reads its row's evidence from the same object.
function extractedOf(estimatedTokens) {
    return {
        override: null,
        tags: ["TAG_CODER"],
        cleanPrompt: "hello",
        promptIndex: 0,
        features: {},
        histogram: {},
        shape: {},
        metrics: { estimatedTokens, chars: 5, lines: 1, codeRatio: 0 },
    };
}

//  Resolves one request as `client` and records the decision as made.
async function recordResolved(log, client, estimatedTokens) {
    const extracted = extractedOf(estimatedTokens);

    const decision = await resolvePipeline(
        extracted,
        ROUTE_CONFIG,
        null,
        client,
    );

    const entry = await entryFor(log, "hello");

    entry.client = client;
    entry.decision = decision;
    entry.intent = extracted;

    log.record(entry);
}

Deno.test({
    name: "log — a client route's rows are a GROUP BY apart",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        //  Two the route's model takes, one too large for it, and the
        //  same text from a client with no route.
        await recordResolved(log, ROUTED_CLIENT, 10);
        await recordResolved(log, ROUTED_CLIENT, 10);
        await recordResolved(log, ROUTED_CLIENT, 9000);
        await recordResolved(log, OTHER_CLIENT, 10);

        const bypass = await entryFor(log, "hello");

        bypass.client = ROUTED_CLIENT;
        bypass.decision = {
            ...bypass.decision,
            tier: "bypass",
            route: "bypass",
        };

        log.record(bypass);
        log.flush();

        const funnel = log.db.prepare(
            "SELECT tier, requests FROM v_routing_funnel ORDER BY tier",
        ).all();

        assertEquals(funnel, [
            { tier: "2", requests: 1 },
            { tier: "bypass", requests: 1 },
            { tier: "client", requests: 2 },
            { tier: "refused", requests: 1 },
        ]);

        const routed = log.db.prepare(
            "SELECT tier, selected_model AS model, COUNT(*) AS requests " +
                "FROM decision_log WHERE route = ? GROUP BY tier ORDER BY tier",
        ).all("client:grammar-check");

        assertEquals(routed, [
            { tier: "client", model: "model-a", requests: 2 },
            { tier: "refused", model: "", requests: 1 },
        ]);

        //  The other client's row went where the content pointed.
        const other = log.db.prepare(
            "SELECT tier, selected_model AS model FROM decision_log " +
                "WHERE client_signature = ?",
        ).all(OTHER_CLIENT.signature);

        assertEquals(other, [{ tier: "2", model: "code-model" }]);

        //  A routed row is not a fallback in the client mix.
        const mix = log.db.prepare(
            "SELECT requests, fell_back FROM v_client_mix " +
                "WHERE client_signature = ?",
        ).get(ROUTED_CLIENT.signature);

        assertEquals(mix.requests, 4);
        assertEquals(mix.fell_back, 0);

        log.close();
    },
});

//  =====================================================================
//  Audio first
//  =====================================================================
//  The chat route hands over how many messages had their audio moved
//  ahead of the rest (pipeline/audio-first.js), once the body is
//  sent. The row keeps that number and nothing from a message. A row
//  with nothing moved says 0, and so does a row that was never sent;
//  only a row older than the column says nothing.

const SELECT_AUDIO = "SELECT audio_moved AS m FROM decision_log ORDER BY id";

Deno.test({
    name: "log — the row counts the messages whose audio was moved",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const moved = log.record(await entryFor(log, "hello"));
        const asItCame = log.record(await entryFor(log, "hello"));

        //  Never sent.
        log.record(await entryFor(log, "hello"));

        log.sent(moved, { ...NOTHING_ADDED, audioMoved: 2 });
        log.sent(asItCame, NOTHING_ADDED);
        log.flush();

        assertEquals(log.db.prepare(SELECT_AUDIO).all(), [
            { m: 2 },
            { m: 0 },
            { m: 0 },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — a row from before the column says nothing about audio",
    sanitizeResources: false,
    fn: async () => {
        const dir = await Deno.makeTempDir();
        const path = join(dir, "decision-log.db");

        writeV4Log(path);

        const log = await openDecisionLog(path, { log_prompts: false });

        log.record(await entryFor(log, "hello"));
        log.flush();

        assertEquals(log.db.prepare(SELECT_AUDIO).all(), [
            { m: null },
            { m: 0 },
        ]);

        log.close();
        await Deno.remove(dir, { recursive: true });
    },
});

//  =====================================================================
//  What Saxby added, written when the body is sent
//  =====================================================================
//  A row is inserted when the decision is made, before the memory
//  gate, and the body is rewritten only once the request is going
//  upstream. sent() carries what was added to the row then. A row it
//  is never called for, a request refused or one that died waiting,
//  goes on saying nothing was added.

const SELECT_ADDED = "SELECT system_prefix AS s, client_defaults AS d, " +
    "message_prefix AS p, message_prefix_gap_hours AS g, " +
    "audio_moved AS m, outcome AS o FROM decision_log ORDER BY id";

const ADDED = {
    systemPrefix: "Be brief.",
    clientDefaults: { reasoning_effort: "none" },
    messagePrefix: { gapHours: 27.5 },
    audioMoved: 2,
};

const NOTHING_ADDED = {
    systemPrefix: null,
    clientDefaults: null,
    messagePrefix: null,
    audioMoved: 0,
};

Deno.test({
    name: "log — what Saxby added lands on the row when the body is sent",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        const rewritten = log.record(await entryFor(log, "hello"));
        const asItCame = log.record(await entryFor(log, "hello"));
        const refused = log.record(await entryFor(log, "hello"));

        //  Never sent, and never closed: a request that died waiting.
        log.record(await entryFor(log, "hello"));

        log.sent(rewritten, ADDED);
        log.sent(asItCame, NOTHING_ADDED);

        log.complete(rewritten, { outcome: "completed" });
        log.complete(asItCame, { outcome: "completed" });
        log.complete(refused, { outcome: "memory_refused" });
        log.flush();

        const nothing = { s: null, d: null, p: 0, g: null, m: 0 };

        assertEquals(log.db.prepare(SELECT_ADDED).all(), [
            {
                s: "Be brief.",
                d: '{"reasoning_effort":"none"}',
                p: 1,
                g: 27.5,
                m: 2,
                o: "completed",
            },
            { ...nothing, o: "completed" },
            { ...nothing, o: "memory_refused" },
            { ...nothing, o: null },
        ]);

        assertEquals(log.stats().dropped, 0);

        log.close();
    },
});

//  Whether the note was on and the gap it named are two columns, and
//  a note with no sentence about time away has no gap.
Deno.test({
    name: "log — a time note with no gap is on, with nothing beside it",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const logId = log.record(await entryFor(log, "hello"));

        log.sent(logId, {
            ...NOTHING_ADDED,
            messagePrefix: { gapHours: null },
        });
        log.flush();

        const [row] = log.db.prepare(SELECT_ADDED).all();

        assertEquals(row.p, 1);
        assertEquals(row.g, null);

        log.close();
    },
});

//  The insert is the row of a request whose body nobody has touched
//  yet, so it must not be able to say otherwise. Through v0.9.10 the
//  additions rode in on the entry, and a refused request's row said
//  its audio had been moved.
Deno.test({
    name: "log — a row's first write never says anything was added",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const entry = await entryFor(log, "hello");

        log.record({ ...entry, ...ADDED });
        log.flush();

        assertEquals(log.db.prepare(SELECT_ADDED).all(), [
            { s: null, d: null, p: 0, g: null, m: 0, o: null },
        ]);

        log.close();
    },
});

//  With no decision log the route has no id to pass, and a write for
//  no row must queue nothing.
Deno.test({
    name: "log — sent for no row writes nothing",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.sent(undefined, ADDED);
        log.sent(null, ADDED);

        assertEquals(log.stats().pending, 0);

        log.close();
    },
});

//  =====================================================================
//  Who called through a proxy
//  =====================================================================
//  The guard's judgement of a proxied caller (security/guard.test.js
//  pins what it says). The row always keeps which proxy; the login
//  and address only while log_proxy_users is on.

const CALLER = {
    kind: "tailscale-serve",
    user: "someone@example.com",
    addr: "100.64.0.7",
};

const SELECT_CALLER = "SELECT proxy_kind AS k, proxy_user AS u, " +
    "proxy_addr AS a FROM decision_log ORDER BY id";

Deno.test({
    name: "log — a proxied row keeps the proxy, not the person",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const proxied = await entryFor(log, "hello");
        const tagged = await entryFor(log, "hello");
        const local = await entryFor(log, "hello");

        proxied.proxyCaller = CALLER;
        tagged.proxyCaller = { ...CALLER, user: null };
        local.proxyCaller = null;

        log.record(proxied);
        log.record(tagged);
        log.record(local);
        log.flush();

        assertEquals(log.db.prepare(SELECT_CALLER).all(), [
            { k: "tailscale-serve", u: null, a: null },
            { k: "tailscale-serve", u: null, a: null },
            { k: null, u: null, a: null },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — log_proxy_users stores the login and address",
    sanitizeResources: false,
    fn: async () => {
        const log = await openDecisionLog(":memory:", {
            log_proxy_users: true,
        });
        const proxied = await entryFor(log, "hello");
        const tagged = await entryFor(log, "hello");
        const local = await entryFor(log, "hello");

        proxied.proxyCaller = CALLER;
        tagged.proxyCaller = { ...CALLER, user: null };

        log.record(proxied);
        log.record(tagged);
        log.record(local);
        log.flush();

        assertEquals(log.db.prepare(SELECT_CALLER).all(), [
            { k: "tailscale-serve", u: "someone@example.com", a: "100.64.0.7" },
            { k: "tailscale-serve", u: null, a: "100.64.0.7" },
            { k: null, u: null, a: null },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — setLogProxyUsers changes what the next row stores",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const entries = [];

        for (let i = 0; i < 3; i += 1) {
            const entry = await entryFor(log, "hello");

            entry.proxyCaller = CALLER;
            entries.push(entry);
        }

        log.record(entries[0]);
        log.setLogProxyUsers(true);
        log.record(entries[1]);
        log.setLogProxyUsers(false);
        log.record(entries[2]);
        log.flush();

        assertEquals(log.db.prepare(SELECT_CALLER).all(), [
            { k: "tailscale-serve", u: null, a: null },
            { k: "tailscale-serve", u: "someone@example.com", a: "100.64.0.7" },
            { k: "tailscale-serve", u: null, a: null },
        ]);

        log.close();
    },
});

//  =====================================================================
//  The time note
//  =====================================================================

Deno.test({
    name: "log — the row says the note was on and what gap it named",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const resumed = log.record(await entryFor(log, "hello"));
        const fresh = log.record(await entryFor(log, "hello"));
        const off = log.record(await entryFor(log, "hello"));

        log.sent(resumed, {
            ...NOTHING_ADDED,
            messagePrefix: { gapHours: 27.5 },
        });

        log.sent(fresh, {
            ...NOTHING_ADDED,
            messagePrefix: { gapHours: null },
        });

        log.sent(off, NOTHING_ADDED);
        log.flush();

        const rows = log.db.prepare(
            "SELECT message_prefix AS p, message_prefix_gap_hours AS g " +
                "FROM decision_log ORDER BY id",
        ).all();

        assertEquals(rows, [
            { p: 1, g: 27.5 },
            { p: 1, g: null },
            { p: 0, g: null },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — a message keeps the time it was first seen",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.rememberFirstSeen("conv-a", ["m1", "m2"], "2026-10-26T06:30:00Z");
        log.rememberFirstSeen("conv-a", ["m2", "m3"], "2026-10-27T09:00:00Z");
        log.rememberFirstSeen("conv-b", ["m1"], "2026-10-28T00:00:00Z");
        log.flush();

        const seen = log.findFirstSeen("conv-a");

        assertEquals([...seen.entries()], [
            ["m1", "2026-10-26T06:30:00Z"],
            ["m2", "2026-10-26T06:30:00Z"],
            ["m3", "2026-10-27T09:00:00Z"],
        ]);

        //  The same hash in another conversation is another row.
        assertEquals(
            log.findFirstSeen("conv-b").get("m1"),
            "2026-10-28T00:00:00Z",
        );
        assertEquals(log.findFirstSeen("conv-c").size, 0);

        log.close();
    },
});

Deno.test({
    name: "log — a conversation idle for ninety days is dropped whole",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const insert = log.db.prepare(
            "INSERT INTO message_seen VALUES (?, ?, ?)",
        );

        //  An old conversation, and one that was old but came back.
        insert.run("old", "m1", "2026-01-01T00:00:00.000Z");
        insert.run("old", "m2", "2026-01-02T00:00:00.000Z");
        insert.run("back", "m1", "2026-01-01T00:00:00.000Z");
        insert.run("back", "m2", new Date().toISOString());

        //  The first write after open queues the sweep.
        log.rememberFirstSeen("new", ["m1"], new Date().toISOString());
        log.flush();

        const keys = log.db.prepare(
            "SELECT DISTINCT conversation_key AS k FROM message_seen " +
                "ORDER BY k",
        ).all().map((row) => row.k);

        assertEquals(keys, ["back", "new"]);
        assertEquals(log.findFirstSeen("back").size, 2);

        log.close();
    },
});

//  =====================================================================
//  Which release wrote a row
//  =====================================================================
//  The writer stamps its own build's version on every row, read from
//  the package's deno.json: the file `saxbyd --version` and the status
//  route read. No route hands it over, so no route can leave it out.

const VERSION_SHAPE = /^\d+\.\d+\.\d+/;

const SELECT_VERSION = "SELECT saxby_version AS v FROM decision_log " +
    "ORDER BY id";

Deno.test({
    name: "log — a row names the version of the build that wrote it",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.record(await entryFor(log, "hello"));
        log.flush();

        assertMatch(packageConfig.version, VERSION_SHAPE);
        assertEquals(log.db.prepare(SELECT_VERSION).all(), [
            { v: packageConfig.version },
        ]);

        log.close();
    },
});

Deno.test({
    name: "log — a row from before the column names no version",
    sanitizeResources: false,
    fn: async () => {
        const dir = await Deno.makeTempDir();
        const path = join(dir, "decision-log.db");

        writeV4Log(path);

        const log = await openDecisionLog(path, { log_prompts: false });

        log.record(await entryFor(log, "hello"));
        log.flush();

        assertEquals(log.db.prepare(SELECT_VERSION).all(), [
            { v: null },
            { v: packageConfig.version },
        ]);

        log.close();
        await Deno.remove(dir, { recursive: true });
    },
});

Deno.test({
    name: "log — a memory event names the version too",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        log.memory({
            at: "2026-10-27T23:00:00.000Z",
            subject: "job",
            event: "admit",
            reason: "1.0 GiB fits",
            reservationId: "res-1",
            label: "sleep",
            pid: 4242,
            bytes: GIB,
            waitMs: 0,
            budget: BUDGET,
        });

        log.flush();

        const row = log.db.prepare(
            "SELECT saxby_version AS v FROM memory_events",
        ).get();

        assertEquals(row.v, packageConfig.version);

        log.close();
    },
});

//  =====================================================================
//  A row that cannot be stored
//  =====================================================================
//  A batch is one transaction, so one write SQLite refuses undoes all
//  of it. The writer then stores the batch row by row, and the refused
//  row is the only one lost. What it prints about that row names the
//  request and the reason, and nothing the caller wrote.

const SECRET = "PRIVATE WORDS";

//  What log/client.js once made of `User-Agent: constructor/1.0`: the
//  name lookup found Object's own constructor and used that function
//  as the client's id.
const FUNCTION_CLIENT = {
    id: Object,
    signature: "constructor",
    userAgent: `constructor/1.0 ${SECRET}`,
};

const SELECT_CLIENTS = "SELECT client_id AS c, outcome AS o " +
    "FROM decision_log ORDER BY id";

function errorsPrintedBy(fn) {
    const original = console.error;
    const lines = [];

    console.error = (line) => lines.push(String(line));

    try {
        fn();
    } finally {
        console.error = original;
    }

    return lines;
}

//  An entry from one named client, with a request id of its own.
async function entryFrom(log, clientId, requestId) {
    const entry = await entryFor(log, SECRET);

    entry.requestId = requestId;
    entry.client = { id: clientId, signature: clientId, userAgent: null };

    return entry;
}

Deno.test({
    name: "log — a row that cannot be stored costs only itself",
    sanitizeResources: false,
    fn: async () => {
        const log = await openDecisionLog(":memory:", { log_prompts: true });
        const bad = await entryFrom(log, "bad", "req_00000000000000bd");

        bad.client = FUNCTION_CLIENT;

        log.record(await entryFrom(log, "first", "req_00000000000000a1"));
        log.record(bad);
        log.record(await entryFrom(log, "last", "req_00000000000000a2"));

        const printed = errorsPrintedBy(() => log.flush());

        assertEquals(log.db.prepare(SELECT_CLIENTS).all(), [
            { c: "first", o: null },
            { c: "last", o: null },
        ]);
        assertEquals(log.stats().written, 2);
        assertEquals(log.stats().dropped, 1);

        //  The dropped row is named by its request and by the column
        //  that held the function.
        const about = printed.filter((line) =>
            line.includes("req_00000000000000bd")
        );

        assertEquals(about.length, 1);
        assertMatch(about[0], /client_id/);
        assertMatch(about[0], /function/);

        //  Nothing the caller wrote is printed: not the prompt, which
        //  this log stores, and not the User-Agent.
        for (const line of printed) {
            assertEquals(line.includes(SECRET), false);
            assertEquals(line.includes("constructor/1.0"), false);
        }

        log.close();
    },
});

Deno.test({
    name: "log — a dropped row's line prints only an id of Saxby's shape",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();
        const shaped = await entryFrom(log, "bad", "req_00000000000000bd");
        const odd = await entryFrom(log, "bad", `req_${SECRET}`);

        shaped.client = FUNCTION_CLIENT;
        odd.client = FUNCTION_CLIENT;

        log.record(shaped);
        log.record(odd);

        const printed = errorsPrintedBy(() => log.flush());

        //  A line for each dropped row, then the count.
        assertEquals(log.stats().dropped, 2);
        assertEquals(printed.length, 3);

        //  An id as observability/trace.js makes one is printed.
        assertMatch(printed[0], /decision_log row \[req_00000000000000bd\]: /);

        //  Any other string in its place is not. The line names the
        //  kind of row and goes straight to the reason.
        assertMatch(printed[1], /decision_log row: value 4 /);
        assertEquals(printed[1].includes(SECRET), false);

        log.close();
    },
});

Deno.test({
    name: "log — an outcome that cannot be stored leaves the rest written",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        const odd = log.record(
            await entryFrom(log, "odd", "req_00000000000000c1"),
        );
        const fine = log.record(
            await entryFrom(log, "fine", "req_00000000000000c2"),
        );

        //  The response reader hands on only whole-number counts
        //  (observability/stream.js), so a backend cannot cause
        //  this. complete() itself stores what it is given, and a
        //  count that is not a number fails the column's type.
        log.complete(odd, { outcome: "completed", promptTokens: "many" });
        log.complete(fine, { outcome: "completed", promptTokens: 12 });

        const printed = errorsPrintedBy(() => log.flush());

        //  The row itself was stored; only its outcome was refused, so
        //  it reads as a request that never closed.
        assertEquals(log.db.prepare(SELECT_CLIENTS).all(), [
            { c: "odd", o: null },
            { c: "fine", o: "completed" },
        ]);
        assertEquals(log.stats().written, 3);
        assertEquals(log.stats().dropped, 1);

        //  SQLite names the column, never the value.
        const about = printed.filter((line) => line.includes("prompt_tokens"));

        assertEquals(about.length, 1);
        assertEquals(about[0].includes("many"), false);

        log.close();
    },
});

Deno.test({
    name: "log — a locked file ends the row-by-row pass at once",
    sanitizeResources: false,
    fn: async () => {
        const dir = await Deno.makeTempDir();
        const path = join(dir, "decision-log.db");
        const log = await openDecisionLog(path, { log_prompts: false });
        const bad = await entryFrom(log, "bad", "req_00000000000000bd");

        bad.client = FUNCTION_CLIENT;

        //  No waiting on the lock: the test must not sleep, and the
        //  writer must not try the lock once per row.
        log.db.exec("PRAGMA busy_timeout = 0");

        const other = new DatabaseSync(path);

        other.exec("BEGIN IMMEDIATE");

        //  The bad row comes first. It fails before SQLite is asked
        //  for the lock, so the batch is tried row by row, and the
        //  next row is the first to find the file locked.
        log.record(bad);
        log.record(await entryFrom(log, "second", "req_00000000000000a1"));
        log.record(await entryFrom(log, "third", "req_00000000000000a2"));

        const printed = errorsPrintedBy(() => log.flush());

        assertEquals(log.stats().written, 0);
        assertEquals(log.stats().dropped, 3);

        //  One line for the bad row, one for the two the lock cost.
        assertEquals(printed.length, 2);
        assertMatch(printed[0], /req_00000000000000bd/);
        assertMatch(printed[1], /0 of 3 rows written, last 2 dropped/);
        assertMatch(printed[1], /locked/);

        other.exec("ROLLBACK");
        other.close();

        //  The writer carries on once the file is free.
        log.record(await entryFrom(log, "after", "req_00000000000000a3"));
        log.flush();

        assertEquals(log.db.prepare(SELECT_CLIENTS).all(), [
            { c: "after", o: null },
        ]);

        log.close();
        await Deno.remove(dir, { recursive: true });
    },
});

Deno.test({
    name: "log — a flush that cannot start drops its batch and does not throw",
    sanitizeResources: false,
    fn: async () => {
        const log = await openLog();

        //  A transaction already open on the connection makes the
        //  writer's own BEGIN fail.
        log.db.exec("BEGIN");
        log.record(await entryFrom(log, "lost", "req_00000000000000a1"));

        const printed = errorsPrintedBy(() => log.flush());

        assertEquals(log.stats().dropped, 1);
        assertEquals(printed.length, 1);
        assertMatch(printed[0], /1 rows dropped/);

        //  The failed flush left no transaction behind.
        log.record(await entryFrom(log, "kept", "req_00000000000000a2"));
        log.flush();

        assertEquals(log.db.prepare(SELECT_CLIENTS).all(), [
            { c: "kept", o: null },
        ]);

        log.close();
    },
});

//  =====================================================================
//  A file that cannot take the batch
//  =====================================================================
//  A full disk without filling one: SQLite's own page limit, set a few
//  pages past what the new file holds. Past it, a write fails with
//  "database or disk is full", the same error a real full disk gives.

const UNLIMITED_PAGES = 1000000;

async function openCramped(sparePages) {
    const dir = await Deno.makeTempDir();
    const path = join(dir, "decision-log.db");
    const log = await openDecisionLog(path, { log_prompts: true });
    const pages = log.db.prepare("PRAGMA page_count").get().page_count;

    log.db.exec(`PRAGMA max_page_count = ${pages + sparePages}`);

    return { dir, log };
}

function requestIdOf(n) {
    return `req_${n.toString(16).padStart(16, "0")}`;
}

//  An entry whose stored prompt takes a few pages by itself.
async function bulkyEntry(log, clientId, n, chars) {
    const entry = await entryFrom(log, clientId, requestIdOf(n));

    entry.prompt = "p".repeat(chars);

    return entry;
}

Deno.test({
    name: "log — a full file costs the batch, and the flush does not throw",
    sanitizeResources: false,
    fn: async () => {
        const { dir, log } = await openCramped(3);

        for (let n = 0; n < 20; n++) {
            log.record(await bulkyEntry(log, "agent", n, 20000));
        }

        //  When the file fills, SQLite rolls the transaction back
        //  itself. The writer's own ROLLBACK then finds none open and
        //  throws, and that throw must not leave the flush.
        const printed = errorsPrintedBy(() => log.flush());

        assertEquals(printed.length, 1);
        assertMatch(printed[0], /flush failed \(20 rows dropped\)/);
        assertMatch(printed[0], /full/);
        assertEquals(log.stats().written, 0);
        assertEquals(log.stats().dropped, 20);
        assertEquals(log.db.prepare(SELECT_CLIENTS).all(), []);

        //  With room again, the next batch is stored.
        log.db.exec(`PRAGMA max_page_count = ${UNLIMITED_PAGES}`);
        log.record(await entryFrom(log, "after", requestIdOf(99)));
        log.flush();

        assertEquals(log.db.prepare(SELECT_CLIENTS).all(), [
            { c: "after", o: null },
        ]);

        log.close();
        await Deno.remove(dir, { recursive: true });
    },
});

//  The line a stopped pass prints, in two halves: how many rows it
//  had stored, and how many it dropped and why.
const PARTWAY_KEPT = /flush failed partway \((\d+) of 20 rows written, /;
const PARTWAY_LOST = /, last (\d+) dropped\): database or disk is full$/;

Deno.test({
    name: "log — a file that fills partway keeps its rows and counts them",
    sanitizeResources: false,
    fn: async () => {
        const { dir, log } = await openCramped(12);
        const bad = await bulkyEntry(log, "bad", 0, 9000);

        bad.client = FUNCTION_CLIENT;

        //  The bad row comes first, so the batch is stored row by row.
        //  The file then fills some rows in. How many fit is SQLite's
        //  business; the line must agree with the table either way.
        log.record(bad);

        for (let n = 1; n < 20; n++) {
            log.record(await bulkyEntry(log, "agent", n, 9000));
        }

        const printed = errorsPrintedBy(() => log.flush());

        const stored = log.db.prepare(
            "SELECT COUNT(*) AS n FROM decision_log",
        ).get().n;

        //  Some rows fit and some did not, or this tests nothing.
        assertEquals(stored > 0, true);
        assertEquals(stored < 19, true);

        //  One line for the bad row, one for where the pass stopped.
        assertEquals(printed.length, 2);
        assertMatch(printed[0], /req_0000000000000000/);

        const kept = printed[1].match(PARTWAY_KEPT);
        const lost = printed[1].match(PARTWAY_LOST);

        assertEquals(Number(kept?.[1]), stored);
        assertEquals(Number(lost?.[1]), 19 - stored);

        assertEquals(log.stats().written, stored);
        assertEquals(log.stats().dropped, 20 - stored);

        log.db.exec(`PRAGMA max_page_count = ${UNLIMITED_PAGES}`);
        log.close();
        await Deno.remove(dir, { recursive: true });
    },
});
