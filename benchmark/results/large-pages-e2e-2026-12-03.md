# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| smoke | 25 | 10000 | json | 1 | ok | 1/0/0/0/0 | 1216 | 1216 | 1/0 | 3.0 | 437 | 24 | 1.5/8.3 | 0.6 | 19 | 0.1 |
| smoke | 25 | 10000 | json | 4 | ok | 4/0/0/0/0 | 1639 | 1682 | 3/0 | 3.0 | 469 | 96 | 2.0/0.0 | 1.6 | 33 | 0.5 |
| smoke | 6 | 10000 | json | 1 | ok | 1/0/0/0/0 | 244 | 244 | 1/0 | 2.0 | 695 | 0 | 0.0/0.0 | 0.1 | 14 | 0.0 |
| smoke | 6 | 10000 | json | 4 | ok | 4/0/0/0/0 | 457 | 461 | 0/0 | 2.0 | 302 | 6 | - | 0.4 | 49 | 0.0 |


# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 100 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| smoke-budget | 25 | 10000 | json | 8 | errors | 0/0/4/0/4 | - | - | 8/0 | 0.0 | 520 | 193 | 1.5/0.5 | 2.6 | 48 | 1.0 |


# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 100 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| smoke-budget | 25 | 10000 | json | 8 | shed | 1/0/7/0/0 | 1962 | 1962 | 8/0 | 3.0 | 580 | 193 | 1.5/0.0 | 2.4 | 59 | 0.9 |


# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-branch | 25 | 10000 | json | 1 | ok, ok, ok, ok, ok | 5/0/0/0/0 | 5094 | 5531 | 1/0 | 15.0 | 745 | 24 | 1.5/21.0 | 2.3 | 22 | 0.5 |
| overhead-branch | 25 | 10000 | json | 8 | ok, ok, ok, ok, ok | 40/0/0/0/0 | 11454 | 11808 | 8/0 | 15.0 | 765 | 193 | 1.5/1.9 | 16.6 | 68 | 3.6 |


# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-branch | 1 | 5000 | json | 1 | ok, ok, ok, ok, ok | 5/0/0/0/0 | 184 | 212 | 1/0 | 2.0 | 270 | 0 | 0.0/0.0 | 0.2 | 22 | 0.0 |
| overhead-branch | 1 | 5000 | json | 8 | ok, ok, ok, ok, ok | 40/0/0/0/0 | 553 | 650 | 8/0 | 2.0 | 690 | 19 | 0.0/0.0 | 0.7 | 65 | 0.0 |


# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-branch | 25 | 10000 | xlsx | 1 | ok, ok, ok, ok, ok | 5/0/0/0/0 | 11101 | 12443 | 1/0 | 15.0 | 682 | 24 | 1.0/18.5 | 8.8 | 17 | 0.6 |


# Large pages end to end, 2026-12-03 (data-fair 42c9798b1, READ_BYTES_BUDGET 0 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-base | 25 | 10000 | json | 1 | ok, ok, ok, ok, ok | 5/0/0/0/0 | 5937 | 6047 | 0/0 | 0.0 | 791 | 241 | - | 2.9 | 25 | 1.3 |

# Large pages end to end, 2026-12-03 (data-fair 0f1bfaaad, READ_BYTES_BUDGET 0 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-base | 25 | 10000 | json | 8 | data-node | 0/0/0/0/8 | - | - | 0/0 | 0.0 | 779 | 0 | - | 0.0 | 11 | 1.3 |


# Large pages end to end, 2026-12-03 (data-fair 246aeae61, READ_BYTES_BUDGET 0 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-base | 1 | 5000 | json | 1 | ok, ok, ok, ok, ok | 5/0/0/0/0 | 192 | 316 | 0/0 | 0.0 | 714 | 7 | - | 0.2 | 31 | 0.0 |
| overhead-base | 1 | 5000 | json | 8 | ok, ok, ok, ok, ok | 40/0/0/0/0 | 705 | 761 | 0/0 | 0.0 | 742 | 37 | - | 0.8 | 74 | 0.0 |


# Large pages end to end, 2026-12-03 (data-fair 246aeae61, READ_BYTES_BUDGET 0 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| overhead-base | 25 | 10000 | xlsx | 1 | ok, ok, ok, ok, ok | 5/0/0/0/0 | 9668 | 12096 | 0/0 | 0.0 | 960 | 241 | - | 6.7 | 11 | 1.4 |




## Overhead of chunking: base commit (one request per page) vs branch

Same pages, same cluster, connections 256, the branch with `ES_CHUNK_BYTES` 16 MiB. Medians over 5 runs (p95 and event-loop lag: max). The base has no `df_lines_chunks`.

| case | outcomes base / branch | ms median base / branch | Δ | ms p95 base / branch | chunks per page (branch) | df CPU s base / branch | Δ | loop lag p99 ms base / branch | coord CPU s base / branch | Δ |
|---|---|---|---|---|---|---|---|---|---|---|
| 25 KB json size=10000 x1 | ok,ok,ok,ok,ok / ok,ok,ok,ok,ok | 5937 / 5094 | -14 % | 6047 / 5531 | 15.0 | 2.93 / 2.27 | -22 % | 25 / 22 | 1.28 / 0.52 | -59 % |
| 25 KB json size=10000 x8 | data-node / ok,ok,ok,ok,ok | - / 11454 | - | - / 11808 | 15.0 | - / 16.60 | - | 11 / 68 | 1.32 / 3.64 | - |
| 0.5 KB json size=5000 x1 | ok,ok,ok,ok,ok / ok,ok,ok,ok,ok | 192 / 184 | -4 % | 316 / 212 | 2.0 | 0.17 / 0.16 | -4 % | 31 / 22 | - / - | - |
| 0.5 KB json size=5000 x8 | ok,ok,ok,ok,ok / ok,ok,ok,ok,ok | 705 / 553 | -22 % | 761 / 650 | 2.0 | 0.83 / 0.68 | -18 % | 74 / 65 | - / - | - |
| 25 KB xlsx size=10000 x1 | ok,ok,ok,ok,ok / ok,ok,ok,ok,ok | 9668 / 11101 | +15 % | 12096 / 12443 | 15.0 | 6.69 / 8.75 | +31 % | 11 / 17 | 1.38 / 0.58 | -58 % |

The base at 25 KB json x8 killed the data node (4 GB heap, `OutOfMemoryError`): eight unchunked 250 MB pages; the branch read the same load. xlsx ran at concurrency 1 only: one 250 MB xlsx page took the branch process to about 4.6 GB, 8 at once would not fit the host. The `data-fair <commit>` of each section names the harness checkout; the label names the process (base `f7752225e`).
# Large pages end to end, 2026-12-03 (data-fair 246aeae61, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 256 | 25 | 10000 | json | 16 | ok, ok, ok | 48/0/0/0/0 | 22022 | 25019 | 16/0 | 15.0 | 974 | 385 | 1.5/1.5 | 34.7 | 134 | 11.7 |
| 256 | 25 | 10000 | json | 32 | shed, shed, shed | 53/0/43/0/0 | 37035 | 41161 | 32/0 | 15.0 | 860 | 578 | 1.0/1.0 | 63.7 | 326 | 24.8 |
| 256 | 25 | 10000 | json | 64 | OOM | 0/0/0/0/64 | - | - | 64/0 | 0.0 | 770 | 686 | 0.7/0.3 | 10.3 | 358 | 0.0 |

- 256 25000 x64 run 1: sampler poll errors x1

# Large pages end to end, 2026-12-03 (data-fair 246aeae61, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 256 | 6 | 10000 | json | 16 | ok, ok, ok | 48/0/0/0/0 | 6878 | 7263 | 16/0 | 5.0 | 739 | 240 | 0.8/0.5 | 9.9 | 151 | 3.6 |
| 256 | 6 | 10000 | json | 32 | ok, ok, ok | 96/0/0/0/0 | 12085 | 13704 | 32/0 | 5.0 | 879 | 352 | 0.7/0.6 | 19.3 | 257 | 7.7 |
| 256 | 6 | 10000 | json | 64 | ok, ok, ok | 192/0/0/0/0 | 24355 | 25419 | 64/0 | 5.0 | 996 | 576 | 0.5/0.4 | 39.6 | 711 | 17.7 |
| 256 | 6 | 10000 | json | 128 | OOM | 0/0/0/0/128 | - | - | 128/0 | 0.0 | 952 | 842 | 0.4/0.2 | 22.1 | 729 | 0.0 |

- 256 6000 x128 run 1: sampler poll errors x1

# Large pages end to end, 2026-12-03 (data-fair 246aeae61, READ_BYTES_BUDGET 4000 MB)

Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.

| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 18 | 25 | 10000 | json | 16 | ok, ok, shed | 47/0/1/0/0 | 23221 | 26350 | 16/0 | 15.0 | 760 | 385 | 1.5/0.5 | 36.5 | 146 | 13.2 |
| 18 | 25 | 10000 | json | 32 | shed, shed, shed | 49/0/47/0/0 | 45539 | 46061 | 18/14 | 15.0 | 947 | 433 | - | 67.4 | 172 | 24.5 |
| 18 | 25 | 10000 | json | 64 | shed, shed, shed | 0/83/109/0/0 | - | - | 18/46 | 0.0 | 918 | 433 | - | 71.0 | 174 | 28.8 |
| 18 | 25 | 10000 | json | 128 | shed, shed, shed | 0/186/198/0/0 | - | - | 18/110 | 0.0 | 914 | 433 | - | 74.4 | 164 | 29.8 |
| 18 | 6 | 10000 | json | 16 | ok, ok, ok | 48/0/0/0/0 | 7026 | 7284 | 16/0 | 5.0 | 779 | 208 | 0.8/0.5 | 9.5 | 131 | 3.1 |
| 18 | 6 | 10000 | json | 32 | ok, ok, ok | 96/0/0/0/0 | 13345 | 14593 | 18/14 | 5.0 | 764 | 208 | - | 19.6 | 166 | 5.5 |
| 18 | 6 | 10000 | json | 64 | ok, ok, ok | 192/0/0/0/0 | 26976 | 28036 | 18/46 | 5.0 | 770 | 160 | - | 40.0 | 173 | 12.7 |
| 18 | 6 | 10000 | json | 128 | shed, shed, shed | 34/192/158/0/0 | 45177 | 45476 | 18/110 | 5.0 | 841 | 256 | - | 63.4 | 160 | 24.6 |


