#!/usr/bin/env python3
"""fsr_src health: looped or dangling links under fsr_src/ and a missing app shell (app.unmin.js).

Used by `make doctor` (works with LOCAL=1, no box) and by the e2e global setup, so both say the same thing.
Exit 0 = healthy, 1 = a problem (each printed with the fix). Usage: fsr_src_check.py [--root <repo root>]
"""
import argparse
import os
import sys
from pathlib import Path

FIX = "run `make assets` in the shared checkout (after removing any looped link named above)"


def problems(root: Path) -> list[str]:
    src = root / "fsr_src"
    if not src.is_dir():
        return [f"{src} is missing"]
    out = []
    for e in sorted(src.iterdir()):
        if not e.is_symlink():
            continue
        try:
            e.resolve(strict=True)
        except (OSError, RuntimeError):
            target = os.readlink(e)
            loop = Path(target) == e or Path(os.path.normpath(e.parent / target)) == e
            out.append(f"{e.relative_to(root)} -> {target} is a {'self-referencing loop' if loop else 'looped or dangling link'}")
    shell = [src / "app.unmin.js", src / "app_min" / "app.unmin.js"]
    if not any(p.is_file() for p in shell):
        out.append("fsr_src/app.unmin.js is missing (the FortiSOAR app shell; mock e2e and the lint index need it)")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent))
    a = ap.parse_args()
    bad = problems(Path(a.root))
    if not bad:
        print("fsr_src: OK (app shell present, no looped or dangling links)")
        return 0
    for b in bad:
        print(f"fsr_src: FAIL {b}", file=sys.stderr)
    print(f"fsr_src: fix: {FIX}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
