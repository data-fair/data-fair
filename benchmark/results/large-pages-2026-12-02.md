# Large pages benchmark, 2026-12-02 (data-fair 6309515a3)

Pages of 10000 rows read in `_i` order. Each client reads its own start point; the first client of the first concurrency level of a cell starts without `search_after` (exact count path). Outcome is the worst of the runs of the cell; `data-node` cells are excluded from the comparison. Peaks are the maximum over the runs; page ms and raw MB per chunk are medians.

## ES 7.17 — rows of 6 KB

Index of 50000 rows.

| variant | concurrency | outcome | page ms | peak heap MB | peak request MB | peak inflight MB | trips | old GC | poll errors | raw MB per chunk |
|---|---|---|---|---|---|---|---|---|---|---|
| single | 1 | ok | 913 | 493 | 61 | 0 | 0 | 0 | 0 | 60.9 |
| single | 2 | ok | 1097 | 617 | 122 | 0 | 0 | 0 | 0 | 60.9 |
| single | 4 | ok | 1695 | 697 | 244 | 0 | 0 | 1 | 0 | 60.9 |
| single | 8 | ok | 2950 | 987 | 487 | 0 | 0 | 4 | 0 | 60.9 |
| single | 16 | OOM | - | 999 | 239 | 0 | 0 | 1 | 1 | - |
| chunks-500 | 1 | ok | 644 | 702 | 3 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 2 | ok | 732 | 667 | 0 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 4 | ok | 1080 | 704 | 3 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 8 | ok | 1950 | 684 | 5 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 16 | ok | 3921 | 735 | 3 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-1000 | 1 | ok | 613 | 743 | 6 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 2 | ok | 926 | 573 | 12 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 4 | ok | 1072 | 378 | 12 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 8 | ok | 1922 | 612 | 30 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 16 | ok | 3568 | 695 | 16 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-2000 | 1 | ok | 725 | 731 | 12 | 0 | 0 | 0 | 0 | 12.2 |
| chunks-2000 | 2 | ok | 828 | 699 | 12 | 0 | 0 | 0 | 0 | 12.2 |
| chunks-2000 | 4 | ok | 1158 | 734 | 24 | 0 | 0 | 0 | 0 | 12.2 |
| chunks-2000 | 8 | ok | 1831 | 679 | 61 | 0 | 0 | 0 | 0 | 12.2 |
| chunks-2000 | 16 | ok | 3337 | 778 | 146 | 0 | 0 | 0 | 0 | 12.2 |
| chunks-bytes | 1 | ok | 755 | 548 | 22 | 0 | 0 | 0 | 0 | 22.1 |
| chunks-bytes | 2 | ok | 1056 | 791 | 44 | 0 | 0 | 0 | 0 | 22.1 |
| chunks-bytes | 4 | ok | 1482 | 668 | 88 | 0 | 0 | 0 | 0 | 22.1 |
| chunks-bytes | 8 | ok | 2121 | 710 | 155 | 0 | 0 | 0 | 0 | 22.1 |
| chunks-bytes | 16 | ok | 3626 | 813 | 343 | 0 | 0 | 1 | 0 | 22.1 |

Max concurrency with all runs ok: single 8, chunks-500 16, chunks-1000 16, chunks-2000 16, chunks-bytes 16

## ES 7.17 — rows of 25 KB

Index of 50000 rows.

| variant | concurrency | outcome | page ms | peak heap MB | peak request MB | peak inflight MB | trips | old GC | poll errors | raw MB per chunk |
|---|---|---|---|---|---|---|---|---|---|---|
| single | 1 | ok | 2353 | 797 | 251 | 0 | 0 | 0 | 0 | 250.9 |
| single | 2 | OOM | - | 802 | 45 | 0 | 0 | 0 | 0 | - |
| chunks-500 | 1 | ok | 2269 | 699 | 13 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 2 | ok | 2583 | 646 | 25 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 4 | ok | 4229 | 717 | 38 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 8 | ok | 7742 | 750 | 88 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 16 | ok | 16129 | 763 | 201 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-1000 | 1 | ok | 2372 | 742 | 25 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 2 | ok | 2557 | 629 | 50 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 4 | ok | 4201 | 750 | 100 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 8 | ok | 7867 | 754 | 201 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 16 | ok | 16202 | 854 | 402 | 0 | 0 | 2 | 0 | 25.1 |
| chunks-2000 | 1 | ok | 2294 | 706 | 50 | 0 | 0 | 0 | 0 | 50.2 |
| chunks-2000 | 2 | ok | 2797 | 760 | 100 | 0 | 0 | 0 | 0 | 50.2 |
| chunks-2000 | 4 | ok | 4713 | 788 | 201 | 0 | 0 | 0 | 0 | 50.2 |
| chunks-2000 | 8 | ok | 8347 | 1000 | 401 | 0 | 0 | 3 | 0 | 50.2 |
| chunks-2000 | 16 | OOM | 15113 | 1041 | 803 | 0 | 0 | 47 | 1 | 50.2 |
| chunks-bytes | 1 | ok | 2198 | 714 | 24 | 0 | 0 | 0 | 0 | 23.7 |
| chunks-bytes | 2 | ok | 2579 | 648 | 47 | 0 | 0 | 0 | 0 | 23.7 |
| chunks-bytes | 4 | ok | 5051 | 727 | 95 | 0 | 0 | 0 | 0 | 23.7 |
| chunks-bytes | 8 | ok | 13971 | 786 | 189 | 0 | 0 | 0 | 1 | 23.7 |
| chunks-bytes | 16 | ok | 16781 | 825 | 379 | 0 | 0 | 2 | 0 | 23.7 |

Max concurrency with all runs ok: single 1, chunks-500 16, chunks-1000 16, chunks-2000 8, chunks-bytes 16

# Large pages benchmark, 2026-12-02 (data-fair 6309515a3)

Pages of 10000 rows read in `_i` order. Each client reads its own start point; the first client of the first concurrency level of a cell starts without `search_after` (exact count path). Outcome is the worst of the runs of the cell; `data-node` cells are excluded from the comparison. Peaks are the maximum over the runs; page ms and raw MB per chunk are medians.

## ES 8.19 — rows of 6 KB

Index of 50000 rows.

| variant | concurrency | outcome | page ms | peak heap MB | peak request MB | peak inflight MB | trips | old GC | poll errors | raw MB per chunk |
|---|---|---|---|---|---|---|---|---|---|---|
| single | 1 | ok | 612 | 606 | 0 | 0 | 0 | 0 | 0 | 60.7 |
| single | 2 | ok | 818 | 740 | 0 | 0 | 0 | 0 | 0 | 60.7 |
| single | 4 | ok | 1277 | 726 | 0 | 0 | 0 | 0 | 0 | 60.7 |
| single | 8 | ok | 2123 | 837 | 0 | 0 | 0 | 0 | 0 | 60.7 |
| single | 16 | OOM | - | 1060 | 0 | 0 | 0 | 9 | 0 | - |
| chunks-500 | 1 | ok | 535 | 682 | 0 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 2 | ok | 571 | 660 | 0 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 4 | ok | 993 | 394 | 0 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 8 | ok | 1894 | 721 | 0 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-500 | 16 | ok | 3917 | 719 | 0 | 0 | 0 | 0 | 0 | 3.0 |
| chunks-1000 | 1 | ok | 429 | 186 | 0 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 2 | ok | 575 | 587 | 0 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 4 | ok | 969 | 684 | 0 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 8 | ok | 1877 | 621 | 0 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-1000 | 16 | ok | 3757 | 713 | 0 | 0 | 0 | 0 | 0 | 6.1 |
| chunks-2000 | 1 | ok | 607 | 667 | 0 | 0 | 0 | 0 | 0 | 12.1 |
| chunks-2000 | 2 | ok | 653 | 654 | 0 | 0 | 0 | 0 | 0 | 12.1 |
| chunks-2000 | 4 | ok | 970 | 581 | 0 | 0 | 0 | 0 | 0 | 12.1 |
| chunks-2000 | 8 | ok | 1872 | 594 | 0 | 0 | 0 | 0 | 0 | 12.1 |
| chunks-2000 | 16 | ok | 3606 | 794 | 0 | 0 | 0 | 0 | 0 | 12.1 |
| chunks-bytes | 1 | ok | 485 | 830 | 0 | 0 | 0 | 0 | 0 | 11.3 |
| chunks-bytes | 2 | ok | 613 | 494 | 0 | 0 | 0 | 0 | 0 | 11.3 |
| chunks-bytes | 4 | ok | 1057 | 779 | 0 | 0 | 0 | 0 | 0 | 11.3 |
| chunks-bytes | 8 | ok | 1899 | 846 | 0 | 0 | 0 | 0 | 0 | 11.3 |
| chunks-bytes | 16 | ok | 4266 | 825 | 0 | 0 | 0 | 0 | 0 | 11.3 |

Max concurrency with all runs ok: single 8, chunks-500 16, chunks-1000 16, chunks-2000 16, chunks-bytes 16

## ES 8.19 — rows of 25 KB

Index of 50000 rows.

| variant | concurrency | outcome | page ms | peak heap MB | peak request MB | peak inflight MB | trips | old GC | poll errors | raw MB per chunk |
|---|---|---|---|---|---|---|---|---|---|---|
| single | 1 | ok | 1835 | 767 | 0 | 0 | 0 | 0 | 0 | 250.7 |
| single | 2 | ok | 2405 | 782 | 0 | 0 | 0 | 0 | 0 | 250.7 |
| single | 4 | OOM | - | 1037 | 0 | 0 | 0 | 5 | 0 | - |
| chunks-500 | 1 | ok | 1726 | 630 | 0 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 2 | ok | 2080 | 702 | 0 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 4 | ok | 4000 | 719 | 0 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 8 | ok | 7719 | 811 | 0 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-500 | 16 | ok | 16086 | 756 | 0 | 0 | 0 | 0 | 0 | 12.5 |
| chunks-1000 | 1 | ok | 1770 | 745 | 0 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 2 | ok | 2284 | 721 | 0 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 4 | ok | 4107 | 724 | 0 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 8 | ok | 7848 | 829 | 0 | 0 | 0 | 0 | 0 | 25.1 |
| chunks-1000 | 16 | ok | 14498 | 820 | 0 | 0 | 0 | 1 | 0 | 25.1 |
| chunks-2000 | 1 | ok | 1724 | 720 | 0 | 0 | 0 | 0 | 0 | 50.1 |
| chunks-2000 | 2 | ok | 2321 | 693 | 0 | 0 | 0 | 0 | 0 | 50.1 |
| chunks-2000 | 4 | ok | 4267 | 762 | 0 | 0 | 0 | 0 | 0 | 50.1 |
| chunks-2000 | 8 | ok | 7561 | 839 | 0 | 0 | 0 | 0 | 0 | 50.1 |
| chunks-2000 | 16 | ok | 14589 | 1046 | 0 | 0 | 0 | 3 | 0 | 50.1 |
| chunks-bytes | 1 | ok | 2215 | 693 | 0 | 0 | 0 | 0 | 0 | 22.5 |
| chunks-bytes | 2 | ok | 2321 | 761 | 0 | 0 | 0 | 0 | 0 | 22.5 |
| chunks-bytes | 4 | ok | 4079 | 705 | 0 | 0 | 0 | 0 | 0 | 22.5 |
| chunks-bytes | 8 | ok | 7965 | 747 | 0 | 0 | 0 | 0 | 0 | 22.5 |
| chunks-bytes | 16 | ok | 14421 | 827 | 0 | 0 | 0 | 1 | 0 | 22.5 |

Max concurrency with all runs ok: single 2, chunks-500 16, chunks-1000 16, chunks-2000 16, chunks-bytes 16

