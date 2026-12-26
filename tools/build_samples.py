# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""サンプルの基板の表（boards/samples.js）を、リポジトリの頂上にある *.circuitsim（プロジェクトのファイル）から作る。

  python -I tools/build_samples.py

file:// のページは JSON のファイルを直接読めないので、サンプルの分だけ、この道具で 1 つの JS にまとめる。
.circuitsim を足したり書き換えたりしたら、これを流し直す（boards/samples.js は手で編集しない）。

.circuitsim の形（JSON。KiCad の .kicad_pro と同じく、基板の隣に置く。道筋は .circuitsim のある所から）:
  circuitsim  形式の版（今は 1）
  key         サンプルの名前（?board=<key>）。サンプルだけ
  order       メニューに並べる順。サンプルだけ
  board       KiCad の基板（.kicad_pcb）
  web         画面が file:// のまま読む基板の JS（tools/pcb2js.py などが作る）。サンプルだけ
  make        web を作る手順（無いときの案内）
  data        基板に載せる中身（{ file, var, make }。ROM や SD カード）
  settings    画面の設定（キーの意味は CIRCUITS.md の 5 節）
  conversion  基板化の記録（KiCad のアドオンが書く。{ by, at, fingerprint, note }）
"""
import json
import posixpath
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'boards' / 'samples.js'


def main():
    projects = []
    for p in sorted(ROOT.glob('*.circuitsim')):
        d = json.loads(p.read_text(encoding='utf-8'))
        if d.get('circuitsim') != 1 or not d.get('key') or not d.get('web'):
            sys.exit(f'{p.name}: サンプルには circuitsim: 1、key、web が要る')
        d['_file'] = p.name
        projects.append(d)
    projects.sort(key=lambda d: (d.get('order', 999), d['key']))
    keys = [d['key'] for d in projects]
    if len(set(keys)) != len(keys):
        sys.exit(f'key が重なっている: {keys}')
    table = {}
    for d in projects:
        b = {'file': d['web'], **d.get('settings', {})}
        if d.get('make'):
            b['make'] = d['make']
        if d.get('data'):
            b['data'] = posixpath.normpath(d['data']['file'])
            b['dataVar'] = d['data']['var']
            if d['data'].get('make'):
                b['dataMake'] = d['data']['make']
        b['project'] = d['_file']
        table[d['key']] = b
    body = ',\n'.join(f'    {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}' for k, v in table.items())
    OUT.write_text('// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>\n'
                   '// tools/build_samples.py が、リポジトリの頂上の *.circuitsim（プロジェクトのファイル）から作った。直接編集しないこと。\n'
                   '// サンプルの基板（画面の「ファイル ▸ サンプル」と、確認用の index.html?board=<key>）\n'
                   f'window.CIRCUITSIM_SAMPLES = {{\n{body},\n}};\n', encoding='utf-8', newline='\n')
    print(f'{OUT.relative_to(ROOT)}: {len(table)} 件（{", ".join(keys)}）')


if __name__ == '__main__':
    main()
