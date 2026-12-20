#!/usr/bin/env python3
"""
Copies the browser libraries the HQ page runs (three.js for the office, xterm.js for PowerShell) into
public/vendor, so the page runs no script from another site.

Security review, Dec 19 2026: the HQ page can open PowerShell on this PC, and it loaded three.js and xterm.js
from cdn.jsdelivr.net with nothing checking what came back. Served from the HQ's own address, the Content
Security Policy allows scripts from 'self' only, and public/vendor/manifest.json keeps each file's SHA-384 so
`npm test` (test/vendor.mjs) notices a file that changed.

Usage (needs the internet once; pinned versions, so running it again gets the same files):
    python scripts\\vendor_libs.py           download into public\\vendor and write the manifest
    python scripts\\vendor_libs.py --check   check public\\vendor against the manifest (no internet)
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import posixpath
import re
import sys
import urllib.request
from pathlib import Path

CDN = "https://cdn.jsdelivr.net/npm/"
OUT = Path(__file__).resolve().parent.parent / "public" / "vendor"
# What app.js imports; anything those files import from their own package comes along.
LIBS = {
    "three@0.170.0": [
        "build/three.module.js",
        "examples/jsm/controls/OrbitControls.js",
        "examples/jsm/renderers/CSS2DRenderer.js",
        "examples/jsm/postprocessing/EffectComposer.js",
        "examples/jsm/postprocessing/RenderPass.js",
        "examples/jsm/postprocessing/UnrealBloomPass.js",
        "examples/jsm/postprocessing/OutputPass.js",
        "examples/jsm/geometries/RoundedBoxGeometry.js",
        "examples/jsm/utils/BufferGeometryUtils.js",
    ],
    "@xterm/xterm@6.0.0": ["lib/xterm.mjs", "css/xterm.css"],
    "@xterm/addon-fit@0.11.0": ["lib/addon-fit.mjs"],
}
RELATIVE = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}/[^"']+)["']""")
SOURCE_MAP = re.compile(r"^\s*//# sourceMappingURL=.*$", re.M)


def sri(data: bytes) -> str:
    return "sha384-" + base64.b64encode(hashlib.sha384(data).digest()).decode()


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "agent-hq-vendor"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return res.read()


def relative_imports(text: str, path: str) -> list[str]:
    """Package paths a module imports with ./ or ../ (bare names like "three" go through the import map)."""
    base = posixpath.dirname(path)
    return sorted({posixpath.normpath(posixpath.join(base, m)) for m in RELATIVE.findall(text)})


def vendor(get=fetch, out: Path = OUT) -> dict:
    manifest: dict = {}
    for pkg, entries in LIBS.items():
        todo, done = list(entries), set()
        while todo:
            path = todo.pop()
            if path in done:
                continue
            done.add(path)
            data = get(f"{CDN}{pkg}/{path}")
            if path.endswith((".js", ".mjs")):
                text = data.decode("utf-8")
                todo += [p for p in relative_imports(text, path) if p not in done]
                data = SOURCE_MAP.sub("", text).encode("utf-8")  # no maps: devtools would ask the CDN for them
            dest = out / pkg / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            manifest[f"{pkg}/{path}"] = sri(data)
    (out / "manifest.json").write_text(json.dumps(dict(sorted(manifest.items())), indent=1) + "\n", encoding="utf-8")
    return manifest


def check(out: Path = OUT) -> list[str]:
    """Problems with public/vendor: missing files, or files that no longer match the manifest."""
    try:
        manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ["public/vendor/manifest.json is missing: run python scripts\\vendor_libs.py"]
    bad = []
    for rel, want in manifest.items():
        f = out / rel
        if not f.is_file():
            bad.append(f"missing {rel}")
        elif sri(f.read_bytes()) != want:
            bad.append(f"changed {rel}")
    return bad


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Copy three.js and xterm.js into public/vendor")
    ap.add_argument("--check", action="store_true", help="check the copies against the manifest")
    args = ap.parse_args(argv)
    if args.check:
        bad = check()
        print("\n".join(bad) if bad else "public/vendor matches its manifest")
        return 1 if bad else 0
    manifest = vendor()
    print(f"Copied {len(manifest)} files into public/vendor ({sum((OUT / k).stat().st_size for k in manifest) // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
