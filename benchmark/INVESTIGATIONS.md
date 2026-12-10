# ES query optimization — investigation backlog

Follow-up work that builds on the evaluation harness (see
[`README.md`](./README.md)). Each item
below is a self-contained investigation: run the named experiment on a large seeded
dataset, read the A/B comparison, and write the finding where indicated.

The goal throughout is **guardrails that protect the infrastructure and quality of
service while keeping queries as powerful and as API-compatible as possible** — not
restricting consumers more than the evidence justifies.

> Status: investigations 2–5 ran on 2026-05-22 (commit `f0c210acc`) — see the **Outcome**
> note under each. Findings are recorded in `docs/architecture/load-management.md` (§6 and
> the new §9 "Unbounded-complexity read paths"); raw harness results are under
> `benchmark/results/`. The only follow-up still open is a dedicated spec for the
> `track_total_hits` cap (investigation 2) — the one finding that implies a behaviour change.
>
> **Round 2 (2026-05-28).** A second round of investigations (E1–E5, items 6–10 below)
> explored text-search simplification + bounded-complexity threads — findings recorded in
> the new `docs/architecture/text-search-evaluation.md`, which is the single trace doc for
> that whole design discussion. This worktree (`perf-es-optims`) holds the benchmark and
> the discussion only; implementation lands in other worktrees later.

## Prerequisites

```sh
npm run test-deps        # mongo, elasticsearch, simple-directory, …
npm run dev-benchmark    # API server + worker, benchmark config
npm run benchmark -- seed --preset=tall        # ~2M rows, slow one-time seed
npm run benchmark -- seed --preset=wide-text   # ~40 string columns
```

---

## 2. Cost of unbounded `track_total_hits` & block-max-WAND

Reference: [Faster retrieval of top hits in Elasticsearch with block-max
WAND](https://www.elastic.co/blog/faster-retrieval-of-top-hits-in-elasticsearch-with-block-max-wand).

**Background.** On page 1 data-fair sets `track_total_hits: true` — an *exact* hit count
(`commons.js → prepareQuery`). Lucene's block-max-WAND optimization speeds up retrieval
of the top-k *scoring* hits: it records a max impact score per block of postings and
skips blocks that cannot beat the current top-k threshold (term queries, disjunctions
and conjunctions saw 3–15× speedups in the Elastic benchmark). The catch — an **exact**
count requires collecting *every* match, which **disables** the skipping:

- `track_total_hits: true` — forfeits block-max-WAND (visits all matches).
- `track_total_hits: <n>` — counts exactly up to `n`, then returns a `gte` lower bound
  and lets WAND resume. "The lower the value, the faster the query."
- `track_total_hits: false` — full optimization.
- Aggregations also disable WAND — they must visit all matches regardless.

**Consequence for data-fair.** Every page-1 request with a `q` parameter is a scoring
`simple_query_string`, so `track_total_hits: true` makes it forfeit block-max-WAND on
exactly the largest, most expensive datasets.

**Hypothesis.** Capping `track_total_hits` (to a number, or `false`) restores a large
speedup — comparable to the 3–15× in the Elastic benchmark — for scoring queries
(`simple_query_string`, disjunctions, conjunctions), and little or nothing for
filter-only queries (WAND never applied) or requests with aggregations (all matches
visited regardless).

**Run.**
```sh
npm run benchmark -- seed --preset=tall --rows=5000000
npm run benchmark -- experiment --name=track-total-hits --profile
npm run benchmark -- experiment --name=track-total-hits --cold   # cold-cache picture
```

**Look for.** Per query shape, the Δ% on `took` between `track_total_hits: true` and the
`10000` / `100000` / `false` variants. Expect a large Δ for the scoring shapes
(disjunction, conjunction, scored `term`) and a small one for the filter-only shape. The
queries run with `size: 20` so top-k retrieval actually happens — WAND has nothing to
skip at `size: 0`. Confirm `hits.total.relation` flips to `gte` once the cap is
exceeded, while the top-20 hit ids stay identical to the baseline (same results, cheaper).
Check the `_profile` summary and compare warm vs. `--cold`.

**Decision & where it lands.** If the hypothesis holds, cap `track_total_hits` for
scoring requests (those with `q`) — the UI already handles estimated `gte` totals via
`count=estimate`. Filter-only requests can keep the exact count (cheap, and no WAND to
lose). Record numbers + recommendation in `docs/architecture/load-management.md` §6/§9;
a behaviour change gets its own spec.

**Outcome (2026-05-22, commit `f0c210acc`).** Confirmed — with one correction. On `bench-tall`
(2M rows) capping `track_total_hits` to `10000` cut a heavy scoring disjunction's `took` ~38 %
(warm + cold) and ~2× its profile query time; high-cardinality term/filter predicates collapsed
from ~15–27 ms to <1 ms of profile time; a low-cardinality conjunction (~5k matches) was
unaffected. `cap-100k` did not help the heavy queries — `10000` is the useful cap. The premise
that *filter-only* is unaffected did **not** hold: exact counting forces a full match enumeration
even without scoring. Recorded in `load-management.md` §6/§9. The cap is a behaviour change and
still needs its own spec before implementation. Raw results:
`benchmark/results/experiment-2026-05-22T14-44-43-724Z.json` (warm),
`experiment-2026-05-22T14-45-25-052Z.json` (cold).

## 3. Validate the `_search` catch-all optimization

**Background.** Commit `0bc454fb4` added a `_search` catch-all field for wide datasets:
on a schema with many text columns, `q` targets the constant-size pair
`['_search', '_search.text_standard']` instead of a `fields` array that grows linearly
with schema width (`load-management.md` §6, "Wide-dataset `q` catch-all").

**Hypothesis.** Querying the constant-size `_search` pair is materially cheaper than
querying ~40 per-column analyzed fields, and the gap widens with schema width.

**Run.**
```sh
npm run benchmark -- seed --preset=wide-text
npm run benchmark -- experiment --name=search-catchall --profile
```

**Look for.** Δ% on `took` between the wide per-column `fields` array and the `_search`
pair (same index — both field sets exist in the mapping). The `_profile` summary should
show the per-column variant spending more time in query rewrite / more leaf query nodes.
Confirm `hits.total` matches closely (the two should be near-equivalent in recall).

**Where it lands.** Confirmation (or correction) of the released optimization's effect,
recorded in `load-management.md` §6.

**Outcome (2026-05-22, commit `f0c210acc`).** Confirmed decisively. On `bench-wide-text` (300k
rows, 40 text columns) a `q` over the 80 per-column analyzed fields took ~384 ms (`took` p50;
profile ~968 ms) vs ~5 ms (profile ~61 ms) over the `_search` pair — **~77× cheaper**. Top-k
ranking differs (merged term statistics) but recall is comparable. Recorded in
`load-management.md` §6. Raw result:
`benchmark/results/experiment-2026-05-22T14-46-19-391Z.json`.

## 4. `minimum_should_match` on `simple_query_string`

**Background.** A `q` full-text search becomes a `simple_query_string` whose terms are
all optional (`OR`) — ES's default is that 1 term must match. Adding a
`minimum_should_match` makes ES require more terms, which lets it skip documents that
match too few — potentially simplifying some heavy queries — *if* the threshold is small
enough not to change results for typical queries.

**Hypothesis.** Requiring a few more terms speeds up multi-term `q` queries on wide
datasets, with the result set drifting further as the threshold rises — so there may be
a low threshold that gives a worthwhile speedup with acceptable divergence.

**Run.**
```sh
npm run benchmark -- experiment --name=min-should-match --profile
```

**Look for.** The experiment uses a fixed 5-term `q`; the variants set absolute
`minimum_should_match` thresholds (`"2"`, `"3"`, `"4"`, `"5"`) so each is a distinct,
unambiguous required-term count (the ES default is 1 of 5). For each: Δ% on `took`
**and** the result-divergence flag — how far `hits.total` and the top-N hit ids move
from the baseline. The useful threshold is the one with a real speedup and minimal
divergence.

**Decision & where it lands.** A data-fair default would be expressed as a *percentage*
(it must work for queries of any length); translate the best absolute threshold from
this 5-term experiment into a percentage. If a small percentage gives a worthwhile
speedup with acceptable divergence, propose it as a default in `prepareQuery`; otherwise
document why not. Record in `load-management.md` §6.

**Outcome (2026-05-22, commit `f0c210acc`).** Hypothesis **refuted** — no default
`minimum_should_match` should be added. On `bench-wide-text` adding `minimum_should_match` to a
5-term `q` made it 1.3–2.5× *slower* (none 15.5 ms → msm-2/3/4 ~37–39 ms → msm-5 20 ms) with no
change to the top-N hits: block-max-WAND skips a plain disjunction more aggressively than the
N-of-M scorer does. Recorded in `load-management.md` §6. Raw result:
`benchmark/results/experiment-2026-05-22T14-46-40-709Z.json`.

## 5. Audit & document unbounded-complexity requests

**Background.** Not a harness run — a code audit. `load-management.md` §6/§9 already
names several read paths with effectively unbounded ES work.

**Checklist (expand into `load-management.md` updates).**

- [x] `search.ts` / agg calls — **no `terminate_after`**: confirmed (zero occurrences in
      `api/src`); a single query can scan an unbounded number of docs per shard.
- [x] `values-agg.js` — combined fan-out `Π agg_size × size` is pre-checked before execution
      *only* when `size > 100` (`values-agg.js:85`); for `size ≤ 100` (incl. `size: 0`) it
      merely **logs a warning** past 100,000. The hard `400` fires only *after* ES returns
      >10,000 buckets (`values-agg.js:241`).
- [x] Deep offset pagination — bounded by `from + size ≤ maxPageSize` (10,000), but still
      does top-k collection over that depth. Confirmed (`commons.js:162-173`).
- [x] Exact `track_total_hits` on page 1 of very large datasets (→ investigation 2).
- [x] Streaming export paths — **claim was stale**: ODS `/exports` *is* wired for
      disconnect-abort (commit `56249d22a`); `/full` is a pre-computed file download (no ES
      query). Only `master-data/bulk-searchs` is genuinely unwired and unbilled.
- [x] No `index.search.slowlog` — confirmed (zero occurrences); no ES-side signal for which
      dataset is being hammered.

**Where it lands.** A consolidated "unbounded-complexity requests" section in
`docs/architecture/load-management.md`, each item with the harness evidence (where one
of investigations 2–4 produced it) and a proposed bound.

**Outcome (2026-05-22).** Audit complete. Five of the six items confirmed against current
source; the streaming-export item was stale (see above). Consolidated into a new
`load-management.md` §9 "Unbounded-complexity read paths", with the §4 and §8 streaming-export
descriptions corrected.

---

## Round 2 — text-search simplification & bounded-complexity (2026-05-28)

Brainstorm-derived investigations exploring how `q` query construction could be simplified
and bounded. The 13 design threads (T1–T13) are catalogued in
`docs/architecture/text-search-evaluation.md`; the §5 "Recommendations" there is the
durable artifact this worktree leaves for the implementation worktrees.

## 6. Search-catchall cost curve vs field count

Targets thread **T2** (always materialise `_search`).

**Hypothesis.** The current threshold `Q_SEARCH_FIELDS_THRESHOLD = 30` is conservative;
`_search` becomes a clear win at far fewer fields. The per-column path's cost grows
roughly linearly with the field-list length.

**Run.**
```sh
npm run benchmark -- experiment --name=search-catchall-curve --profile --runs=20
```

**Outcome (2026-05-28).** Per-column `took` and profile time grow roughly linearly with
sub-field count (8 cols / 16 sub-fields = 23 ms, 40 cols / 80 sub-fields = 354 ms);
`_search` is constant at ~5 ms (profile ~58 ms). Crossover at ~2 cols; `_search` wins
decisively from 4 cols up. Caveat: the `_search` field measured held the full 40-column
content, so a real narrow-`_search` is likely faster still. Recorded in
`docs/architecture/text-search-evaluation.md` (§2 T2 and §5 R2). Result:
`benchmark/results/experiment-2026-05-28T07-29-45-080Z.json`.

## 7. Cost vs recall of keyword mains in `q`

Targets thread **T1** (drop keyword mains from `qSearchFields`?).

**Hypothesis.** A multi-term `q` can only hit a keyword main on whole-token equality, so
the mains are dead weight for free-text queries — drop them.

**Run.**
```sh
npm run benchmark -- experiment --name=keyword-main-in-q --profile --runs=20
```

**Outcome (2026-05-28).** Hypothesis **refuted**. Three query shapes on `bench-wide-text`
with `track_total_hits: 1_000_000` for exact totals: a free-text query (`"analyse
population"`) shows zero cost difference and identical totals (the kw postings are empty
for text vocab; ES short-circuits); a mixed query (`"analyse cat-alpha"`) drops 189 hits
without kw mains; a bare keyword (`"cat-alpha"`) drops to 0 hits — total recall loss.
**Keep keyword mains in `qSearchFields`.** Recorded in §5 R1. Result:
`experiment-2026-05-28T07-31-39-045Z.json`.

## 8. msm on a query with genuine match-set skew

Targets thread **T6** (does msm earn its cost when it filters heavily?).

**Hypothesis.** Inv 4 used a uniformly-distributed vocabulary so msm couldn't filter
anything; this experiment constructs skew (one common analyzed term + 5 keyword
categories) so msm genuinely drops matches at higher thresholds.

**Run.**
```sh
npm run benchmark -- experiment --name=msm-skewed --profile --runs=20
```

**Outcome (2026-05-28).** Hypothesis **confirmed**. As msm rises and the match set
shrinks, `took` drops monotonically: msm=4 (1.25× filter) –7.9 %, msm=5 (2.5×) –22.8 %,
msm=6 (13× filter, the extreme) **–57 %**. Top-20 changes from msm=5 upward (expected —
different pool). Combined with E4 and Inv 4 the position is: msm is a *conditional*
tool — useful when the query has real IDF skew, harmful when uniform; must be opt-in;
must run on `_search`. Recorded in §5 R5. Result:
`experiment-2026-05-28T07-39-25-618Z.json`.

## 9. msm on `_search` vs on per-column

Targets thread **T7** (which surface should msm run on?).

**Hypothesis.** The match set should be identical (per-term disjunction across fields, msm
counts terms); the per-column scorer coordinates 80 sub-iterators vs 2 for `_search`, so
the cost gap should be large.

**Run.**
```sh
npm run benchmark -- experiment --name=msm-search-vs-split --profile --runs=20
```

**Outcome (2026-05-28).** Match sets identical at every msm level (search-msm-5 and
split-msm-5 both return 298 673). msm on `_search` is **15× cheaper** than msm on
per-column (search-msm-3 41 ms vs split-msm-3 626 ms; profile 161 ms vs 1923 ms). msm
*hurts* on `_search` (slower than no-msm — Inv 4 again) but *helps* on per-column
(–60 % at msm-3) — the per-column win is incidental to its very-high baseline cost. If
ever exposed, msm must run on `_search`. Recorded in §5 R5 and §3 T7. Result:
`experiment-2026-05-28T07-34-56-465Z.json`.

## 10. `terminate_after` as a cost cap

Targets thread **T5** (right ceiling value and quality trade-off).

**Hypothesis.** `terminate_after` is the simplest hard latency cap; lower caps trade
correctness for cost. Find the smallest cap that doesn't drift top-N on representative
heavy queries.

**Run.**
```sh
npm run benchmark -- experiment --name=terminate-after --profile --runs=20
```

**Outcome (2026-05-28).** The framing shifts: `terminate_after` is a *visit-count* cap,
not a score-aware one. At `cap=1000` `took` falls 7 → 1 ms but top-20 drifts (the cap
stops collection in doc-id-within-block order, not by score). At `cap≥100 000` on this
2M-row corpus the cap doesn't kick in and top-20 matches the baseline exactly. **Use as
a HIGH ceiling** (cosmetic on normal traffic; bounds pathological queries with accepted
drift), not a low cap. Recorded in §5 R4 (and reframes the load-management.md §9
`terminate_after` proposal). Result:
`experiment-2026-05-28T07-36-25-089Z.json`.

> **Status update (2026-07-30):** the cap + `_rand`-sampled-total design below is
> **implemented** on this branch (see `load-management.md` §9); the `q_mode=or|and|adapt` extension (§12-C)
> is the remaining planned work.

## 11. Split hits/count — transparent alternative to capping `track_total_hits`

Follow-up to investigation 2. Capping `track_total_hits` restores block-max-WAND but
degrades `hits.total` to a `10000 (gte)` floor — a visible regression for API consumers.
The alternative: keep the total, but stop computing it in the scored request. Page-1 `q`
becomes two legs (in production, one `_msearch`): a scored top-k leg with
`track_total_hits: false` (full WAND) plus a non-scored count leg — either an exact count
in filter context (`size: 0`, request-cacheable) or a `random_sampler` estimate.

**Run.**
```sh
npm run benchmark -- experiment --name=count-split --profile --runs=20 --no-seed
npm run benchmark -- experiment --name=count-split --runs=20 --cold --no-seed
```

**Outcome (2026-07-30).** Measured — with a load-focused correction. Judged on **ES work**
(not wall-clock), the split with an *exact* count leg is roughly **load-neutral**: on the
heavy disjunction (~839k matches, cold) scored-exact 12–15.5 ms vs wand-hits 6–7 ms +
filter-count 8–9 ms — the same enumeration, just unscored and moved to a second request.
Exact counting is inherently O(matches); only three things genuinely shed load:

- **The cap** (`capped-hits`, `track_total_hits: 10000`): 12 → 7 ms (−42 %), top-20 identical
  — the max load reduction, at the price of the `10 000 (gte)` floor.
- **The sampler** (`random_sampler`): visits ~p·M docs instead of M. Cold: 3 ms at p=0.01
  (est. +0.7 %), 2 ms at p=0.001. On this small corpus fixed overheads dominate; the ratio
  vs full enumeration grows with match count, and sampling error *shrinks* (∝ 1/√(p·M)).
- **The shard request cache** on repeats: both count legs are `size: 0` (sampler is
  deterministic via fixed `seed`) → ~1 ms warm, a cache the scored request can never use.

The composite that follows: **hybrid** — one scored request with `track_total_hits: 10000`
(exact totals for the ≤10k-match majority, WAND active, nothing extra to run), and only on
overflow (`gte`) fire the sampler count leg. Load ≈ the pure cap plus a marginal p·M
enumeration on precisely the queries where an estimate is tightest; totals stay exact below
10k and ~1 % accurate above. Sampler accuracy measured: p=0.01 → +0.7 % (839k) / +1.1 %
(322k); p=0.001 → +5.9 % on 839k (too few samples below ~1M matches — pick p by corpus).
**ES 7.17 compatibility (2026-07-30).** Production runs ES 7.17.28; `random_sampler`
requires ES ≥ 8.2 and is NOT available there. The `rand-count` variant replaces it: every
data-fair line carries `_rand`, a uniform integer in [0, 1 000 000) assigned at index time
(`extensions.ts`), so an indexed BKD range filter `_rand < p·1e6` selects a stable p-sample
and leapfrogs the main query's iterator — works on any ES version. Measured equivalent to
`random_sampler`: 3 ms vs 3 ms cold on the heavy disjunction, estimate −1.6 % vs +0.7 % at
p=0.01. Bonus: deterministic per dataset (request-cacheable, estimates stable across pages);
corresponding caveat: one frozen sample per index, so per-dataset estimate bias is
correlated across queries (error still ∝ 1/√(p·M), re-drawn on each reindex). Numeric
`track_total_hits`, `hits.total.relation` and the `size: 0` request cache are all 7.0+.

**ES 7.17 validation run (2026-07-30, `es7-copy.ts` + `es7-check.ts`).** The 2M-row
bench-tall index was copied into a throwaway `ghcr.io/data-fair/elasticsearch:7.17.28`
container and the count-split variants re-run over plain HTTP (the v8 JS client refuses
7.x servers). Findings:

- ✓ `rand-count` works and returns the *identical* estimate as on ES 8 (same deterministic
  `_rand` slice): 1 ms warm (request cache) / 5 ms cold vs 15 ms for the cold exact count.
- ✓ `random_sampler` fails with `parsing_exception: Unknown aggregation` — as predicted.
- ✗ **Capping `track_total_hits` yields NO hits-leg speedup on 7.17**: heavy disjunction
  scored-exact 13.5–15 ms vs capped/wand 16 ms — Lucene 8.11's WANDScorer adds bookkeeping
  but skips nothing on this corpus, ending slightly SLOWER than the exhaustive scorer. A
  per-term-boost skew probe (`analyse population^4 transport^0.2`) confirms it's the engine,
  not just the corpus: ES 8.19 gains −58 % from the cap on that query (12 → 5 ms), ES 7.17
  gains nothing (16 → 17 ms). Lucene 9 (ES 8.x) substantially reworked disjunction WAND;
  Lucene 8.11 could not exploit even explicit score skew here. Caveat kept in view: the
  synthetic corpus (26 uniform words, tf 1–3, 3–6-word docs) has near-flat block-max
  impacts, the worst case for WAND; Elastic's own 7.0 benchmarks showed large disjunction
  gains on natural (Zipfian) corpora, so real prod data should sit somewhere between —
  unproven here.

**Scale run (2026-07-30, 6M rows / 2.5M-match disjunction, x3-duplicated indices on both
versions, cold `took` p50).** ES 8.19: scored-exact 21 ms → capped-hits 11 ms (−48 %) +
rand-count 5 ms ⇒ strategy 16 ms (−24 % cold, −41 % warm; hits leg alone −48 % once the
count is request-cached). ES 7.17: scored-exact 45 ms → capped-hits **51 ms (+13 %)** +
rand-count 10 ms ⇒ strategy 61 ms (**+36 % worse** cold, ~+18 % warm) — Lucene 8.11's
scorer-with-impacts path costs more than exhaustive scoring when nothing is skippable, and
the penalty grows with match count. Estimate accuracy at 2.5M matches: rand-count −1.6 %,
random_sampler −1.0 % (ES 8 only). Side-finding: on force-merged indices (0 deletes) both
versions answer *single-term* exact counts from `docFreq` metadata in ~0–1 ms
(`Weight#count` shortcut) — the counting problem is specific to multi-term/multi-field
disjunctions, which is exactly the production `q` shape.

Consequence for the strategy on prod 7.17: **superseded by §12** — the real-corpus run
showed the 7.17 regression above was corpus pathology (the synthetic uniform vocabulary is
WAND's worst case; on natural text the cap wins on both versions). Keep the synthetic
corpus as a stress test, not as the rollout verdict.

Caveats: 2M-row in-RAM single-shard corpus (ms-scale, run-to-run variance ±30 %; the
scored-vs-unscored gap should widen with real multi-field dis_max `q`); a 10M+ seed would
show the sampler asymptote honestly; the harness ran on ES 8.19 (Lucene 9) — Lucene 8.11's
WAND is the same design but absolute numbers on 7.17 will differ. Recorded in
`load-management.md` §9. Raw results:
`benchmark/results/experiment-2026-07-30T09-12-50-274Z.json` (warm + profile),
`experiment-2026-07-30T09-13-19-388Z.json` (cold), `experiment-2026-07-30T09-23-56-439Z.json`
(cold, incl. `capped-hits`).

---

## 12. Real-corpus validation — RNA, 3.3M rows of natural French text (2026-07-30)

Loaded `repertoire-national-des-associations` (opendata.koumoul.com, 3 289 936 rows —
`titre` / `objet` / `adresse_siege` / `nom_commune_siege`) into BOTH local ES versions via
`rna-load.ts`, with a prod-faithful mapping: keyword mains + `.text` (custom_french) +
`.text_standard`, `copy_to` `_search` catch-all, and the SAME per-row `_rand` on both
versions. Measured with `rna-check.ts`: `simple_query_string` over
`[_search, _search.text_standard]`, `size: 20` — exactly the production `q` shape.

**A. The `track_total_hits` cap works on both versions on natural text** (cold `took` p50;
top-20 identical to the exact baseline in every single case, on both versions):

| query | matches | ES 8.19 exact→capped | ES 7.17 exact→capped |
|---|---:|---|---|
| rue baudelaire | 1.43 M | 29 → 1 (−97 %) | 43.5 → 3 (−93 %) |
| association sportive | 1.26 M | 25.5 → 3 (−88 %) | 37.5 → 18 (−52 %) |
| club de football marseille | 2.81 M | 38 → 2 (−95 %) | 58 → 5 (−91 %) |
| comité des fêtes saint pierre | 2.25 M | 38.5 → 5 (−87 %) | 55 → 10 (−82 %) |
| association (single term) | 1.06 M | 20.5 → 2 (−90 %) | 30 → 4.5 (−85 %) |

This **reverses §11's hold-off recommendation for 7.17**: real Zipfian text gives WAND the
block-level score skew the synthetic corpus lacked. The weakest case (two very common
terms, "association sportive") still halves on 7.17. Absolute costs on the real corpus are
also ~3× the synthetic bench (multi-field `_search`, longer docs) — the strategy's
absolute savings grow accordingly.

**B. `_rand` sampled counts on the real corpus**: −1.36 % / −0.56 % error at p=0.01 on
1.4 M / 2.8 M-match queries; count leg 8–12 ms cold on both versions (vs 30–35 ms exact on
7.17); estimates byte-identical across versions (shared `_rand`).

**C. `minimum_should_match` family as a load knob** (the "rue baudelaire" idea — require
more terms so both scoring AND counting shrink, independently of engine optimizations):

- **Plain default msm=2: refuted again on real data.** With exact counting it helped only
  when it filtered hard (club-de-football 38 → 18 ms ES 8) and *hurt* otherwise
  (comité-des-fêtes 38.5 → 41 ms ES 8, 55 → 62 ms ES 7) — consistent with Inv 4/E3: the
  N-of-M scorer only earns its bookkeeping when the match set actually collapses.
- **Hard AND (`default_operator: and`)**: 1–5 ms everywhere (vs 29–58 ms OR-exact), totals
  become small and *meaningful* (512 instead of 1.43 M for "rue baudelaire"), but the
  visible page changes: 13–17 of OR's top-20 remain (the dropped docs are single-term
  matches — arguably noise, but it IS a semantics change).
- **rare-must (the retired `common_terms` / `cutoff_frequency` semantics, client-side)**:
  require the terms whose match count ≤ 2 % of the corpus, keep frequent terms
  scoring-only. Best quality/cost point when a clear rare pivot exists: 1–3 ms with
  **20/20** page overlap on club-de-football-marseille and 18/20 on rue-baudelaire.
  Degrades when no good pivot exists (comité-des-fêtes: only "pierre" qualifies → 14/20,
  10–18 ms). Preflight per-term counts cost 15–30 ms sequential — must be parallelized
  (`_msearch`) and/or cached per dataset (term counts are `docFreq`-shortcut cheap on
  merged segments).
- **Adaptive cascade (strict → relax while the page is short)**: on all five real queries
  the strictest level already fills 20 hits, so it settles in ONE pass at AND cost
  (1–5.5 ms). The relax pass only triggers on genuinely narrow queries, where the relaxed
  rerun is the query the user would have paid anyway. Quality = AND quality (13–17/20).
- **Reverse-adaptive (sample first, then tune msm, then execute)**: ONE `_msearch` of
  `_rand`-sampled counts at every msm level (all `size: 0`, request-cacheable) yields the
  full strictness spectrum — e.g. `[1, 59, 589, 4289, 22356]` for the 5-term query — which
  both PICKS the level and IS the display total. The sampler's blind spot (a level with
  < ~500 true matches samples 0–4 docs at p=0.01) is resolved by directly probing that
  level, cheap precisely because it's selective — and the probe returns an *exact* total
  (512, 261, 245 on the test queries). Measured end-to-end (preflight + probe + final,
  warm p50): 2–8 ms on ES 8 and 2–24.5 ms on ES 7 vs 22.5–59 ms baselines, with identical
  decisions, sampled arrays and totals on both versions (shared `_rand`). Estimate
  accuracy at the chosen level: −4.1 % (134 900 est vs 140 645 true from 1 349 sampled).
  Weak spot: when every term is common ("association sportive"), the chosen msm=2 final
  query itself is the cost (24.5 ms ES 7 — better than the 39.5 ms baseline but worse
  than plain or-capped at 17 ms); the spectrum itself provides the signal to detect this
  case (strictest-level estimate still ≫ cap) and fall back to or-capped. Side product:
  the spectrum is UI-grade information ("512 résultats avec tous les mots · ~135 000 avec
  au moins deux · ~1,4 M au total").

- **Cap-floor variant of adapt (the retained design)**: never tighten below the
  `track_total_hits` cap — pick the strictest level whose estimate ≥ cap; if none
  qualifies, keep plain OR (capped + estimate). Invariant: any search totalling < cap is
  byte-identical to today. Floor-chosen levels on the RNA queries: club-de-football →
  msm=3 (~14 900), comité-des-fêtes → msm=3 (~58 900), association-sportive → msm=2
  (~134 900), rue-baudelaire → unrestricted (msm=2 is only ~500). Decisions are always
  statistically confident (≥ ~cap×p ≈ 100 samples) → the probe step becomes unnecessary.
- **Query shape matters for the tightened final query**: `minimum_should_match` in
  scoring position weakens WAND (comité msm=3 capped: 12 ms ES 8 / **30 ms ES 7** vs
  plain or-capped 5 / 10.5). The right shape is **score broad, match strict**:
  `bool { must: [OR-scored clauses], filter: [same clauses with msm] }` — the non-scoring
  msm filter leads the conjunction, scores stay pure OR BM25 (page = OR's page restricted
  to the tightened set, maximal overlap by construction). Measured: comité 9 ms ES 8 /
  12 ms ES 7, club 5 / 10 ms — parity or better with plain or-capped on ES 7.

ES history note: ES *had* exactly this mechanism (`common_terms` query / `cutoff_frequency`),
deprecated in 7.3 and removed in 8.x on the grounds that BM25 + WAND made it unnecessary —
true for *scoring* but not for *counting*: WAND cannot cap an exact count, while msm-family
semantics shrink the counted set itself. The two levers are complementary, not competing:
cap+sample keeps today's OR semantics bit-identical (20/20 pages everywhere); msm-family
changes the result-set contract in exchange for meaningful totals and even lower cost.

Tools: `rna-load.ts` (loader), `rna-check.ts --node=… [--cold]` (measurement).

---

## 13. Implementation-cost audit — do the design benchmarks cover the shipped code? (2026-07-31)

The design benchmarks (§11–12) measured *design-shaped* bodies; the shipped implementation
differs in three ways that were re-measured with implementation-faithful shapes
(`buildQClauses`-like clauses, filters-agg probe, conjunction `_msearch`,
score-broad-match-strict main query) on the reloaded `bench-rna` corpus (3.29M rows),
with `request_cache=false` — the earlier warm probe numbers (0–1 ms) were shard-request-cache
flattery, and the config-derived sampling probability (sampleTarget/count, clamped) produced a
100k-doc slice where the benchmarks had measured 33k (p=0.01).

Uncached probe1 (filters agg, per-word counts + OR total), real corpus, by slice size:

| words | slice 100k | 33k | 20k | 10k |
|---|---:|---:|---:|---:|
| 2 | 4 ms | 2 | 2 | 1 |
| 4 | 6 ms | 3 | 2 | 1 |
| 8 | 16 ms | 8 | 6 | 4 |

probe2 (conjunction `_msearch`) is ~0 ms at every size (leapfrog on the rarest word); the
main query adds 1–15 ms. Even at the 100k slice the feature stays net-positive everywhere
(worst case 31 ms total vs 64 ms or-exact baseline). End-to-end through the real API at the
worst clamp (150k-row dataset → p=0.5, slice 75k, true default config): adapt 11.8 ms vs
count=exact 10.1 ms — roughly neutral, confirming the win is thinnest near the
minDatasetSize gate where exact counting is already cheap.

**Consequence — `sampleTarget` lowered 100000 → 20000**: probe1 drops to 1–6 ms across the
board, and the clamp zone disappears (p=0.5 would need a ≤40k-row dataset, below
minDatasetSize). Cost of the change: totalMarginPct ~doubles (mid-size result sets ±6→±10 %,
large ones ±1→±2 %) — honestly reported by the field either way; the boundary worst case is
governed by MIN_BOUNDARY_SAMPLES and unchanged. Raising sampleTarget back buys narrower
margins at linear probe cost.

---

## 14. `q_mode=adapt` filter semantics — AND-of-required vs OR-of-retained (2026-08-01)

The shipped adapt (#528) tightens the match set to a *conjunction* of the rarest words
("require the rarest, ignore the rest"), which is stronger than what we tell users ("some
words were ignored") and stronger than the plan's own wording ("excludes from filtering the
most common query words"). Re-evaluated against the natural reading — filter = **OR of the
retained words**, i.e. the plain search minus the docs that match *only* ignored words —
on the reloaded `bench-rna` corpus (3 289 936 docs, ES 8.19.9 + ES 7.17.28, shared
`_rand`), implementation-faithful shapes, request cache cleared before every measured run
(§13 methodology), shipped config on this corpus (p = 0.01, cap = 10 000,
floorSample = 120). Tool: `rna-adapt-or.ts`. Variants:

- **shipped-and** — faithful port of the merged design (filters-agg probe, conjunction
  `_msearch` of rarest-prefix candidates, strictest above the cap floor).
- **or-capfloor** — same strictest-first cap-floor rule transplanted to OR-land: ignore
  the most frequent words, as many as possible while the *retained union* stays ≥ floor.
  Union counts are needed only when bounds can't decide: union ≥ max(solo) qualifies a
  candidate outright, sum(solo) < floor disqualifies — probe2 vanishes in most cases.
- **or-noise2pct / or-noisecap** — fixed noise thresholds (solo count > 2 % of corpus /
  > cap) instead of the cap-floor rule; retained union may fall below the cap.

Decisions and end-to-end cost (probe1+probe2+main `took`, warm p50; cold runs and ES 8
agree in ranking — full tables in the script output):

| query | shipped-and | or-capfloor | e2e ES 7 (and → or) | e2e ES 8 (and → or) |
|---|---|---|---|---|
| rue baudelaire | unrestricted (~1.44 M) | nothing ignorable (~1.44 M) | 16 → 25 | 11.5 → 15 |
| association sportive | require **both** (~140 k) | ignore `association` (~328 k) | 54 → 35 | 31 → 18.5 |
| club de football marseille | require `football` (~44 k) | retain `football` (~44 k) | 32 → 22.5 | 15.5 → 11 |
| comité des fêtes saint pierre | require `pierre` (~64 k) | retain `pierre` (~64 k) | 73.5 → 32 | 28 → 16 |
| les amis de la bibliothèque | **unrestricted** (~3 M) | ignore `de,la,les` (~88 k) | 30 → 47 | 14.5 → 19.5 |

Findings (decisions identical across ES versions in every case):

1. **Fidelity: top-20 identical to or-exact in every cell, both designs, both versions.**
   §12-C's rare-must degradation (14–18/20) came from putting requirements in scoring
   position (`must`), not from the tightening itself — score-broad-match-strict restores
   the full page. Page-1 fidelity therefore does NOT discriminate the two designs; the
   difference is the *enumerable set* (pagination, exports, aggregations).
2. **When the chosen candidate is a single word the two designs coincide exactly** (3 of
   5 queries, incl. the no-op). They diverge in both remaining cases, both times in OR's
   favour: on association-sportive AND silently intersects (140 k — excludes 188 k
   single-word matches from the enumerable set, contradicting the "ignored" message)
   where OR ignores the corpus's own noise word and keeps all `sportive` matches; on
   les-amis AND finds **no qualifying conjunction and gives up** (unrestricted, ~3 M)
   where OR's richer candidate lattice still shrinks the set 34× (~88 k).
3. **Cost: OR is cheaper wherever the designs coincide or AND over-tightens** (73.5 → 32
   on comité ES 7 — the conjunction `_msearch` alone cost 39 ms; the OR bounds shortcut
   eliminated probe2 in 3 of 5 queries). OR pays more only where it works harder
   (les-amis 30 → 47 but delivers ~88 k vs nothing; baudelaire 16 → 25 to *conclude*
   no-op, bounded by one extra `_msearch`). Everything stays well under the or-exact
   baselines (28–89 ms ES 7).
4. **The OR filter is never slower than the AND filter in the main query** — association
   sportive ES 7: 22–25 ms vs 36–38 ms. A short disjunction over mid-frequency postings
   beats leapfrogging two ~1 M-doc iterators.
5. **Fixed noise thresholds refuted.** solo > cap (0.3 % of this corpus) declares every
   word noise on 4/5 queries → no relief at all; 2 %-of-corpus misses the
   association-sportive relief and can tighten below the cap on sampling noise: les-amis
   retained `bibliothèque` sampled 101 < floor while the TRUE count is 10 097 ≥ cap —
   exactly the boundary noise ADAPT_FLOOR_SAFETY exists to absorb. The cap-floor
   strictest-first rule transplants to OR unchanged and keeps the never-below-cap
   invariant intact.

**Consequence: reimplement `q_mode=adapt` with OR-of-retained filtering** — same probe1,
bounds-guided union counts instead of conjunction counts, filter = single non-scoring
`should` over the retained words, pagination pinned by a `q_ignored` param (the ignored
words — the complement of today's `q_required`, whose name stops being accurate once
nothing is conjunctively required). Semantics finally match the user-facing message: the
result set is the plain OR search minus the docs that only matched ignored words, scores
and page 1 unchanged.

---

## 15. Is the `keyword_repeat` single-field analyzer worth it? (2026-08-05)

> The experiment and spike code for §15/§15.b/§15.c lived on the working branch and was not
> merged; the measured results are summarized here.

Targets the indexing-rework question behind the `keyword_repeat` spike:
today every text column carries TWO analyzed sub-fields — `.text` (custom_french, stemmed) and
`.text_standard` (standard, unstemmed, whose reason to exist is that `q_mode=complete`'s
mid-typing prefix clause must not stop matching once a word is stemmed away from its surface form.
The candidate replaces both with ONE field analyzed by `custom_french_repeat` =
`[french_elision, lowercase, keyword_repeat, french_stop, french_stemmer, remove_duplicates,
asciifolding]` (filter order and its rationale copied verbatim from the spike), which emits the
surface AND the stemmed token at every position.

**Hypothesis.** One repeat field costs less than dual's two fields (it drops stopwords once instead
of indexing them with positions in `.text_standard`, and dedupes self-stemming tokens), while
recovering dual's prefix/exact-form correctness — and collapsing the production `q` clause pair into
a single SQS clause makes the default query cheaper too.

**Run.**
```sh
npm run benchmark -- experiment --name=text-analyzer --runs=20 --profile --no-seed
npm run benchmark -- experiment --name=text-analyzer --runs=20 --profile --cold --no-seed
```
The experiment builds its own indexes (`benchmark-text-analyzer-{dual,single,repeat}`): 300k docs,
two text columns (title ~12 words, description ~50 words), identical docs across variants, 1 shard,
force-merged to 1 segment, `request_cache=false`, `track_total_hits: true` (prod page 1).

**Corpus.** The harness generator emits 3-6 word bags from a 26-noun list — zero stopwords, zero
inflection — on which the three analyzers would be indistinguishable. So the experiment carries its
own corpus: 170 natural French open-data sentences with
commune / organisation / theme / year slots, picked with a mild Zipfian skew. Measured: 28.2%
surface stopword density, **37.1% of tokens removed by `french_stop`**, 59.7% inflected-suffix
share, and **`keyword_repeat` genuinely doubles 80.7%** of the positions that survive stopping.

**Outcome. Size: the candidate is real but modest — and the fanout win is the point, not the bytes.**

| arm | store | analyzed fields (`_disk_usage`) | inverted index | Δ analyzed vs dual |
|---|---:|---:|---:|---:|
| dual (today) | 118.6 MB | 49.0 MB | 47.9 MB | — |
| single (floor) | 89.9 MB | 20.4 MB | 19.8 MB | −58.5% |
| repeat | 105.6 MB | 36.1 MB | 35.5 MB | **−26.5%** |

Store Δ is only −10.9% because `_source` (60.97 MB, byte-identical in all three) dilutes it — the
analyzed portion is the honest number. Per field: `description.text` 16.65 MB (single) → 29.72
(repeat) vs dual's 16.65 + 23.34 = 39.99. Repeat sits at **+77% over the single-field floor**, i.e.
it buys back dual's correctness for about half of what dual's second field costs.

**Query cost: the clause collapse does NOT pay for itself — the doubled *query* eats it.**
`took` p50, 20 runs, warm ≈ cold throughout (the corpus is memory-resident):

| shape | dual | single | repeat | repeat-frq |
|---|---:|---:|---:|---:|
| default q, 3 terms, 143k hits | 6 ms | 4–5 ms (−17..33%) | 7 ms (**+17%**) | 4–5 ms (−17..33%) |
| `q_mode=complete` prefix `logem*`, 52k hits | 1–2 ms | 0 ms / **0 hits** | 1–2 ms (±0%) | 1–2 ms (±0%) |
| quoted phrase, 4 terms, 56k hits | 7 ms | 7 ms | 14.5 ms (**+107%**) | 7 ms (±0%) |

A `repeat` field is analyzed with `custom_french_repeat` at SEARCH time too, so every query position
becomes a 2-term SynonymQuery (and, for a phrase, a MultiPhraseQuery): one collapsed clause over
doubled terms costs as much as dual's two clauses on the default query, and **twice as much on the
positions path**. The `repeat-frq` arm — same index, query analyzed with plain `custom_french` — is
the fix, and it is decisive: **−17..33% vs dual on default q, parity on phrase, parity on prefix,
with identical totals and top-20 on all three shapes**. In production terms that is a
`search_analyzer` on the field (or the query analyzer on the clause): index with repeat, search with
custom_french, and only the startsWith clause needs the surface terms the repeat index holds.

**Sanity checks (both PASS, run every time the indexes are built).**
- Stemmed recall: repeat == dual on all 5 probes ("logements" 52 221, "communes" 99 200, …) —
  and repeat-frq matches too, so the search-analyzer fix costs no recall.
- Mid-typing prefix ladder (every prefix of length ≥ 2): **repeat and repeat-frq never return zero**.
  `single` collapses exactly as predicted (`logem…logements` and `ass…associations` all zero —
  this is why `.text_standard` exists). Unexpected: **dual's ladder is itself broken on accented
  words** — `.text_standard` is `standard`, which does not asciifold, so every ASCII prefix of
  "équipements" (`eq`, `equ`, … `equipements`) returns zero on dual and matches on repeat. The
  candidate is strictly *more* correct than today's shape here.

**Caveats.** 170 sentences over 300k docs gives natural per-document French but a flatter
term-frequency curve than a real corpus, so absolute posting sizes are optimistic for every arm
equally; ES `took` is integer-millisecond, so the 1–2 ms prefix numbers are resolution-bound (the
e2e p50 and `profile` totals in the JSON discriminate them). A parallel dev spike attacked the same
question at 50k docs with an independent corpus — the two agreed on the size direction.

Results: `benchmark/results/experiment-2026-08-05T08-57-28-756Z.json` (warm + profile),
`experiment-2026-08-05T08-57-34-808Z.json` (cold). Indexes are kept and reused on the next run
(same convention as the seeded presets); drop them with
`curl -XDELETE $ES/benchmark-text-analyzer-\*`.

---

## 15.b Does WIDE fanout flip the naive `repeat` shape's sign? (2026-08-05)

Follow-up to §15, at the scale that matters for the decision it feeds. The repo owner has since
picked the SIMPLE shape as the preferred candidate for the indexing rework: one `.text` field per
column, analyzed with `custom_french_repeat` for BOTH indexing and search — no `search_analyzer`
override (`repeat-frq`'s fix), no extra boost clause. §15 measured 2 text columns, where that
"naive" shape was already worse than dual (+17% default q, **+107% phrase**). But production `q`
queries every text column at once (`buildQClauses`, `api/src/datasets/es/operations.ts`): dual's
`fields` array is 2N entries (N `.text` + N `.text_standard`) split across TWO bool/should clauses,
naive's is N entries in ONE clause. At N=2 that collapse is invisible; at a realistic wide dataset
(N=40, the `wide-text` preset's shape) it could plausibly pay for itself. It does not.

**Setup** (§15's corpus reused over 40 columns — same SENTENCES, same slot-filling, spread over 40
independently-generated columns instead of a title+description pair, 1-2 sentences each). 100k
docs, 1 shard, force-merged to 1 segment, same `waitForStableStore` flush-and-poll fix and
`request_cache:false`/`track_total_hits:true` production page-1 shape as §15. Four physical
indexes:

| shape | mapping | serves |
|---|---|---|
| `dual` | N × `{text: custom_french, text_standard: standard}` | `dual` (today) |
| `dual-catchall` | dual's mapping + `copy_to: _search` on every column, `_search: {text: custom_french, fields.text_standard: standard}` | `dual-catchall` (today, wide dataset) |
| `repeat` | N × `{text: custom_french_repeat}` | `repeat` (naive) + `repeat-frq` (query analyzed with plain `custom_french`) |
| `repeat-catchall` | repeat's mapping + `copy_to: _search`, `_search: {text: custom_french_repeat}` (one field) | `repeat-catchall` + `repeat-catchall-frq` |

Run:
```sh
npm run benchmark -- experiment --name=text-analyzer:wide-fanout --runs=20 --rows=100000 --profile --no-seed
npm run benchmark -- experiment --name=text-analyzer:wide-fanout --runs=20 --rows=100000 --cold --no-seed
```

**Verdict: no, the fanout does not flip the sign. The naive shape loses on every measured query
type, at every fanout regime (bare per-column AND catch-all), by roughly the same margins §15 found
at 2 columns. Only `repeat-frq` (a `search_analyzer` override) wins.**

`took` p50, 20 runs, warm ≈ cold throughout (identical within 1ms on every arm — corpus is
memory-resident at 100k docs same as §15's 300k):

| shape | dual | repeat (naive) | repeat-frq |
|---|---:|---:|---:|
| default q "logements sociaux commune", 99 965 hits, 40 per-column fields/clause | 23 ms | 28 ms (**+21.7%**) | 15 ms (−34.8%) |
| default q "associations sportives", 88 077 hits | 10 ms | 11 ms (+10.0%) | 6 ms (−40.0%) |
| default q "equipements sportifs communes", 99 964 hits | 21 ms | 27 ms (+28.6%) | 14 ms (−33.3%) |
| catch-all q "logements sociaux commune" (constant 1-2 fields regardless of N), 99 965 hits | 8 ms | 9 ms (**+12.5%**) | 5 ms (−37.5%) |
| phrase "sont publiees chaque annee", 91 458 hits | 47 ms | 87.5 ms (**+86.2%**) | 47 ms (±0%) |
| `q_mode=complete` prefix "logem*", 89 726 hits | 5 ms | 5 ms (±0%) | 4 ms (−20%, noisy at this resolution) |

The three default-q probes were picked to vary the match-set shape, but all three land on
80,000-100,000 hits out of 100k docs — spreading a French corpus over 40 independent columns means
almost every document contains *some* column matching a common word, so this is closer to a
match-everything scan than a selective query. That is a fair worst case for the question being
asked (it stresses raw per-hit scoring cost, where block-max-WAND has the least to skip), but it
means these numbers should not be read as "typical" `q` cost — see search-catchall-curve (§6) for
the cost curve at realistic selectivity.

**The catch-all row is the decisive evidence against the "field-count fanout is the real cost"
reading of §15.** Catch-all already collapses the field count to near-nothing (2 fields dual-catchall
vs 1 field repeat-catchall — nothing left for wide fanout to save), and naive `repeat-catchall`
*still* costs +12.5% over `dual-catchall`, for the same reason §15 found at 2 raw columns: a
`repeat`-mapped field is analyzed with `custom_french_repeat` at search time too, so every query
position becomes a 2-term SynonymQuery — that doubling costs more than the field-count halving
saves, whether the field count is 40, 2, or (via catch-all) 1. The wide per-column rows (+10..+29%)
and the catch-all row (+12.5%) tell the same story at very different absolute field counts: the
clause-count collapse is real but structurally smaller than the query-side doubling it's paired
with, at any fanout. `repeat-frq` removes the doubling (query analyzed with plain `custom_french`)
and wins by the same −33..−44% margin in both regimes — consistent with §15's 2-column −17..−33%,
slightly larger here because the per-column regime has more fields to save on.

**Phrase confirms the same split as §15, worse in absolute terms at width:** naive's
MultiPhraseQuery-over-doubled-positions cost (+86.2%, essentially §15's +107% again) is unaffected
by clause count — a phrase query was always a single clause on both shapes, at 2 columns or 40 —
and `repeat-frq` is again the fix (parity). **Prefix is a wash on all three arms**, as at 2 columns:
`q_mode=complete`'s startsWith clause was already single-clause on both dual (`.text_standard`) and
repeat (`.text`), so there was no collapse to win there in the first place — the 5 ms/4 ms spread is
resolution noise (`took` is integer-millisecond; e2e p50 in the JSON — 6.2–6.7 ms across all three —
confirms parity).

**Size (40-col confirmation of §15's number):**

| shape | store | analyzed (`_disk_usage`) | inverted | `_search` field |
|---|---:|---:|---:|---:|
| dual | 630.7 MB | 210.2 MB | 202.6 MB | — |
| dual-catchall | 863.3 MB (+36.9%) | 210.2 MB (−0.0%) | 202.5 MB | 232.4 MB |
| repeat | 573.1 MB (−9.1%) | 152.7 MB (**−27.4%**) | 148.8 MB | — |
| repeat-catchall | 748.9 MB (+18.7%) | 152.7 MB (−27.4%) | 148.8 MB | 175.5 MB |

**−27.4%** analyzed-portion vs dual, matching §15's 2-column −26.5% almost exactly — the size win is
scale-invariant, as expected (it's a per-token property of the analyzer, not a fanout effect).

**Top-20 ordering (item 3): none of the three probes rank identically on any arm vs dual — expected,
not a bug.** Overlap of the top-20 id sets with dual's:

| probe | repeat ∩ dual | repeat-frq ∩ dual |
|---|---:|---:|
| logements | 15/20 | 11/20 |
| associations | 16/20 | 15/20 |
| equipements | 12/20 | 10/20 |

Neither candidate arm has a second scored clause — dual's bool/should sums TWO clause scores
(`.text` stemmed + `.text_standard` raw) for any doc matching both, which is real extra scoring
signal neither `repeat` nor `repeat-frq` (one clause) carries. That accounts for most of the
reordering, and it is not specific to `repeat-frq` losing "intrinsic exact-boost" from
`keyword_repeat`'s doubled positions — if anything, naive `repeat` tracks dual's order marginally
*better* than `repeat-frq` on 2 of 3 probes (43/60 ids in common across the three probes vs 36/60),
consistent with the doubled surface-form term at each position recovering a sliver of the exact-match
weight that `repeat-frq`'s single stemmed term discards entirely. Neither is dual's order — a
migration to either shape is a genuine (small) ranking change, not just a cost change.

**Mixed-fleet union check (item 4, compat during a rolling migration): PASS.** One search across
`[benchmark-text-analyzer-wide-dual, benchmark-text-analyzer-wide-repeat]` with the union field list
`['*.text', '*.text_standard']`: `_shards.failed: 0/2`, 186 684 merged hits, both indexes
contributing hits, no errors. `indices.validateQuery(explain:true)` per index confirms *each side
resolves its own analyzer independently and correctly* in the same multi-index request — dual's
explanation carries `col_i.text:loge` (stemmed, `custom_french`) alongside `col_i.text_standard:logements`
(raw, `standard`); repeat's carries `Synonym(col_i.text:loge col_i.text:logements)` per column (the
doubled `custom_french_repeat` term, since the union query passes no analyzer override and each
index's own field mapping wins). `.text_standard` simply has no match on the repeat side — no error,
no cross-contamination. A rolling per-dataset migration from dual to repeat is safe to query across
during the transition.

**Caveats.** Same corpus caveat as §15 (170 sentences, flatter TF curve than a real corpus) — worse
here because 40 independent draws per doc pushes match rates to 80-100k/100k, closer to a full scan
than typical `q` selectivity; treat the default-q absolute numbers as a stress case, not a typical
one. `took` remains integer-ms; prefix's ±1ms spread is at the resolution floor.

Results: `benchmark/results/experiment-2026-08-05T09-47-58-877Z.json` (warm + profile),
`experiment-2026-08-05T09-48-39-052Z.json` (cold). Same index-reuse convention as §15; drop with
`curl -XDELETE $ES/benchmark-text-analyzer-wide-\*`.

---

## 15.c Cost of an optional exact-match boost clause on the `frq` shape (2026-08-05)

Follow-up to §15.b, now that `frq` (`repeat` index, query analyzed with plain `custom_french` — the
search-analyzer fix) is the shape actually picked for the indexing rework: one `.text` field per
column, indexed with `custom_french_repeat`, searched with `custom_french` (in production this is a
mapping-level `search_analyzer`; the experiment reaches identical analysis via the query-time
`analyzer` param, so no new index shape is needed — same `repeat` index as §15/§15.b). Open question:
is an OPTIONAL query-side exact-match boost clause worth adding, and at what cost?

**The clause.** A `should` clause on the SAME `col*.text` fields, analyzed with a new
`custom_french_exact` (elision + lowercase + asciifolding — NO stop, NO stemmer),
weighted with `boost`. It targets the FOLDED SURFACE token
`custom_french_repeat`'s keyword-marked copy already indexes (that copy is
never stemmed but IS lowercased/elided/asciifolded). Bare `standard` would be wrong here: it
lowercases but does not asciifold, so an accented query term would never hit the repeat index's
folded postings — confirmed empirically (`_analyze`): `custom_french_exact` on `"Équipements"` emits
one token, `equipements`, matching the index's own folded surface posting; `custom_french_repeat` on
the same text emits `equipements` AND the stem `equip` at that position.

**Hypothesis.** As an independent `should` clause, its max contribution to a doc's score is bounded
by `boost`. Block-max WAND pruning should therefore make a small weight nearly free — but only in a
shape where pruning can actually engage. Data-fair's own page-1 shape (`track_total_hits: true`)
forfeits WAND entirely (§2), so the same clause on the production shape should cost close to its
full, unpruned weight regardless of `boost`.

**Setup.** Same `repeat`-shaped wide index (100k docs, 40 columns) as §15.b — no new index shape.
`custom_french_exact` was added to the harness's shared repeat analysis settings, which
**forced a real rebuild**: analysis settings can't be hot-reloaded onto an open index, and the
harness's index-reuse check was previously doc-count-only — an index built before this change would
have been silently "reused" without the new analyzer, and every exact-clause query would 400 with an
analyzer-not-found error. Fixed in the harness itself: its build step now
also checked for the `custom_french_exact` analyzer alongside the doc-count check, so a
settings change forces the same automatic rebuild a doc-count change already did — no manual
`curl -XDELETE` step required. All 4 wide indexes (dual, dual-catchall, repeat, repeat-catchall) were
rebuilt once as a result of this run (100k × 40 cols each, 85-165s per index).

Five arms per probe, all on the SAME `repeat` index:
- `dual` — today's shape, ceiling/reference (unchanged from §15.b)
- `frq` — `repeat` index, query analyzed with plain `custom_french` — the production candidate,
  floor (no exact clause)
- `frq+boost^1.0` / `^0.5` / `^0.2` — the `frq` clause plus an independent `should` exact clause at
  that weight

Each measured under BOTH shapes, to isolate the WAND effect from the boost weight itself:
- **prod** — `size: 20, track_total_hits: true` (today's page-1 request; §2's WAND-forfeiting shape)
- **topk** — `size: 20, track_total_hits: false` (pruning can engage)

Run:
```sh
npm run benchmark -- experiment --name=text-analyzer:wide-fanout:boost-cost --runs=20 --rows=100000 --profile --no-seed
npm run benchmark -- experiment --name=text-analyzer:wide-fanout:boost-cost --runs=20 --rows=100000 --cold --no-seed
```

**Outcome: the hypothesis holds — but only in the shape where pruning can engage, and this corpus
has an important twist on what "engage" means here.**

`took` p50, 20 runs, warm (cold within 1-5ms of warm on every arm and every shape — not a caching
artifact, see caveats).

Prod shape (`track_total_hits:true` — today's production shape, WAND forfeited by design, §2):

| probe (hits) | dual | frq | frq+boost^1.0 | frq+boost^0.5 | frq+boost^0.2 |
|---|---:|---:|---:|---:|---:|
| logements (99 965) | 22.5 ms | 16.0 ms (−28.9%) | 21.0 ms (−6.7%) | 22.0 ms (−2.2%) | 23.0 ms (+2.2%) |
| associations (88 077) | 10.0 ms | 6.0 ms (−40.0%) | 10.0 ms (±0%) | 10.0 ms (±0%) | 10.0 ms (±0%) |
| equipements (99 964) | 21.0 ms | 14.0 ms (−33.3%) | 24.0 ms (+14.3%) | 25.0 ms (+19.0%) | 24.0 ms (+14.3%) |

Top-k shape (`track_total_hits:false` — where WAND pruning can engage):

| probe | dual | frq | frq+boost^1.0 | frq+boost^0.5 | frq+boost^0.2 |
|---|---:|---:|---:|---:|---:|
| logements | 280.5 ms | 117.5 ms (−58.1%) | 261.0 ms (−7.0%) | 168.0 ms (−40.1%) | 176.5 ms (−37.1%) |
| associations | 95.0 ms | 31.0 ms (−67.4%) | 93.0 ms (−2.1%) | 51.0 ms (−46.3%) | 52.0 ms (−45.3%) |
| equipements | 232.5 ms | 115.0 ms (−50.5%) | 279.0 ms (+20.0%) | 186.5 ms (−19.8%) | 194.0 ms (−16.6%) |

**In the prod shape, boost cost is flat and close to dual at ANY weight.** `boost^0.2` (+2.2%, ±0%,
+14.3%) is barely distinguishable from `boost^1.0` (−6.7%, ±0%, +14.3%) — no weight is "cheap" here.
That is the predicted signature of a shape that forfeits WAND: the exact clause must be fully scored
for every candidate regardless of how small its maximum possible contribution is, so adding it at all
buys back roughly all of dual's cost. Confirmed independently of the harness: re-running the bare
`frq` query with raw `curl` at `track_total_hits:true` vs `false` on the same index (five runs each,
`request_cache=false`) gave 13-19ms vs 112-130ms — the harness numbers are not an artifact of the
Node ES client.

**In the top-k shape, cost drops monotonically as the weight shrinks, toward the `frq` floor.**
`boost^1.0` sits close to (or, once, above) `dual` (−7.0%, −2.1%, +20.0%) — paying almost dual's full
second-clause cost — while `boost^0.5` and `boost^0.2` drop sharply (−37..−46%), approaching but not
reaching `frq`'s floor. This is the WAND signature the hypothesis predicted: at `boost^0.2` a block
whose exact-clause contribution cannot possibly change the top-20 gets skipped cheaply; at `boost^1.0`
it usually still could, so it can't be.

**Caveat that must travel with these numbers: on THIS 40-column corpus, the top-k shape's absolute
cost is 5-12× HIGHER than the prod shape's, for every arm including `dual` and `frq` — the opposite
of what "WAND pruning available" naively suggests.** This is the flip side of the "match-everything"
caveat §15.b already flagged for this corpus (spreading it over 40 independent columns pushes match
rates to 80,000-100,000 of 100,000 docs): when almost every document matches, block-max WAND has
almost nothing to *skip*, but it still pays the bookkeeping cost of tracking block-max scores and a
competitive-score threshold across a 40-field, multi-term disjunction — pure overhead with no payoff.
Confirmed directly with `curl` outside the harness (bare `frq` clause: 13-19ms at
`track_total_hits:true`, 112-130ms at `false`, same index, five runs each — see above). **The
boost-weight GRADIENT within the top-k shape (§15.c's actual question) is real and holds regardless of
this** — a low-weight second clause still gets pruned cheaply relative to a high-weight one, on top of
whatever the shape's own baseline costs — but the top-k shape's absolute numbers here should not be
read as "the fast option" on this corpus; on a realistically selective query (§6's cost curve) it very
likely would be, and this experiment's role is only to isolate the weight-dependent gradient, which it
does cleanly.

**Ordering (one probe, "logements"): `frq+boost^0.2` reorders vs bare `frq` but doesn't reshuffle
wholesale — 17/20 ids in common, order differs on the rest.** The three ids `frq` alone surfaces that
`boost^0.2` drops are replaced by three others the exact clause's small extra score signal promotes —
a real, modest ranking effect, consistent with §15.b's observation that neither `repeat` nor
`repeat-frq` alone carries a second scored clause; the boost buys a sliver of that back.

**Sanity check: PASS.** Query `"Équipements"` with `custom_french_exact` on the `repeat` index (probe
docs found by scanning the same deterministic corpus the index was built from, not hardcoded ids):
- match probe `rec-0.col10` ("...recense les équipements publics...", plural, the exact folded form)
  — matched by both the exact clause AND the frq clause.
- non-match probe `rec-21.col35` ("...taux d'équipement des ménages...", singular only, no plural
  anywhere in the doc) — matched by the frq clause (stems both to the same root, `equip`) but NOT by
  the exact clause.

Confirms the exact clause matches the folded surface token specifically and does not blur across
inflections the way the stemmed `frq` clause does — the intended query-side complement to the repeat
index's stored postings, verified against real corpus documents rather than synthetic strings.

**Caveats.** Same corpus caveat as §15.b (170 sentences, flatter TF curve, near-total match rate at 40
independent columns) — here it additionally explains the top-k/prod absolute-latency inversion above.
`frq+boost^1.0` occasionally lands ABOVE `dual` (equipements-topk: +20.0%) — plausible noise at this
resolution (single-digit-percent deltas on an integer-millisecond clock) compounded by a
probe-specific exact-clause match cardinality; treat single-probe outliers as noise, the three-probe
direction (weight down ⇒ cost down, in the top-k shape only; flat and close to dual in the prod shape)
as the signal.

Results: `benchmark/results/experiment-2026-08-05T12-40-45-125Z.json` (warm + profile),
`experiment-2026-08-05T12-42-22-551Z.json` (cold). Same index-reuse convention as §15/§15.b — the four
wide indexes were rebuilt once for the new analyzer (see Setup); subsequent runs reuse them. Drop with
`curl -XDELETE $ES/benchmark-text-analyzer-wide-\*`.

---

## 16. `q_mode=complete` — ranking review & candidate fixes (2026-08-06)

Follow-up to the §15 family: the keyword_repeat work verified (via `_explain`) that
`complete` mode's prefix matching is constant-score. This investigation reviews the mode
end to end — what ordering it actually produces, what it costs, and what ranked
alternatives would cost — on both a real API-seeded dataset and a purpose-built
referential corpus. Code: `src/complete-check.ts` (live API+ES probe) and
`src/experiments/complete-ranking.ts` (self-built-index experiment, §15 convention —
the `Experiment` interface gained an optional `prepare` hook for raw-ES indexes).

**Part A — live verification (`complete-check.ts`, bench-small seeded at 300 rows through
the dev API, real post-#534 new-shape index).** The raw-ES reproduction of
`buildQClauses`' complete-mode body matches the `/lines` API exactly (identical totals
AND identical scores on all four probes) — the findings below are production behavior,
not a harness approximation.

| probe | complete total | top-12 distinct scores | simple total |
|---|---:|---:|---:|
| `comm` (mid-typing) | 144 | **1** (all 2.0) | **0** |
| `commune` (full word) | 77 | 8 | 77 |
| `ecol` (mid-typing) | 87 | 10 | 87 |
| `commune tour` | **142** (widens!) | 10 | 77 |

Three production facts:

1. **Mid-typing ranking is constant.** `_explain` for `comm`: `sum of: 1.0 text2.text:comm*
   + 1.0 text1.text:comm*` — the sqs prefix clause rewrites to constant-score per field,
   summed. Every matching row scores identically; the page order is the `_score` tie-break —
   `_updatedAt desc, _i desc` on REST datasets (most-recently-written rows first), `_i` asc
   (file row order) otherwise. An autocomplete over a referential returns "the first/latest
   rows whose text contains a token starting with what you typed", not the best completions.
2. **Scoring flickers keystroke by keystroke.** `ecol` IS scored (10 distinct) — not because
   prefix ranking works but because "ecol" happens to be the `light_french` stem of «école»,
   so the *plain* clause matches. Same for `commune`. But `comm` is no stem → constant. The
   stems are unpredictable (`_analyze`: «Marie» → `mar`, «marché» → `march`, «Marseille» →
   `marseil`), so as the user types, the suggestion order oscillates between real scoring and
   arbitrary row order at stem-coincidence boundaries.
3. **Multi-word queries widen instead of narrowing.** The prefix clause `commune tour*` is an
   OR (`simple_query_string` default): 77 hits for `commune` grows to 142 — the opposite of
   what an autocomplete user expects as they keep typing. Page-1 still looks right (docs
   matching both words sum both clauses and outrank), but the match set — what
   aggregations/facets/exports/totals see — is the union.

**Part B — cost & candidate-fix A/B (`complete-ranking` experiments).** Self-built index
`benchmark-complete-ranking`: 200k docs, 1 shard, force-merged; a referential-flavored
corpus (establishment `label` = «{type} {commune}», `commune` drawn Zipfian from 78 names
with deliberate prefix families — mar → Marseille/Martigues/Marché/Mairie/Saint-Martin/
Sainte-Marie…, comm → Commercy/Communay/commune/commerce —, French-sentence `description`,
keyword `category`, integer `year`); mapping is the exact new-shape `esProperty` output and
the analysis settings are transcribed from `indexBase`. Arms: production complete body
(baseline), its prefix clause alone, production simple-mode body, `multi_match bool_prefix`,
per-field `prefix` with `rewrite: top_terms_blended_freqs_1024` (ranked-prefix), baseline +
scoring-only value tiers (`term`^8 / value-`prefix`^4 on `label/commune.keyword_insensitive`),
and the aggregation alternative (prefix filter + `terms` agg on `label` ordered by `_count`,
`request_cache: false` since a `size:0` body is shard-request-cacheable and the hits arms
are not).

`took` p50 ms, 20 runs, warm (`experiment-2026-08-06T15-39-06-000Z.json`):

| arm | `mar` (124 682) | `comm` (108 905) | `marseille` (40 696) | `saint mar` (152 422) |
|---|---:|---:|---:|---:|
| complete-today | 4.0 | 3.0 | 3.0 | 7.0 |
| prefix-only | 4.5 | 2.0 | 2.0 | 5.5 |
| simple-mode | 0.0 (1 015 hits) | 0.0 (**0 hits**) | 4.0 | 4.0 (49 655) |
| bool-prefix | 5.0 | 3.0 | 2.0 | 6.0 |
| ranked-prefix | 9.0 (**+125%**) | 3.0 | 2.0 | 11.0 (**+57%**) |
| tiered | 5.0 | 3.0 | 4.0 | 7.0 |
| agg-popularity | **2.0** | **2.0** | **1.0** | **2.0** |

Ranking evidence (top-5 labels + distinct-score count in the top-20, printed by
`printRankingEvidence`):

- **complete-today**: 1 distinct score on every probe. For `mar` the top-20 is whatever rows
  the tie-break yields — here «…Sainte-Marie» rows, because «Marie» stems to `mar` and the
  plain clause adds an identical constant on this uniform corpus. Order conveys nothing.
- **bool-prefix**: identical constant behavior (1 distinct score) at the same cost —
  confirms from the query side what §15/T9 found from the index side (`index_prefixes`/SAYT):
  ES has no cheap ranked-prefix primitive; `bool_prefix`'s prefix leg is constant-score too.
- **ranked-prefix** (`top_terms_blended_freqs_1024`): the only arm whose *scores* respond to
  the prefix expansion — but on a short-label corpus it still collapses to 1 distinct score
  (docs match the same expanded terms with TF=1), ranks by "how many mar\*-terms does the doc
  contain" («Marché couvert Marseille» first — 2 expansions), and costs up to +125%. Blended
  IDF also ranks *rare* completions above common ones — backwards for autocomplete. Not the fix.
- **tiered**: value-startsWith rows do surface («Marché couvert …» for `mar`) at +0..+33%
  cost, but the additive tier boosts (^8/^4 constants) sit ON TOP of unbounded BM25 clause
  sums: for `mar` the accidental «Sainte-Marie» stem score (21.5) swamps the ^4 startsWith
  tier — the "best" tier only wins the tie-break within equal base scores. A real tiered
  design must let tiers dominate (rescore/dis_max or much larger constants) — same class of
  interaction §15.c found between a static boost clause and shape-dependent scoring.
- **agg-popularity**: the *cheapest* arm on every probe (aggs skip top-k scoring entirely;
  1-2 ms with request cache off) and the only one whose order is intuitively right — most
  frequent matching values first («Piscine municipale Marseille (4163)» for `mar`;
  «Gymnase Saint-Martin (199)» for `saint martin`). It also exposes a mode-independent flaw:
  for `comm` the suggestions are all «… Marseille» — the query matched «commune» in the
  *description* of popular rows, not the label. Any group-by-output autocomplete (today's
  singleSearch `collapse` included) must restrict `q` to the fields the user is completing
  (`q_fields`), or popular-but-irrelevant values dominate.

**Sanity checks (all PASS).** `term`/`prefix` on `.keyword_insensitive` normalizes the query
input (folded «école primaire marseille» → 4 063); the accent prefix ladder never zeroes on
the new shape (`ec/ecu/ecul/ecull` → 51 548/1 939/1 939/1 939); complete-today `mar` top-20 =
1 distinct score; prefix-only `comm` top-20 `_i` values are strictly ascending — the "ranking"
is literally row order.

**Reading.** `complete` mode is *correct as a matcher* (the union prefix routing works,
accents included, and page-1 cost is a non-issue at 3-7 ms/200k — consistent with §15.b's
5 ms at 40×100k) but *vacuous as a ranker* exactly where it is aimed: mid-typing over a
referential. No query-shape tweak measured here fixes that — the two levers that actually
order suggestions usefully are (a) popularity of the completed *value* (agg-shaped, cheapest)
and (b) explicit match-quality tiers on the *value* fields (needs dominance design). Both
point away from "scored line search" and toward a value-completion primitive for the
singleSearch/autocomplete use case, with `q_fields` restricted to the completed column(s);
`q_mode=complete` on `/lines` would remain as the recall-oriented legacy surface. Multi-word
narrowing (AND-filter with OR scoring, the `q_mode=and` "score broad, match strict" pattern)
composes with either. §15's R7 (phrase/wildcard clause contribution) remains open, though at
these costs the phrase clause is not a perf concern — it's a semantics question.

**Follow-up probes (same day).**

- *Is singleSearch really line-ordered, or alphabetical?* Line-ordered, verified live: a real
  `masterData.singleSearchs` config on bench-small, `q=comm` → suggestions `cat-eta, cat-alpha,
  cat-beta, cat-kappa, cat-zeta, cat-epsilon`, all at score 2 — not alphabetical; the collapse
  groups ride the `_score → _updatedAt desc → _i desc` tie-break (`prepareQuery`, commons.ts;
  the collapse wiring adds no ordering of its own). The alphabetical impression comes from the
  OTHER autocomplete surface: `/values/{field}` (`es/values.ts`) sorts `_key asc` by default
  and, with a `q`, cascades `[max_score desc, _count desc, _key asc]` — and since complete-mode
  scores are constant, that cascade already degrades gracefully to popularity-then-alphabetical.
  `/values` also scopes `q` to the completed field itself (`prepareQuery(dataset, query,
  [fieldKey])`), so it dodges the matched-in-description trap natively. In other words the
  "value-completion primitive" §16 points at already exists for raw values; singleSearch is
  the outlier (it needs the output+label pair and static filters, which `/values` lacks — and
  count ordering there implies the agg shape, since `collapse` can only sort groups by the top
  hit's sort values, never by group size).
- *AND instead of OR in complete mode* — filter-side (the `q_mode=and` "score broad, match
  strict" pattern; scoring clauses untouched), filter = `simple_query_string(q*,
  prefixFields, default_operator: and)`: `saint mar` 152 422 → **21 915** matches, top =
  Sainte-Marie/Saint-Mar\* rows; `commune tour` 87 120 → **2 152**, top = «Mairie Tours» —
  the narrowing-as-you-type semantics an autocomplete expects, totals/facets coherent, for
  ~+2 ms e2e on the 200k corpus. Edge cases for an implementation: single-word q is a no-op;
  user-typed `*`/`?` skips the prefix clause today, so the filter would fall back to the plain
  `q` with `default_operator: and`.

**Stopword trap in AND-position filters (2026-08-07, found while reviewing this branch's
trade-offs, fixed).** On a new-shape index, `q="de commune"` under the new complete filter —
and under the PRE-EXISTING `q_mode=and` — returned **0** (live probe; simple: 77). Mechanism,
verified per-field: string columns lost their `.text_standard` in the keyword_repeat rework,
so the only fields whose query-side analyzer KEEPS a stopword are scalar `.text_standard`
(`2019,07,20`-style content) and `keyword_insensitive` — fields whose content can never
contain it; `simple_query_string` only drops a term when NO field emits tokens for it, so the
stopword stayed required where it cannot match. This was a silent #534 regression for
`q_mode=and`, inherited by the complete filter. Fix (prototyped on bench-small, all corners
measured): the AND requirement gets a SECOND reading analyzed with the language search
analyzer (stopwords dropped, numbers kept), OR'd with the field-analyzed reading — a doc
passes if either reading satisfies every word. The field-analyzed reading must stay: it is
the only one matching a pure-keyword column's whole value («cat-alpha commune» 6 → 0 under an
analyzer-override-only design, 6 under dual reading). Corner matrix (bench-small, 300 rows):
`de commune` 0→77, `école de commune` 0→24, `commune 2019` 13 (unchanged, scalar narrowing
kept), `cat-alpha commune` 6 (kept), `zzz commune` 0 (kept). Gated on new-shape datasets like
the exact-match clause — legacy indexes match stopwords in their string `.text_standard`
prose and stay byte-identical.

**Outcome — implemented on this branch (2026-08-06).** Two of the directions shipped as code:
(1) multi-word `complete` queries now carry the AND filter described above (`buildQClauses`,
with the wildcard-clause alternative preserved and user-typed wildcards falling back to the
plain `q` requirement); (2) singleSearch scopes `q` to the output+label columns
(`q_fields`) and orders suggestions alphabetically on the OUTPUT key (`sort`, via
`.keyword_insensitive`) — it leads the displayed «output (label)» string and is the collapse
field, so group order is well-defined, and it can never introduce a sort 400 on a working
config (a `values: false` output already breaks the collapse itself, and `parseSort` only
rejects a column with both sort capabilities disabled). Count ordering was considered and
rejected by the repo owner; label-sort was rejected because the label column is not
collapse-constrained (it could legitimately be fully non-sortable and would then 400).
Covered by q-fields.unit, search-basic.api and master-data-advanced.api specs.

Index kept and reused (drop with `curl -XDELETE $ES/benchmark-complete-ranking`). Results:
`experiment-2026-08-06T15-39-06-000Z.json` (warm + profile; an earlier
`…15-37-16-074Z.json` run predates the `request_cache: false` fix on the agg arm — its
agg-popularity 0 ms rows are cache reads, ignore them).

---

## 17. Large search responses on a coordinating node (2026-12-02)

**Question.** A `/lines` page of 10,000 wide rows (tens of MB, up to 250 MB) is read from
Elasticsearch in one response. Several of those at once exhaust the heap of a coordinating-only
node. Does reading a page in hidden `search_after` chunks (the client still sees one page) hold
more concurrent pages than one big request? Does an ES 7.17 to 8.19 upgrade alone change it?

**Setup.** `benchmark/README.md`, section "Large pages": a throwaway two-node cluster per ES
version (7.17 and 8.19), the coordinating node on a 1 GB heap, 50,000 synthetic rows of 6 KB
(60 MB pages) or 25 KB (250 MB pages), pages of 10,000 rows in `_i` order, concurrency
1/2/4/8/16, 3 runs per cell (the cell's outcome is its worst run), breakers and heap polled every
50 ms. Variants: `single`; `chunks-500`, `chunks-1000`, `chunks-2000` (rows per chunk); `chunks-bytes`
(chunk rows from the dataset's indexed size divided by its document count, 16 MB target). Raw
results: `benchmark/results/large-pages-2026-12-02.md`.

**Results.** Highest concurrency with all runs ok (the ladder stops at 16):

| variant | 7.17, 6 KB rows (60 MB pages) | 7.17, 25 KB (250 MB) | 8.19, 6 KB | 8.19, 25 KB |
|---|---|---|---|---|
| single | 8 | 1 | 8 | 2 |
| chunks-500 | 16 | 16 | 16 | 16 |
| chunks-1000 | 16 | 16 | 16 | 16 |
| chunks-2000 | 16 | 8 | 16 | 16 |
| chunks-bytes | 16 | 16 | 16 | 16 |

- 16 is the top of the ladder: the chunked variants were not pushed to their limit.
- Latency, compared at x1 to x4: chunked pages are mostly as fast or faster than `single`
  (7.17, 6 KB: 913 to 613 ms at x1; 8.19, 6 KB: 612 to 429 ms at x1). Exception: 8.19 with 25 KB
  rows at x1, `chunks-bytes` 2215 ms against 1835 ms for `single` (+21 %; `chunks-1000` is
  faster, 1770 ms). One cell is unexplained: 7.17, 25 KB, `chunks-bytes` at x8 took 13971 ms
  against 7867 ms for `chunks-1000`, with one poll error (the 7.17 phase also had an unexplained
  overnight stall).
- Latency at x8 and x16 must not be quoted: the aggregate throughput sits at about 250 to 270 MB/s
  across variants and row sizes, a ceiling that is likely the benchmark client (one Node thread
  decoding every chunk at the time of the run), so latencies there compare client throughput more
  than ES. The client was made cheaper afterwards (raw byte counting, no text decoding): latency
  must be re-measured before it is quoted.
- On 7.17 the `request` breaker peak of `single` is about 61 MB per concurrent page (61, 122,
  244, 487 MB): the response buffers being written, counted and never enforced. On 8.19 it stays at
  0 (the response is written in chunks). The in-flight breaker stayed at 0 everywhere; it does not
  appear to account for the fetch results the coordinating node receives (unverified). The heap peak
  is not a comparable signal (x1 peaks range from 186 to 830 MB within the same family: it depends
  on when the garbage collector ran). The comparable signals are the outcome (OOM or not) and, on
  7.17, the `request` breaker (N times the page size for `single`).
- ES 8.19 alone doubles what `single` holds on 250 MB pages (1 to 2) and changes nothing on 60 MB
  pages (8 to 8). Hidden pagination holds the whole ladder on both versions.
- Chunk size matters: 50 MB chunks (`chunks-2000` on 25 KB rows) failed at 16 on 7.17; chunks of
  about 25 MB or less held. On 8.19, 50 MB chunks held x16 but at a 1046 MB heap peak with 3 old
  GCs, close to the 1 GB limit: this supports keeping chunks around 16 to 25 MB on both versions.
- The `chunks-bytes` estimator measured raw chunks of 22.1 and 23.7 MB on 7.17, 11.3 and 22.5 MB on
  8.19: within a factor 1.5 of the 16 MB target, enough to hold the ladder. A dataset can have no
  indexed size recorded: a fallback chunk size is needed.

**Conclusion.** Against the decision rules set before the runs:
the upgrade alone does not fix it (8.19 `single` holds 8 and 2, 7.17 chunks hold 16);
hidden pagination holds clearly more than `single` at no latency cost on 7.17, and stays clearly
better on 8.19; the rough per-dataset byte estimate is enough, no tuned fixed size is needed.
Hidden pagination in `/lines`, targeting chunks of about 16 to 25 MB from a per-dataset estimate
with a fallback size, is worth implementing independently of an ES upgrade. It protects ES only:
the data-fair process still assembles the whole body, so a ceiling on response size remains an
open question.

**Caveats.** 1 GB coordinating heap (absolute levels scale with the heap of a real cluster, which
is larger); synthetic rows; no TLS; single-shard index; 50 ms polling; 3 runs per cell. The 7.17
phase stalled for hours for unexplained reasons (the run log had no timestamps; a host suspend is
suspected), the 8.19 phase took 43 minutes. The throughput ceiling of the client (see Results) limits
what x8 and x16 latencies mean. The harness was fixed after the run (hung nodes reset, OOM evidence
recorded, cheaper client, timestamps): the committed results predate it.

---

## 18. Bounded reads end to end (2026-12-03)

**Question.** §17 showed that hidden pagination protects a coordinating node when the benchmark
itself reads the chunks. Through data-fair (hidden pagination in `/lines`, the connection cap of the
ES client, the bytes budget of the process), does a 1 GB coordinating node survive concurrency past
its capacity, with latency, then 504s and 503s, instead of an OOM? What does chunking cost against
one request per page? How much heap does one request in progress take (`k`, in multiples of the chunk
size), for the capacity model `connections × k × chunkBytes ≤ ~60 % of the heap`?

**Setup.** `benchmark/README.md`, "End to end": the ES 7.17 two-node cluster of §17 (coordinating
node 1 GB heap; data node 4 GB heap instead of 8 GB, for the host's memory), a dedicated data-fair
process (`NODE_ENV=benchmark`, its own db) with `ES_CHUNK_BYTES` 16 MiB and `READ_BYTES_BUDGET`
4 GB, REST datasets of 20,000 rows of 25 KB (250 MB pages, 15 chunks) and of 6 KB (60 MB pages,
5 chunks), every client reading the first page `size=10000` in json. Ladder 16/32/64/128, 3 runs per
level, with the client's connections per node at 256 (the default) and at 18 (the model with `k = 2`
for one process on a 1 GB heap: 0.6 GB / (2 × 16 MB)). The cluster was recreated after each
coordination OOM. Raw results: `benchmark/results/large-pages-e2e-2026-12-03.md` (and `.jsonl`).

**Smoke.** On 2,000-row datasets: every page 200, 3 chunks per 25 KB page, the pool and the node
sampled. Budget 100 MB, 8 concurrent 25 KB pages: 1 served, 7 refused in 503 with `Retry-After: 10`,
`df_read_bytes_held` back to 0 after the run. `READ_BYTES_MAX_PAGE` 50 MB: one 25 KB page refused in
400 ("The search response is too large…"), `df_read_bytes_refused_total{reason="page"}` 1. With a
100 MB budget and no explicit cap, the default cap (half the budget, 50 MB) refuses these pages
before the budget does. The smoke found the harness's sampler reading a breaker name that ES does not
have (`inflight_requests` instead of `in_flight_requests`, every poll an error): fixed before the runs.

**Results.** Outcome per level (`ok`; `shed`: some 503 from the bytes budget; `OOM`: the coordinating
node died), pages served out of all pages of the 3 runs, median latency of the served pages:

| connections | rows | x16 | x32 | x64 | x128 |
|---|---|---|---|---|---|
| 256 | 25 KB | ok, 48/48, 22.0 s | shed, 53/96, 37.0 s | **OOM** | — |
| 18 | 25 KB | ok ×2 + shed ×1, 47/48, 23.2 s | shed, 49/96, 45.5 s | shed, 0/192 (83 × 504, 109 × 503) | shed, 0/384 (186 × 504, 198 × 503) |
| 256 | 6 KB | ok, 48/48, 6.9 s | ok, 96/96, 12.1 s | ok, 192/192, 24.4 s | **OOM** |
| 18 | 6 KB | ok, 48/48, 7.0 s | ok, 96/96, 13.3 s | ok, 192/192, 27.0 s | shed, 34/384 (192 × 504, 158 × 503) |

- With the cap at 18, no coordination OOM at any level, on both row sizes; the pool shows 18
  running and up to 110 queued; the coordinating heap peaked at 947 MB. With 256 connections the node
  died at x64 on 25 KB rows and at x128 on 6 KB rows.
- The bytes budget acted at every level where data-fair would otherwise hold more than 4 GB of
  pages (about 16 pages of 250 MB): no data-fair process ran out of memory (process peak about 4.9 GB
  RSS for a 4 GB budget, observed during the run, not in the raw results).
- Below the cap, 18 costs little latency against 256 (6 KB x64: 27.0 s against 24.4 s).
- Past the cap, on 25 KB rows, nothing is served at all at x64 and x128: every page either waits
  past the 45 s search timeout (504) or is refused by the budget (503). The connections go to all
  the pages in progress in turn, a page of 15 chunks waits 15 times, so they all finish late together
  instead of some finishing in time. At x32 half the pages are served.
- `k`, from the `request` breaker, per 16 MiB of chunk: about 1.5 on 25 KB rows, at x16 with 256
  connections, the only 25 KB level where nothing queued and nothing was shed; 0.5 to 0.8 on 6 KB rows
  at x16 to x64 (their chunks are about 12 MB, so about 0.7 to 1.1 per actual chunk). The heap estimate
  is noisier (GC timing, as in §17) and in the same range. The OOM boundaries agree: 32 requests of
  about 16.7 MB held on a 1 GB heap, 64 did not. But at the tested cap (18, from `k = 2`) the
  coordinating heap still peaked at 947 MB, 92 % of the heap: a larger cap derived from `k = 1.5` was
  not run.

**Overhead of chunking.** The same pages read by this branch and by data-fair at its base commit
(one request per page), connections 256, 5 runs, medians (lag: max):

| case | latency base → branch | data-fair CPU | coordinating CPU | event-loop lag p99 |
|---|---|---|---|---|
| 25 KB, size=10000, json, x1 (15 chunks) | 5.9 → 5.1 s (−14 %) | −22 % | −59 % | 25 → 22 ms |
| 25 KB, size=10000, json, x8 | base: the data node died (`OutOfMemoryError`, 4 GB heap) | | | |
| 500 B, size=5000, json, x1 (2 chunks) | 192 → 184 ms (−4 %) | −4 % | ~0 | 31 → 22 ms |
| 500 B, size=5000, json, x8 | 705 → 553 ms (−22 %) | −18 % | ~0 | 74 → 65 ms |
| 25 KB, size=10000, xlsx, x1 | 9.7 → 11.1 s (+15 %) | +31 % | −58 % | 11 → 17 ms |

Chunking costs nothing on json and saves most of the coordinating node's CPU. The one cost is xlsx
(+31 % data-fair CPU: 6.7 → 8.8 s per page; see "xlsx overhead, dissected" below), with a small event-loop lag
increase (11 to 17 ms). xlsx ran at x1 only: one 250 MB xlsx page took the process to about 4.6 GB, memory the bytes
budget does not count (it counts the ES bytes, not the workbook).
Since these runs, the first chunk is sized from an estimate of the hit weight (stored indexed bytes per
row, plus the envelope and the keys, doubled), never below 1000 rows: the 500 B `size=5000` page is one
request again, as on the base, and so are dense vector tiles (`size=10000` of small features), which
the fixed first chunk had made two or more requests in sequence. The 25 KB rows keep 1000-row first chunks.

**xlsx overhead, dissected** (2026-12-04, same cluster and page: 25 KB rows, `size=10000`, x1). Each
arm's process warmed by 2 pages, then 5 pages measured, with the CPU of each OS thread read from
`/proc` and CPU profiles of the process and its render worker:

| arm | latency per page | main thread | V8 GC threads | render worker |
|---|---|---|---|---|
| base | 9.4 to 9.9 s | 0.67 s | 1.28 s | 4.94 s |
| branch, 16 MiB chunks (15 per page) | 9.4 to 9.7 s or 11.3 to 11.5 s, alternating | 0.86 s | 1.98 s | 5.72 s |
| branch, one chunk (`ES_CHUNK_BYTES` 1 GiB) | 9.5 to 9.7 s | 0.71 s | 1.24 s | 4.94 s |

- The cost is the chunking, nothing else of the branch: read in one chunk, the branch is the base.
- The two arms produce byte-identical xlsx files: same work, same output.
- Main thread, +0.19 s per page, of which the scan of the raw chunks (the JS splitter then) is a small part: 1.6 ms per 16 MiB
  chunk of the benchmark's 25 KB rows, about 23 ms for the page's 15 chunks (4.1 ms per chunk of 6 KB
  rows, 17 ms of 1.3 KB rows). The first version of `raw-chunk-scan.bench.ts` measured 13.6 ms per chunk on synthetic text with
  an escaped quote every 52 bytes, the splitter's worst case; it is not the benchmark's data. The rest
  of the main thread's extra is the 15 requests and buffer assemblies, and the main-thread GC per chunk
  (below).
- Render worker, +0.78 s per page: almost all in SheetJS's deflate (`write_huff_fixed`, 18.5 → 23.1 s
  over 7 pages), which works on the generated XML and never sees the hits. The parse of the chunks is
  not it: 16 chunks parse faster than one response (257 against 321 ms,
  `raw-chunks-parse.bench.ts`).
- GC, traced (2026-12-07, `--trace-gc` with per-thread CPU sampled every 0.5 s, the branch with 16 MiB
  chunks against the branch with one chunk, warm pages):
  - **The main thread runs one full GC per chunk**: 15–16 Mark-Compacts per page ("GC in old space
    requested", started by the external memory of each chunk's buffer) against 4–5 for one chunk.
    Their pauses are short (61–68 ms per page against 16–21 ms) but each marks the whole main heap on
    the GC helper threads: +0.9 s of CPU per page (2.2–2.4 s against 1.35–1.56 s). All of it happens
    while the chunks are read, before the worker starts. It grows with the number of chunks and with
    the size of the main heap.
  - **The worker's GC is unchanged**: 9 Mark-Compacts and 270–408 ms of pauses per page, against 6
    and 262–289 ms, the same on its fast and slow pages.
  - **The latency gap is not GC**: on the slow pages the worker thread runs alone at one full core,
    with the main thread and the GC helper threads idle, for 7.2 s instead of 5.5 s (worker CPU 7.4–7.6 s
    against 5.6–5.8 s on the fast pages and 5.3–5.4 s with one chunk). The same deflate code is simply
    slower on one page in two. Run in isolation (`sheet-chunks.bench.ts`: the production worker in a
    real Piscina thread, the same page transferred as 1 response or as 15 chunks, no ES nor HTTP), the
    two inputs cost the same (5.0–5.4 s per page, same `XLSX.write` time, same GC pauses), and both
    modes show occasional slow pages. Cause of the alternation in the server: not established (JIT
    deoptimizations of the deflate loop are the next thing to trace).
- In the 2026-12-03 runs the base's median was its warm state and the branch's was not: on average
  over warm pages, +0.7 s of latency (+7 %) and +1.7 s of CPU (+25 %).
- **Follow-up (2026-12-07): the chunks go to the worker as the parts read.** The main thread no longer
  concatenates a chunk: the native hit scanner (`native-utils`) gives the chunk's stats straight from
  the socket's parts, without copying a byte, and the parts are transferred (348 of 356 own their
  memory, measured on a real ES response; the others are copied). Simulated main thread, 5 pages of 15
  chunks of 16 MiB in 64 KB parts with a 140 MB live heap (`--trace-gc`):

  | rows | parts kept, nothing else (floor) | parts + native scanner (now) | concat + JS splitter (before) |
  |---|---|---|---|
  | 25 KB | 15 full GCs, 173 ms of pauses | 17, 393 ms; 742 ms in all | 25, 482 ms; 1099 ms in all |
  | 1.3 KB | 19, 465 ms; 724 ms in all | 20, 532 ms; 1574 ms in all | 38, 1006 ms; 2990 ms in all |

  In this simulation the full GCs added per chunk are gone. Copying the parts into one reused buffer (a
  pool) was measured too: it removes fewer of them (13 full GCs against 21 for concat, 12 for the
  floor), since the parts themselves remain. The scan, per 16 MiB chunk in 64 KB parts
  (`raw-chunk-scan.bench.ts`): 1.2 ms with 25 KB rows, 2.7 ms with 6 KB rows, 11 ms with 1.3 KB rows,
  7.3 ms on the escape-heavy text, about 2.4× faster than the JS splitter.

  **In the server, the per-chunk full GCs remain** (same e2e setup as above, xlsx page of 10,000 rows of
  25 KB, master and the branch in alternation, 3 arms each, warm pages 1–6):

  | arm | latency | main thread CPU | GC helper threads CPU | main-heap full GCs |
  |---|---|---|---|---|
  | master (×3) | 10.8 – 11.3 s | 0.70 – 0.76 s | 1.39 – 1.47 s | 4.7 – 4.8 |
  | branch, 2 arms | 10.7 and 10.1 s | 0.82 and 0.75 s | 2.13 and 2.00 s | 13.7 – 13.8 |
  | branch, 1 arm | 14.3 s | 1.13 s | 2.62 s | 15.0 |

  The main thread's own CPU is back at master's level (+0.05 s) and latency equal or better, except in
  the arm with the slow alternating pages already seen (render worker, cause not established). The
  full GCs still come one per chunk during the read phase, "GC in old space requested" (external
  memory), short (about 4 ms of pause each) but +0.6 s of GC helper CPU per page. They are not the
  concatenation, which the main thread no longer does: something else allocated per ES request
  triggers them, not reproduced by the simulation (which allocates only the parts). Not investigated
  further; the render worker's full GCs doubled too (13 against 6), from its assembly of 15 chunks.

**Fixed cost per page** (`benchmark/src/micro/chunked-page-overhead.bench.ts`, no ES: one in-memory
response read by the base's single streamed read and by the chunked path with its page budget, 7
interleaved rounds, medians, two runs agreeing within 1 µs on small pages):

| page | base | chunked | Δ |
|---|---|---|---|
| size=20 (4 KB) | 30 µs | 38 µs | +8 to 9 µs |
| size=1000 (200 KB) | 1.19 ms | 1.20 ms | +10 to 12 µs (1 %) |
| size=10000 (2 MB, one chunk by the estimate) | 12.3 ms | 12.6 ms | +0.3 to 0.4 ms (2.5 to 3 %) |

About 4 µs of the fixed cost is the page clock (AbortController, timer, `AbortSignal.any`); the rest is
the generator chain and the budget. The per-bulk cost on large pages is the extra async generator layer
each bulk of hits passes through. Against an ES round trip of a few ms, the small-page cost is under
1 %. 100,000 chunked pages leave no heap growth and nothing held in the budget.

**Conclusion.** Chunks plus the connection cap keep the coordinating node alive past its capacity;
the bytes budget keeps data-fair alive. `k` measured at about 1.5 on 25 KB rows, below the assumed 2;
the cap from `k = 2` already brings the heap to 92 %, so keep `k = 2` until a cap from 1.5 is run.
Two points remain open: past the cap, large pages fail all together (goodput falls to 0 at x64 on
25 KB rows), which a fairer order (a page keeps its turn between chunks, or a bound on the pages
admitted per process) could change; and the memory of the buffered formats (xlsx, ods) is outside
the budget (since closed: a sheet page has its own cap, sized for one workbook of 18 times its ES bytes,
`SHEET_WEIGHT`).
The fairer order is deferred: it would cost a gate in front of the pool, with slots to release on every
exit path, a size tied to the connections, and a longer wait for one-chunk pages behind the started ones,
for a gain past the cap only, where the cluster already survives. Build it if production shows
`df_es_pool_peak{state="queued"}` above 0 together with bursts of 504 and 503 on `/lines` large pages.

**Caveats.** 1 GB coordinating heap, a single data-fair process, synthetic rows, one shard, 4 GB data
node heap (the base commit's x8 data-node death depends on it), every client reading the same page.
The `OOM` cells were classified at run time from the container's state and logs; the raw results do
not carry that evidence (the harness now writes it in the run's note). The 4.6 and 4.9 GB process
figures were read by hand. Cells of runs invalidated by harness faults (a process ping that reported
ES, the old logs of a restarted data node) and two one-level probes were removed from the raw results.
The `data-fair <commit>` heading of each section in the raw results is the harness checkout; the
label names the process (base: the branch's base commit).

---

## 19. Render of a vector tile in the worker (2026-12-08)

**Question.** Where does the `geojson2pbf` worker spend its time on a tile of features not prepared at
index time, and what can change without changing a byte of the tile?

**Method.** `benchmark/src/micro/tile-render.bench.ts`: the raw ES page through the worker's stages
(parse and features, geojson-vt, encoding), median of 15 runs, on generated pages and on six real pages
of open data (the bench takes a directory of pages as argument). The encoder of this investigation
(`api/src/datasets/utils/mvt-encode.ts`) is compared with vt-pbf on the same geojson-vt index, and the
bench fails if the bytes differ.

**Results.** Encoding stage and whole render, real pages:

| page | features | encode, vt-pbf | encode, `encodeTile` | whole render |
|---|---|---|---|---|
| points, about 40 properties, z13 | 10,000 | 45.0 ms | 20.2 ms | 82 -> 58 ms |
| points, about 40 properties, z10 | 10,000 | 50.4 ms | 21.6 ms | 88 -> 59 ms |
| buildings, z13 | 2,535 | 11.3 ms | 2.9 ms | 28 -> 19 ms |
| statistical areas, z10 | 2,389 | 5.1 ms | 1.6 ms | 23 -> 20 ms |
| municipalities, z10 | 154 | 0.8 ms | 0.3 ms | 5.7 -> 5.1 ms |
| large polygons (544,000 vertices in), z5 | 82 | 24.0 ms | 6.5 ms | 150 -> 132 ms |

- vt-pbf looks each property value up in a plain object under a key it builds by concatenation
  (`key + ':' + value`), and wraps the tile to read it as nested coordinate pairs, with one `Point` object
  per vertex. `encodeTile` reads the tile as geojson-vt 5 stores it (`getTileRaw`, flat typed arrays) and
  keeps the values in one `Map` per type.
- `hit2feature` removed `_geoshape` and `_geopoint` from the hit with `delete`, which turns each
  properties object into a dictionary for everything that reads it afterwards. It now builds the
  properties with a rest destructuring: a few percent of the whole render.

**Features prepared at index time (`_vt`).** Each line stores a small tile of its geometry for every
tile it crosses, and the tile of a page puts them back together with the properties of the lines. The
worker decoded each stored geometry into `Point` objects (`@mapbox/vector-tile`) for vt-pbf to encode it
again. For lines and polygons the stored commands are the ones to write: `encodePreparedTile` copies
their bytes. Same bytes out, on generated pages (one-off measure, not in the bench):

| page | before | now |
|---|---|---|
| 2,000 polygons of 60 vertices, 10 properties | 12.7 ms | 4.3 ms |
| 2,000 polygons of 2,000 vertices, 10 properties | 107 ms | 29 ms |
| 10,000 polygons of 20 vertices, 30 properties | 116 ms | 50 ms |

With the tiles stored at index time written by `encodeTile` as well, vt-pbf (last release in 2021) and
`@mapbox/vector-tile` are no longer production dependencies: they stay as dev dependencies, the reference
of the byte-identity tests.

**Simplification.** The worker built its geojson-vt index with `maxZoom` set to the zoom of the tile,
and geojson-vt applies no tolerance at `maxZoom`: `tiles.geojsonvtTolerance` had no effect on the tiles
rendered on demand, while the prepared tiles (index of `maxZoom` 10) were simplified below zoom 10. The
index now has the next zoom as `maxZoom` below zoom 14, and the zoom of the tile from zoom 14: a tile
below zoom 14 is simplified to its own zoom, and from zoom 14 every vertex is kept, for the maps that
stop asking for tiles at some zoom and keep zooming in. Smaller tiles (the encoding table above was
measured before):

| page | tile before | tile now |
|---|---|---|
| large polygons, z5 | 938 kB | 24 kB |
| buildings, z13 | 313 kB, 2,535 features | 190 kB, 1,770 features |
| statistical areas, z10 | 239 kB | 178 kB |
| municipalities, z10 | 34 kB | 22 kB |
| points | unchanged | unchanged |

geojson-vt also drops the polygons smaller than the tolerance (half a pixel of a 512 px tile): 765 of
the 2,535 buildings at zoom 13.

The cost depends on the `maxZoom` given to the index, for the same tile: geojson-vt ranks the vertices
down to the precision of `maxZoom` when it builds the index. geojson-vt and encoding, both settings in
one process, median of 21 runs:

| page | not simplified | `maxZoom` 14 | `maxZoom` z + 1 |
|---|---|---|---|
| large polygons, z5 | 63.8 ms | 83.5 ms | 56.2 ms |
| buildings, z13 | 8.5 ms | 7.3 ms | 7.3 ms |
| statistical areas, z10 | 12.6 ms | 13.3 ms | 12.8 ms |
| municipalities, z10 | 3.0 ms | 3.2 ms | 3.1 ms |
| points, z10 and z13 | 27.2, 34.3 ms | 26.3, 33.5 ms | 26.6, 33.0 ms |

**What remains.** On the point pages `JSON.parse` of the page and garbage collection are about half of
the render, and the property writer a quarter. On the large polygons the projection and the
simplification of geojson-vt are a third. `getTile` on an empty index builds every ancestor of the tile
from zoom 0, with their siblings: a single clip to the tile's bounds gives the same tile for 10 to 20 %
less, but geojson-vt exports no function for it.

**Caveats.** One machine, one thread, pages from memory (no ES, no transfer to the worker). The
prepared tiles were measured on generated pages only.

---

## 20. Read of the prepared tiles (2026-12-09)

**Question.** A map over a dataset with prepared tiles (`vtPrepare`) got 429 responses after a few
views on a cold tile cache: the compute budget of the rate limiter, which counts the time spent in
elasticsearch, was spent by the tiles themselves. Where does that time go, and what removes it?

**Data.** 35,200 polygons the size of a French commune (a generated grid over France, 100 vertices
each, 5 properties), prepared from zoom 0 to 10, one shard, on a laptop. A tile at zoom 5 or below
holds 17,000 to 24,000 of them: three requests of up to 10,000 hits.

**The key of the tile as a filter: only where geometries are dropped.** The query filtered the lines
on the bounding box of the tile. `_vt_prepared.xyz` was indexed, and no query used it. A `term` on it
in place of the bounding box, one page of 10,000 hits:

| zoom | lines, bounding box | lines, key | took, bounding box | took, key |
|---|---|---|---|---|
| 3 | 22,560 | 24,640 | 646 ms | 630 ms |
| 5 | 17,061 | 17,856 | 589 ms | 594 ms |
| 6 | 7,300 | 7,725 | 405 ms | 439 ms |
| 8 | 494 | 540 | 28 ms | 32 ms |
| 10 | 42 | 42 | 4 ms | 3 ms |

From zoom 3 every line that crosses the tile has a prepared tile for it: the filter removes nothing
(the key matches a few more lines, those that are only in the margin of the tile). Below, it removes
everything: geojson-vt drops a polygon smaller than its tolerance, these polygons have no tile at zooms
0 to 2, and the bounding box still matched the 35,200 lines, read in 4 requests of 10,000 to build an
empty tile. The filter is now added to the bounding box, in both layouts: such a tile answers 204 in
5 ms.

**Where the time goes: the script.** The tile of each hit was picked by a painless script field
(`params['_source']['_vt_prepared'].find(...)`): for each hit elasticsearch builds the whole stored
line in memory, geometry and tiles of every zoom included. Same query at zoom 4, 10,000 hits, `took`
(median of 6):

| what is fetched for each hit | took |
|---|---|
| nothing (filter and sort) | 155 ms |
| 6 properties from the stored line | 312 ms |
| 6 properties + the script (before) | 752 ms |

**Layouts tried**, in side indices built from the same lines:

| layout of the prepared tiles | fetch | took |
|---|---|---|
| list `[{ xyz, pbf }]` (before) | script | 752 ms |
| object `{ "x-y-z": base64 }`, not indexed (`enabled: false`) | 6 properties + the key, source filtering | 268 ms |
| one stored binary field per zoom, out of the stored line | 6 properties + the zoom's field | 299 ms |
| one binary doc-values field per zoom, out of the stored line | 6 properties + the zoom's field | 307 ms |
| stored field per zoom | the field, properties from doc values | 175 ms |
| doc-values field per zoom | the field, properties from doc values | 212 ms |

The object by key is the simplest and as fast as the others as long as the properties come from the
stored line: the tile itself then costs nothing more (268 ms with it, 270 ms without). It returns the
one tile asked for, where a field per zoom returns every tile of the line at that zoom. No mapping per
key, nothing indexed. Kept. What remains above the floor is the read of the properties from the stored
line (about 115 ms for 10,000 hits); reading them from doc values would remove most of it, for every
page of `/lines` and not only the tiles, and not every property has doc values: not done.

**Through the API**, one tile over the centre of France per zoom, uncached, median of 6, the read
chunk and the bandwidth limit of the development configuration lifted (64 kB and 200 kB/s: the first
makes about 40 requests of a tile of 22,000 hits, the second spreads a tile of 1.4 MB over 4 s). Both
sides on the new code (chunked read, render worker, key filter); the legacy index is a real one, built
by the test-env route `es-legacy-prepared-tiles`:

| zoom | lines in the tile | tile | legacy layout | by key |
|---|---|---|---|---|
| 1 | 0 | none | 5 ms | 5 ms |
| 3 | 22,560 | 1.4 MB | 1,610 ms | 692 ms |
| 4 | 22,560 | 1.5 MB | 1,533 ms | 678 ms |
| 5 | 17,061 | 1.1 MB | 1,113 ms | 512 ms |
| 6 | 7,300 | 526 kB | 433 ms | 206 ms |
| 8 | 494 | 54 kB | 36 ms | 19 ms |
| 10 | 42 | 10 kB | 8 ms | 6 ms |

The code before this work was not timed through the API: the legacy column has the cost of its script,
not of its buffered read on the main thread nor of the lines it read for nothing below zoom 3.

**The bandwidth limit counts for the large tiles.** It applies to the bytes of the tile before
compression: at the default 1 MB/s of a user (500 kB/s anonymous) a tile of 1.4 MB takes at least
1.4 s (2.8 s) to send once its burst is spent, whatever its read costs. Not measured in production.

**Caveats.** One machine, one shard, generated polygons: real communes have more vertices, so a larger
stored line, and the script's cost grows with it. The staging dataset that showed the 429 responses was
not measured directly.

---

## Recording results

Harness runs save JSON to `benchmark/results/` tagged with the git commit. When an
investigation reaches a conclusion, summarise the numbers in
`docs/architecture/load-management.md` and, if it implies a behaviour change, open a
dedicated issue.
