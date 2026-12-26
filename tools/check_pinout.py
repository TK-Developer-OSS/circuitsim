# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""部品のモデルの足の番号を、KiCad の回路図のライブラリと照らし合わせる（電源、GND、入力か出力か、トランジスタの足の並びと極性）。
  node tools/export_catalog.js         … 先に（モデルの一覧を catalog.json へ）
  python -I tools/check_pinout.py [KiCad の symbols フォルダ]
ライブラリに無い部品は飛ばす。食い違いを 1 行ずつ出す。"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
found = [p for d in 'CD' for p in sorted(Path(f'{d}:/Program Files/KiCad').glob('*/share/kicad/symbols'))]
LIB = Path(sys.argv[1]) if len(sys.argv) > 1 else (found[-1] if found else None)
if not LIB or not LIB.is_dir():
    sys.exit('KiCad の symbols フォルダが見つかりません。引数で渡してください')


def parse(text):
    top = []
    stack = [top]
    for m in re.finditer(r'"((?:[^"\\]|\\.)*)"|([()])|([^\s()"]+)', text):
        if m[2] == '(':
            node = []
            stack[-1].append(node)
            stack.append(node)
        elif m[2] == ')':
            stack.pop()
        else:
            stack[-1].append(m[1] if m[1] is not None else m[3])
    return top[0]


def load(name):
    """{ 部品: { 足の番号: (名前, 種類) } }"""
    raw = {}
    for s in parse((LIB / f'{name}.kicad_sym').read_text(encoding='utf-8'))[1:]:
        if s[0] != 'symbol':
            continue
        ext = [k[1] for k in s if k[0] == 'extends']
        pins = {}
        for unit in s:
            for p in unit if unit[0] == 'symbol' else []:
                if p[0] == 'pin':
                    d = {k[0]: k[1] for k in p if isinstance(k, list) and len(k) > 1}
                    pins[d['number']] = (d['name'], p[1])
        raw[s[1]] = (ext[0] if ext else None, pins)
    out = {}
    for k, (e, p) in raw.items():
        while e:
            e, p = raw[e]
        out[k] = p
    return out


cat = json.loads((ROOT / 'kicad_addon/plugins/catalog.json').read_text(encoding='utf-8'))
libs = {}
for f in ('74xx', '74xGxx', '4xxx', '4xxx_IEEE', 'Timer', 'Comparator', 'Transistor_Array'):
    if (LIB / f'{f}.kicad_sym').exists():
        for k, v in load(f).items():
            libs.setdefault(re.sub(r'^74(LS|HC|HCT|AHC|AHCT|AC|ACT|LV|)(?=\d)', '74', k.upper()), (k, v))
bad = seen = 0
missing = []
for ic in cat['ics']:
    n = ic['model'].upper()
    keys = [re.sub(r'^74[A-Z]+(?=\d)', '74', n), n, f'{n}A', f'{n}XN', f'{n}XD', f'{n}P']
    hit = next((libs[k] for k in keys if k in libs), None) or next((v for k, v in libs.items() if len(n) > 4 and k.startswith(n)), None)
    if not hit:
        missing.append(ic['model'])
        continue
    seen += 1
    name, pins = hit
    say = []
    for role, num in (('VCC', ic['vcc']), ('GND', ic['gnd'])):
        p = pins.get(str(num))
        if num and num != '-' and p and not re.search(r'power', p[1]):
            say.append(f'{role} = {num} 番だが、ライブラリは {p[0]}（{p[1]}）')
    for role, nums, wrong in (('入力', ic['pins']['inputs'], r'^(output|tri_state|open_collector|power)'), ('出力', ic['pins']['outputs'], r'^(input|power)')):
        for num in nums:
            p = pins.get(str(num))
            if not p or num in ic['pins']['inputs'] and num in ic['pins']['outputs']:
                continue
            if re.search(wrong, p[1]):
                say.append(f'{num} 番を{role}にしているが、ライブラリは {p[0]}（{p[1]}）')
    if say:
        bad += 1
        print(f"{ic['model']}（{name}）: " + '、'.join(say))
print(f'IC: 照らし合わせた {seen}、食い違い {bad}、ライブラリに無い {len(missing)}: {" ".join(sorted(set(re.sub("^74[A-Z]+", "74", m) for m in missing)))}')

# トランジスタ: 足の並び（B C E / G D S）と極性
tr = {}
for f in ('Transistor_BJT', 'Transistor_FET', 'Transistor_FET_Other'):
    if (LIB / f'{f}.kicad_sym').exists():
        tr.update({k.upper(): v for k, v in load(f).items()})
bad = seen = 0
for pol, items in cat['transistorPins'].items():
    for name, order in items.items():
        p = tr.get(name.upper()) or next((v for k, v in sorted(tr.items()) if k.startswith(name.upper())), None)
        if not p or len(p) < 3 or not order:
            continue
        got = ''.join(re.sub(r'\d+$', '', p.get(str(i), ('?',))[0])[:1] for i in (1, 2, 3))
        seen += 1
        if got != order and sorted(got) == sorted(order):
            bad += 1
            print(f'{name}: モデルは {order}、ライブラリは {got}')
print(f'トランジスタ: 照らし合わせた {seen}、食い違い {bad}')
