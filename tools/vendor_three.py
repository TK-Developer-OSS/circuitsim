# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""three.js の ES モジュールを、ふつうの <script> で読める形にする（file:// では ES モジュールのファイルを読めないため。CORS で止まる）。

  python -I tools/vendor_three.py <three.module.js> <OrbitControls.js> <出力のフォルダー>

入力は unpkg の three@<版>/build/three.module.js と examples/jsm/controls/OrbitControls.js（中身は変えない。読むだけ）。
出力:
  three.classic.js          … 全体を関数で包み、最後の export { … } を window.THREE = { … } にする
  OrbitControls.classic.js  … 頭の import { … } from 'three' を window.THREE から取り出す形にし、export を window.THREE_ADDONS.OrbitControls にする
ほかの書き換えはしない（ライブラリーのコードはそのまま）。版を上げるときは、このスクリプトを流し直す。
"""
import re
import sys
from pathlib import Path


def names(block):
    out = []
    for item in [x.strip() for x in block.split(',') if x.strip()]:
        m = re.fullmatch(r'(\w+)(?:\s+as\s+(\w+))?', item)
        if not m:
            sys.exit(f'読めない名前: {item}')
        out.append((m.group(1), m.group(2) or m.group(1)))
    return out


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    three, orbit, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    t = three.read_text(encoding='utf-8')
    exports = list(re.finditer(r'^export \{([^}]*)\};\s*$', t, re.M))
    if len(exports) != 1 or re.search(r'^\s*(import|export)\b', t[:exports[0].start()] + t[exports[0].end():], re.M) or 'import.meta' in t:
        sys.exit('three.module.js の形が想定と違います（export が最後の 1 つだけ、import なし、のはず）')
    body = t[:exports[0].start()]
    obj = ', '.join(f'{b}: {a}' for a, b in names(exports[0].group(1)))
    head = '// three.js（MIT。LICENSE を参照）を tools/vendor_three.py で <script> 用に包んだもの。直接編集しないこと\n'
    (out / 'three.classic.js').write_text(f"{head}(function () {{\n'use strict';\n{body}\nwindow.THREE = Object.freeze({{ {obj} }});\n}})();\n", encoding='utf-8')

    o = orbit.read_text(encoding='utf-8')
    imp = re.match(r"\s*import \{([^}]*)\} from 'three';", o)
    exp = list(re.finditer(r'^export \{([^}]*)\};\s*$', o, re.M))
    if not imp or len(exp) != 1:
        sys.exit('OrbitControls.js の形が想定と違います')
    rest = o[imp.end():exp[0].start()]
    if re.search(r'^\s*(import|export)\b', rest, re.M):
        sys.exit('OrbitControls.js に、ほかの import / export があります')
    take = ', '.join(a if a == b else f'{a}: {b}' for a, b in names(imp.group(1)))
    give = ''.join(f'window.THREE_ADDONS.{b} = {a};\n' for a, b in names(exp[0].group(1)))
    (out / 'OrbitControls.classic.js').write_text(f"{head}(function () {{\n'use strict';\nconst {{ {take} }} = window.THREE;\n{rest}\nwindow.THREE_ADDONS = window.THREE_ADDONS || {{}};\n{give}}})();\n", encoding='utf-8')
    print(f'{out}: three.classic.js, OrbitControls.classic.js')


if __name__ == '__main__':
    main()
