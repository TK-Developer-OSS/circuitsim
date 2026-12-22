# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""KiCad の基板（.kicad_pcb）を、ワイヤラッピングの基板として画面（index.html）に出せる JS ファイルにする。

  python -I tools/pcb_wirewrap.py <入力.kicad_pcb> <出力.js> [--drop U10,X2] [--move X1.5=CPU_CLK] [--vdd +5V] [--gnd GND] [--margin 5] [--width 0.4] [--layer B.Cu]

配線の済んでいない基板（手で配線するユニバーサル基板、配線の途中の基板）を、そのまま動かして見るための道具。入力は読むだけで、書き換えない。
  - 部品の位置とパッド（番号、ネット、足の名前）は、入力のまま使う
  - 入力にある配線・ビア・ベタは捨て、ネットごとに、パッドからパッドへまっすぐな線を張る（いちばん短くつながる木。ワイヤラッピングの数珠つなぎと同じ形）。線は裏面（B.Cu）に置く
  - 基板の枠は、入力の枠（Edge.Cuts）と、残した部品のパッド全部が入る四角にする（枠の外に置いたままの部品があっても表示できるように）
  - 相手のいないパッド（そのネットにパッドが 1 個だけ）には、短い線の切れ端（1.27 mm）を付ける。画面の回路は「線の端がある所」を接点にするので、線が無いパッドは回路から外れてしまうため
  - --move 部品.足=ネット: その足を、別のネットへつなぎ替える（コンマで区切って並べる。代わりの部品に置き換えて動かすとき用。例: 発振器の出力を分周のあとのネットへ直接つなぐ）
  - --width / --layer: 線の太さ [mm] と、線を置く面（既定は裏面。F.Cu にすると表に張る）
  - --drop: 載せない部品（実装していないもの）。--vdd / --gnd: 電源のネットの名前（シミュレータの /VDD、/GND に付け替える）
出力は window.KICAD_PCB = "…"（sim/kicad_pcb.js が読める、最小限の S 式。KiCad では開けない）。
"""
import json
import math
import sys


def parse(text):
    """S 式を入れ子のリストにする（文字列は ('s', 中身) の組にして、名前と区別する）"""
    i, n = 0, len(text)
    stack, cur = [], []
    while i < n:
        ch = text[i]
        if ch == '(':
            stack.append(cur)
            cur = []
            i += 1
        elif ch == ')':
            done = cur
            cur = stack.pop()
            cur.append(done)
            i += 1
        elif ch == '"':
            j, s = i + 1, []
            while text[j] != '"':
                if text[j] == '\\':
                    j += 1
                s.append(text[j])
                j += 1
            cur.append(('s', ''.join(s)))
            i = j + 1
        elif ch.isspace():
            i += 1
        else:
            j = i
            while j < n and not text[j].isspace() and text[j] not in '()':
                j += 1
            cur.append(text[i:j])
            i = j
    return cur[0]


def val(x):
    return x[1] if isinstance(x, tuple) else x


def child(node, name):
    for c in node:
        if isinstance(c, list) and c and c[0] == name:
            return c
    return None


def children(node, name):
    return [c for c in node if isinstance(c, list) and c and c[0] == name]


def rotate(x, y, deg):
    a = math.radians(deg)
    return x * math.cos(a) + y * math.sin(a), -x * math.sin(a) + y * math.cos(a)


def q(s):
    return json.dumps(s, ensure_ascii=False)


def main():
    args = sys.argv[1:]
    opt = {'--drop': '', '--move': '', '--vdd': '+5V', '--gnd': 'GND', '--margin': '5', '--width': '0.4', '--layer': 'B.Cu'}
    pos = []
    k = 0
    while k < len(args):
        if args[k] in opt:
            opt[args[k]] = args[k + 1]
            k += 2
        else:
            pos.append(args[k])
            k += 1
    src, dst = pos
    drop = {r for r in opt['--drop'].split(',') if r}
    margin = float(opt['--margin'])
    move = dict(m.split('=', 1) for m in opt['--move'].split(',') if m)
    with open(src, encoding='utf-8') as f:
        root = parse(f.read())
    nets = {}
    for nd in children(root, 'net'):
        if len(nd) > 2:
            nets[nd[1]] = val(nd[2])

    def net_of(node):
        nd = child(node, 'net')
        if nd is None:
            return ''
        name = val(nd[2]) if len(nd) > 2 else nets.get(nd[1], val(nd[1]))
        return '/VDD' if name == opt['--vdd'] else '/GND' if name == opt['--gnd'] else name

    # 枠: Edge.Cuts の図形の端
    xs, ys = [], []
    for kind in ('gr_line', 'gr_rect', 'gr_arc', 'gr_poly', 'gr_circle'):
        for g in children(root, kind):
            if val(child(g, 'layer')[1]) != 'Edge.Cuts':
                continue
            for key in ('start', 'end', 'mid', 'center'):
                c = child(g, key)
                if c:
                    xs.append(float(c[1]))
                    ys.append(float(c[2]))
            pts = child(g, 'pts')
            for xy in children(pts, 'xy') if pts else []:
                xs.append(float(xy[1]))
                ys.append(float(xy[2]))

    fps, by_net, dropped = [], {}, []
    for fp in children(root, 'footprint'):
        prop = {val(p[1]): val(p[2]) for p in children(fp, 'property')}
        ref = prop.get('Reference', '?')
        if ref in drop:
            dropped.append(ref)
            continue
        at = child(fp, 'at')
        fx, fy, rot = float(at[1]), float(at[2]), float(at[3]) if len(at) > 3 else 0.0
        pads = []
        for p in children(fp, 'pad'):
            pat = child(p, 'at')
            px, py = float(pat[1]), float(pat[2])
            size = child(p, 'size')
            dr = child(p, 'drill')
            drill = 0.0
            if dr:
                nums = [float(v) for v in dr[1:] if isinstance(v, str) and v.replace('.', '', 1).isdigit()]
                drill = min(nums) if nums else 0.0
            fn = child(p, 'pinfunction')
            num = val(p[1])
            net = move.get(f'{ref}.{num}', net_of(p))
            rx, ry = rotate(px, py, rot)
            ax, ay = fx + rx, fy + ry
            pads.append({'num': num, 'shape': p[3], 'x': px, 'y': py, 'w': float(size[1]), 'h': float(size[2]), 'drill': drill, 'net': net, 'func': val(fn[1]) if fn else ''})
            if num != '':
                xs.append(ax)
                ys.append(ay)
            if net and num != '':
                by_net.setdefault(net, []).append((ax, ay))
        fps.append({'lib': val(fp[1]), 'ref': ref, 'value': prop.get('Value', ''), 'x': fx, 'y': fy, 'rot': rot, 'pads': pads})

    # ネットごとに、パッドをいちばん短くつなぐ木（プリム法）。同じ場所のパッドは 1 つにまとめる
    segs = []
    for net, pts in by_net.items():
        # 座標は丸めない（画面の側が同じ式で出すパッドの位置と、1 µm の丸めの境目でずれないように、同じ値をそのまま書く）
        pts = sorted({(round(x, 3), round(y, 3)): (x, y) for x, y in pts}.values())
        if len(pts) < 2:
            segs.append((pts[0], (pts[0][0] + 1.27, pts[0][1]), net))
            continue
        best = {i: (math.dist(pts[0], pts[i]), 0) for i in range(1, len(pts))}
        while best:
            i = min(best, key=lambda j: best[j][0])
            _, frm = best.pop(i)
            segs.append((pts[frm], pts[i], net))
            for j in best:
                d = math.dist(pts[i], pts[j])
                if d < best[j][0]:
                    best[j] = (d, i)

    x0, y0, x1, y1 = min(xs) - margin, min(ys) - margin, max(xs) + margin, max(ys) + margin
    out = ['(kicad_pcb', f'(gr_rect (start {x0:.3f} {y0:.3f}) (end {x1:.3f} {y1:.3f}) (layer "Edge.Cuts"))']
    for fp in fps:
        out.append(f'(footprint {q(fp["lib"])} (at {fp["x"]!r} {fp["y"]!r} {fp["rot"]:g}) (property "Reference" {q(fp["ref"])}) (property "Value" {q(fp["value"])})')
        for p in fp['pads']:
            out.append(f' (pad {q(p["num"])} thru_hole {p["shape"]} (at {p["x"]!r} {p["y"]!r}) (size {p["w"]:g} {p["h"]:g})'
                       + (f' (drill {p["drill"]:g})' if p['drill'] else '') + (f' (net {q(p["net"])})' if p['net'] else '')
                       + (f' (pinfunction {q(p["func"])})' if p['func'] else '') + ')')
        out.append(')')
    for a, b, net in segs:
        out.append(f'(segment (start {a[0]!r} {a[1]!r}) (end {b[0]!r} {b[1]!r}) (width {opt["--width"]}) (layer "{opt["--layer"]}") (net {q(net)}))')
    out.append(')')
    with open(dst, 'w', encoding='utf-8', newline='\n') as f:
        f.write('// tools/pcb_wirewrap.py が作った（ワイヤラッピングの線つき）。直接編集しないこと\n')
        f.write(f'window.KICAD_PCB = {json.dumps(chr(10).join(out), ensure_ascii=False)};\n')
    total = sum(math.dist(a, b) for a, b, _ in segs)
    print(f'部品 {len(fps)} 個（載せない {sorted(dropped)}）、ネット {len(by_net)}、線 {len(segs)} 本（合計 {total / 1000:.1f} m）、枠 {x1 - x0:.0f} × {y1 - y0:.0f} mm')


if __name__ == '__main__':
    main()
