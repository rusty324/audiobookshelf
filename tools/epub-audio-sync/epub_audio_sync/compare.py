"""Compare two alignments of the same canonical text.

Neither aligner is ground truth, so this reports *agreement*: for sentences
both timed, how far apart their start times are. Large disagreement means at
least one is wrong; use it to find which books/regions to inspect by ear.
"""

from __future__ import annotations

import statistics
from typing import Dict, List, Sequence

from .models import SyncFragment


def compare_alignments(
    a: Sequence[SyncFragment],
    b: Sequence[SyncFragment],
    thresholds_ms: Sequence[int] = (500, 2000, 10000),
) -> Dict[str, object]:
    """Summarize start-time differences between two alignments.

    Fragments are paired by ``char_offset_start``. Returns counts, median / p95
    absolute difference (ms), the fraction within each threshold, and the
    signed median (positive = ``b`` is later than ``a``).
    """
    b_by_start = {f.char_offset_start: f for f in b}
    diffs: List[int] = []
    for f in a:
        other = b_by_start.get(f.char_offset_start)
        if other is not None:
            diffs.append(other.audio_start_ms - f.audio_start_ms)

    result: Dict[str, object] = {
        "fragments_a": len(a),
        "fragments_b": len(b),
        "fragments_common": len(diffs),
    }
    if not diffs:
        return result
    abs_diffs = sorted(abs(d) for d in diffs)
    p95 = abs_diffs[min(len(abs_diffs) - 1, int(0.95 * len(abs_diffs)))]
    result.update({
        "median_signed_ms": int(statistics.median(diffs)),
        "median_abs_ms": int(statistics.median(abs_diffs)),
        "p95_abs_ms": p95,
        "max_abs_ms": abs_diffs[-1],
        **{
            f"within_{t}ms": sum(d <= t for d in abs_diffs) / len(abs_diffs)
            for t in thresholds_ms
        },
    })
    return result


def format_report(stats: Dict[str, object], name_a: str, name_b: str) -> str:
    lines = [
        f"{name_a}: {stats['fragments_a']} timed sentences",
        f"{name_b}: {stats['fragments_b']} timed sentences",
        f"timed by both: {stats['fragments_common']}",
    ]
    if stats["fragments_common"]:
        lines += [
            f"median |start diff|: {stats['median_abs_ms']} ms "
            f"(signed {stats['median_signed_ms']:+d} ms; + means {name_b} later)",
            f"p95 |start diff|: {stats['p95_abs_ms']} ms, max {stats['max_abs_ms']} ms",
        ]
        for key, val in stats.items():
            if key.startswith("within_"):
                lines.append(f"within {key[7:]}: {val:.1%}")
    return "\n".join(lines)
