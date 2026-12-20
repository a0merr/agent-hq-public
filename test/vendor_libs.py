"""scripts/vendor_libs.py: follows a module's relative imports, drops source maps, writes a manifest that
--check verifies. Offline (a fake CDN). Run:  python test/vendor_libs.py"""
from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("vendor_libs", HERE.parent / "scripts" / "vendor_libs.py")
vl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vl)

FILES = {
    "three@0.170.0/build/three.module.js": "import { A } from './three.core.js';\nexport * from './three.core.js';\n//# sourceMappingURL=three.module.js.map\n",
    "three@0.170.0/build/three.core.js": "export const A = 1;\n",
    "three@0.170.0/examples/jsm/postprocessing/EffectComposer.js": "import { X } from 'three';\nimport { CopyShader } from '../shaders/CopyShader.js';\nimport { ShaderPass } from \"./ShaderPass.js\";\n",
    "three@0.170.0/examples/jsm/postprocessing/ShaderPass.js": "import { Pass } from './Pass.js';\n",
    "three@0.170.0/examples/jsm/postprocessing/Pass.js": "export class Pass {}\n",
    "three@0.170.0/examples/jsm/shaders/CopyShader.js": "export const CopyShader = {};\n",
    "@xterm/xterm@6.0.0/lib/xterm.mjs": "export class Terminal {}\n",
    "@xterm/xterm@6.0.0/css/xterm.css": ".xterm { color: red }\n",
}
asked = []


def fake_get(url):
    rel = url[len(vl.CDN):]
    asked.append(rel)
    return FILES.get(rel, "export {};\n").encode()


vl.LIBS = {"three@0.170.0": ["build/three.module.js", "examples/jsm/postprocessing/EffectComposer.js"],
           "@xterm/xterm@6.0.0": ["lib/xterm.mjs", "css/xterm.css"]}
assert vl.relative_imports(FILES["three@0.170.0/examples/jsm/postprocessing/EffectComposer.js"],
                           "examples/jsm/postprocessing/EffectComposer.js") == \
    ["examples/jsm/postprocessing/ShaderPass.js", "examples/jsm/shaders/CopyShader.js"]
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp)
    m = vl.vendor(fake_get, out)
    assert sorted(m) == sorted(FILES), sorted(m)          # three.core.js, ShaderPass, Pass and CopyShader came along
    assert len(asked) == len(set(asked)) == len(FILES)     # each file fetched once
    assert "sourceMappingURL" not in (out / "three@0.170.0/build/three.module.js").read_text()
    assert json.loads((out / "manifest.json").read_text())["@xterm/xterm@6.0.0/css/xterm.css"].startswith("sha384-")
    assert vl.check(out) == []
    (out / "three@0.170.0/build/three.core.js").write_text("export const A = 2;\n")
    (out / "@xterm/xterm@6.0.0/lib/xterm.mjs").unlink()
    assert sorted(vl.check(out)) == ["changed three@0.170.0/build/three.core.js", "missing @xterm/xterm@6.0.0/lib/xterm.mjs"]
    assert "run python scripts" in vl.check(out / "nowhere")[0]
print("vendor libs: ok")
