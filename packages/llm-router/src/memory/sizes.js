//  =====================================================================
//  Measured model sizes
//  =====================================================================
//  A pinned model counts at full size even while it is unloaded, so
//  the broker has to remember how big it was when last loaded. Every
//  read of the backend records each loaded model's size here.
//
//  Only a whole load is a measurement. When memory is tight the
//  backend spills layers to the CPU, and the GPU part it reports then
//  is less than the model needs to load whole: remembering it would
//  undercount a pinned model from then on, exactly when the budget
//  matters most. A size of zero is refused for the same reason the
//  config refuses size_gib 0.
//
//  The largest whole load wins, not the latest. A model's size
//  depends on the context length it was loaded with, and that differs
//  by client: Saxby's chat route gets the backend's default, while a
//  client on Ollama's /api paths can pass a smaller num_ctx. Had the
//  smaller load replaced the bigger size, the broker would count less
//  than Saxby's own load of the model needs once it unloads, and a
//  job could be admitted into the difference. An unusually large load
//  inflates the number until the table is cleared, which errs the
//  safe way: a bigger size only makes the broker more careful.
//
//  A row is what the backend reported, nothing more. The catalog's
//  size_gib is a floor under every size the broker counts, measured
//  or live (broker.js, floorSize), and it is applied when a row is
//  read, not when it is written: a floor baked into the row would
//  outlive a lowered size_gib and pass as a measurement.
//
//  A row for a model on Ollama's MLX runner is not a measurement of
//  the model. A stock backend reports that runner's last reading,
//  which grows after a load, and nothing says whether a backend
//  reports more than that (core, RUNNER_MLX). The row is kept all
//  the same, because the broker counts it only above the model's
//  size_gib, where a bigger number errs the safe way, and never in
//  place of one (broker.js, isUnsized). Which runner a model is on
//  is not stored here. The backend is asked at each decision, since
//  a model can be pulled again on another runner.
//
//  Kept in the decision-log file (table model_sizes), like the
//  exemplar vectors, so a saxbyd restart does not forget them. A cache
//  only ever makes the broker less careful than it needs to be, never
//  more: lose the table and pinned sizes become unknown until the
//  models load again or the catalog's size_gib fills in, and unknown
//  sizes refuse jobs. Observability stays never load-bearing.

/**
 * Builds the cache of each model's largest whole load, seeded from
 * the decision log's rows and written back through `save`, so a
 * pinned model keeps its size across a restart.
 * @param {{ rows?: { model: string, bytes: number,
 *     measuredAt: string }[], save?: (model: string, bytes: number,
 *     measuredAt: string) => void, now?: () => number }} [options]
 * @returns {{ record: (loaded: import("@saxby/core").LoadedModel[])
 *     => void, get: (model: string) =>
 *     { bytes: number, measuredAt: string } | null }}
 */
export function createSizeCache(options = {}) {
    const now = options.now ?? (() => Date.now());
    const save = options.save ?? (() => {});

    /** @type {Map<string, { bytes: number, measuredAt: string }>} */
    const sizes = new Map();

    for (const row of options.rows ?? []) {
        sizes.set(row.model, { bytes: row.bytes, measuredAt: row.measuredAt });
    }

    /**
     * Records what the backend reports as loaded, skipping partial
     * loads and empty sizes. Only a larger size is saved, so a steady
     * state writes nothing and a smaller load changes nothing.
     * @param {import("@saxby/core").LoadedModel[]} loaded
     */
    function record(loaded) {
        for (const model of loaded) {
            if (model.partial) {
                continue;
            }

            if (model.bytes <= 0) {
                continue;
            }

            const known = sizes.get(model.name);

            if (known !== undefined) {
                if (known.bytes >= model.bytes) {
                    continue;
                }
            }

            const measuredAt = new Date(now()).toISOString();

            sizes.set(model.name, { bytes: model.bytes, measuredAt });
            save(model.name, model.bytes, measuredAt);
        }
    }

    /**
     * @param {string} model - Canonical name.
     * @returns {{ bytes: number, measuredAt: string } | null}
     */
    function get(model) {
        return sizes.get(model) ?? null;
    }

    return { record, get };
}
