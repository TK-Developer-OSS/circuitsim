# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""KiCad の .kicad_pcb を読み、基板の枠の外に置いてある部品を、枠の中の空いている所へ自動で置く。

  python tools/auto_place.py <入力.kicad_pcb> <出力.kicad_pcb> [--skip U10,X2] [--margin 2.54] [--svg 図.svg]

- 入力のファイルは書き換えない。出力は、動かした部品の位置と向き（at）だけが違う写し。
- 枠（Edge.Cuts の閉じた線）の中に足がある部品は「置いてある」とみなして動かさない。足が全部枠の外にある部品を置く。
  --skip に書いた部品と、KiCad で「実装しない（DNP）」にしてある部品は置かない。
- 枠の外で領域（コートヤード）が触れ合っている部品（IC と、その横に並べたピンヘッダなど）は、ひとかたまりのまま動かす。
- 置く場所の決め方:
    1. 格子は 2.54 mm。位置合わせは、その基板に置いてあるスルーホールの足から取る。
    2. ユニバーサル基板の穴の絵（銅でも外形でもない層の円がたくさん並んでいるもの）があれば、スルーホールの足は穴の上にだけ置く。
    3. 足は、ほかの部品の足が入っている穴や、別のネットの配線の上には置かない。部品の領域（コートヤード）は、ほかの部品と重ねない（--margin ぶん空ける）。
    4. その中で、つながる相手の足までの距離（同じネットの一番近い足まで、縦 + 横）の合計が一番小さい所を選ぶ。向きは 90 度ずつ 4 通り試す。
       電源のネット（GND、+5V など）は数えない。同じ種類の部品が多く向いている向きを少し優先する。
    5. 電源にしかつながらない部品（電源のコンデンサなど）は、電源の入口（電源のネットにつながる、足が 6 本以下のコネクタ）の近くに置く。
       IC ごとのパスコンを、その IC の横に置くことは、まだしない。
- 基板が 2 枚以上あるファイルでは、つながる相手の足が一番多い基板の中にだけ置く（場所が無いからといって、別の基板へは回さない）。
  場所が無いときは、空ける幅（--margin）を半分、0 と狭めて試す。それでも無ければ「置けない」と報告して、枠の外に残す。
- つながりの多いかたまりから順に置く（先に置いたものは、あとのものから「置いてある」部品に見える）。
"""
import io
import math
import re
import sys
from collections import Counter, defaultdict

PITCH = 2.54
TOKEN = re.compile(r'\(|\)|"(?:\\.|[^"\\])*"|[^\s()"]+')
POWER = re.compile(r'^/?(GND|GNDA|GNDD|VCC|VDD|VSS|VEE|VBUS|\+\d.*|-\d.*)$', re.I)


class Node(list):
    """S 式の 1 つの括弧。s〜e が元の文字列での位置。"""
    __slots__ = ('s', 'e')


def parse(text):
    root = None
    stack = []
    for m in TOKEN.finditer(text):
        t = m.group()
        if t == '(':
            n = Node()
            n.s = m.start()
            if stack:
                stack[-1].append(n)
            stack.append(n)
        elif t == ')':
            n = stack.pop()
            n.e = m.end()
            if not stack:
                root = n
        else:
            stack[-1].append(t[1:-1].replace('\\"', '"').replace('\\\\', '\\') if t[0] == '"' else t)
    return root


def kids(node, name):
    return [c for c in node if isinstance(c, Node) and c and c[0] == name]


def kid(node, name):
    for c in node:
        if isinstance(c, Node) and c and c[0] == name:
            return c
    return None


def rot(x, y, deg):
    """KiCad の回し方（画面は y が下向き。角度は反時計回り）。"""
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c + y * s, -x * s + y * c


def fnum(v):
    return float(v)


def fmt(v):
    s = f'{v:.4f}'.rstrip('0').rstrip('.')
    return '0' if s in ('-0', '') else s


def inside(poly, x, y):
    n, hit = len(poly), False
    for i in range(n):
        x0, y0 = poly[i]
        x1, y1 = poly[(i + 1) % n]
        if (y0 > y) != (y1 > y) and x < x0 + (y - y0) * (x1 - x0) / (y1 - y0):
            hit = not hit
    return hit


def seg_dist(px, py, x0, y0, x1, y1):
    dx, dy = x1 - x0, y1 - y0
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((px - x0) * dx + (py - y0) * dy) / L))
    return math.hypot(px - x0 - t * dx, py - y0 - t * dy)


class Foot:
    pass


def read_footprints(root):
    out = []
    for i, n in enumerate(kids(root, 'footprint')):
        f = Foot()
        f.i, f.node, f.lib = i, n, n[1]
        at = kid(n, 'at')
        f.at, f.x, f.y, f.r = at, fnum(at[1]), fnum(at[2]), fnum(at[3]) if len(at) > 3 else 0.0
        f.layer = kid(n, 'layer')[1]
        prop = {p[1]: p[2] for p in kids(n, 'property') if len(p) > 2}
        text = {t[1]: t[2] for t in kids(n, 'fp_text') if len(t) > 2}
        f.ref = prop.get('Reference', text.get('reference', '?'))
        f.value = prop.get('Value', text.get('value', ''))
        attr = kid(n, 'attr')
        f.dnp = bool(attr and 'dnp' in attr) or kid(n, 'dnp') is not None
        f.pads = []
        for p in kids(n, 'pad'):
            pa = kid(p, 'at')
            net = kid(p, 'net')
            name = '' if net is None else (net[2] if len(net) > 2 else net[1])
            size = kid(p, 'size')
            f.pads.append({'num': p[1], 'th': p[2] == 'thru_hole', 'x': fnum(pa[1]), 'y': fnum(pa[2]), 'net': name,
                           'r': max(fnum(size[1]), fnum(size[2])) / 2 if size else 0.8})
        # 領域（コートヤード）の箱。無ければ足の範囲を少し広げたもの
        pts = []
        for kind in ('fp_line', 'fp_rect', 'fp_poly', 'fp_circle', 'fp_arc'):
            for g in kids(n, kind):
                lay = kid(g, 'layer')
                if not lay or not lay[1].endswith('.CrtYd'):
                    continue
                for key in ('start', 'end', 'mid'):
                    q = kid(g, key)
                    if q:
                        pts.append((fnum(q[1]), fnum(q[2])))
                c = kid(g, 'center')
                if c and kid(g, 'end'):
                    rr = math.hypot(fnum(kid(g, 'end')[1]) - fnum(c[1]), fnum(kid(g, 'end')[2]) - fnum(c[2]))
                    pts += [(fnum(c[1]) - rr, fnum(c[2]) - rr), (fnum(c[1]) + rr, fnum(c[2]) + rr)]
                pp = kid(g, 'pts')
                if pp:
                    pts += [(fnum(q[1]), fnum(q[2])) for q in kids(pp, 'xy')]
        if not pts:
            pts = [(p['x'] - p['r'] - 0.5, p['y'] - p['r'] - 0.5) for p in f.pads] + [(p['x'] + p['r'] + 0.5, p['y'] + p['r'] + 0.5) for p in f.pads] or [(-1, -1), (1, 1)]
        f.box = (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))
        out.append(f)
    return out


def abs_pads(f, x=None, y=None, r=None):
    x, y, r = f.x if x is None else x, f.y if y is None else y, f.r if r is None else r
    res = []
    for p in f.pads:
        dx, dy = rot(p['x'], p['y'], r)
        res.append((x + dx, y + dy, p))
    return res


def abs_box(f, x=None, y=None, r=None):
    x, y, r = f.x if x is None else x, f.y if y is None else y, f.r if r is None else r
    c = [rot(px, py, r) for px in (f.box[0], f.box[2]) for py in (f.box[1], f.box[3])]
    return (x + min(p[0] for p in c), y + min(p[1] for p in c), x + max(p[0] for p in c), y + max(p[1] for p in c))


def read_edges(root):
    """Edge.Cuts の線を輪につなぐ。返り値: 閉じた輪（多角形）のリスト、閉じていない線の箱のリスト、円のリスト。"""
    segs, circles = [], []
    on_edge = lambda g: kid(g, 'layer') and kid(g, 'layer')[1] == 'Edge.Cuts'
    P = lambda q: (fnum(q[1]), fnum(q[2]))
    for g in kids(root, 'gr_line'):
        if on_edge(g):
            segs.append((P(kid(g, 'start')), P(kid(g, 'end'))))
    for g in kids(root, 'gr_arc'):
        if on_edge(g):
            a, b = P(kid(g, 'start')), P(kid(g, 'end'))
            m = kid(g, 'mid')
            if m:
                segs += [(a, P(m)), (P(m), b)]
            else:
                segs.append((a, b))
    for g in kids(root, 'gr_rect'):
        if on_edge(g):
            (x0, y0), (x1, y1) = P(kid(g, 'start')), P(kid(g, 'end'))
            c = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
            segs += [(c[k], c[(k + 1) % 4]) for k in range(4)]
    for g in kids(root, 'gr_poly'):
        if on_edge(g):
            c = [P(q) for q in kids(kid(g, 'pts'), 'xy')]
            segs += [(c[k], c[(k + 1) % len(c)]) for k in range(len(c))]
    for g in kids(root, 'gr_circle'):
        if on_edge(g):
            c, e = P(kid(g, 'center')), P(kid(g, 'end'))
            circles.append((c[0], c[1], math.hypot(e[0] - c[0], e[1] - c[1])))
    key = lambda p: (round(p[0], 2), round(p[1], 2))
    adj = defaultdict(list)
    for k, (a, b) in enumerate(segs):
        adj[key(a)].append(k)
        adj[key(b)].append(k)
    used, loops, opens = set(), [], []
    for k0 in range(len(segs)):
        if k0 in used:
            continue
        # つながっている線をまとめる
        comp, todo = [], [k0]
        while todo:
            k = todo.pop()
            if k in used:
                continue
            used.add(k)
            comp.append(k)
            for end in segs[k]:
                todo += [j for j in adj[key(end)] if j not in used]
        deg = Counter(key(e) for k in comp for e in segs[k])
        if all(v == 2 for v in deg.values()):
            # 輪: 端をたどって頂点の並びにする
            k = comp[0]
            path, cur, left = [segs[k][0]], segs[k][1], set(comp) - {k}
            while left:
                path.append(cur)
                nxt = next(j for j in left if key(segs[j][0]) == key(cur) or key(segs[j][1]) == key(cur))
                left.discard(nxt)
                cur = segs[nxt][1] if key(segs[nxt][0]) == key(cur) else segs[nxt][0]
            loops.append(path)
        else:
            pts = [e for k in comp for e in segs[k]]
            opens.append((min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts)))
    return loops, opens, circles


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    opt = dict(a[2:].split('=', 1) if '=' in a else (a[2:], '1') for a in sys.argv[1:] if a.startswith('--'))
    if len(args) != 2:
        sys.exit(__doc__)
    src, dst = args
    if src.replace('\\', '/').lower() == dst.replace('\\', '/').lower():
        sys.exit('出力を入力と同じファイルにはできません（入力は書き換えない）')
    skip = set(filter(None, opt.get('skip', '').split(',')))
    margin = float(opt.get('margin', PITCH))
    text = io.open(src, encoding='utf-8', newline='').read()
    root = parse(text)
    feet = read_footprints(root)
    loops, opens, cuts = read_edges(root)
    if not loops:
        sys.exit('基板の枠（Edge.Cuts の閉じた線）が見つかりません')
    # 外側の輪 = 基板。ほかの輪の中にある輪 = くり抜き
    boards = [lp for lp in loops if not any(o is not lp and inside(o, lp[0][0], lp[0][1]) for o in loops)]
    span = lambda lp: (max(p[0] for p in lp) - min(p[0] for p in lp)) * (max(p[1] for p in lp) - min(p[1] for p in lp))
    boards.sort(key=span, reverse=True)                     # 大きい順（基板 1 が一番大きい）
    holes_cut = [lp for lp in loops if lp not in boards]
    board_of = lambda x, y: next((b for b, lp in enumerate(boards) if inside(lp, x, y)), -1)

    # 置いてある / 置いていない
    placed, loose = [], []
    for f in feet:
        pts = [(x, y) for x, y, _ in abs_pads(f)] or [(f.x, f.y)]
        n_in = sum(board_of(x, y) >= 0 for x, y in pts)
        f.board = next((board_of(x, y) for x, y in pts if board_of(x, y) >= 0), -1)
        if n_in:
            placed.append(f)
            if n_in < len(pts):
                print(f'注意: {f.ref}（{f.value}）は枠をまたいでいる。動かさない')
        elif f.ref in skip or f.dnp:
            print(f'置かない: {f.ref}（{f.value}）' + ('（DNP）' if f.dnp else '（--skip）'))
        else:
            loose.append(f)
    if not loose:
        print('枠の外に、置く部品はありません')

    # 基板ごとの格子の位置合わせ（置いてあるスルーホールの足の、2.54 mm で割った余りの一番多い値）
    def offset(vals):
        if len(vals) < 4:
            return None
        best = Counter(round((v % PITCH) / 0.02) for v in vals).most_common(1)[0][0] * 0.02
        near = [((v - best + PITCH / 2) % PITCH) - PITCH / 2 for v in vals]
        near = [d for d in near if abs(d) < 0.1]
        return best + sum(near) / len(near)
    grids = []
    for b, lp in enumerate(boards):
        th = [(x, y) for f in placed if f.board == b for x, y, p in abs_pads(f) if p['th']]
        ox, oy = offset([p[0] for p in th]), offset([p[1] for p in th])
        if ox is None:
            ox, oy = min(p[0] for p in lp) % PITCH, min(p[1] for p in lp) % PITCH      # 足が無い基板は、枠の角から
        grids.append((ox, oy))
    gidx = lambda b, x, y: (round((x - grids[b][0]) / PITCH), round((y - grids[b][1]) / PITCH))
    gpos = lambda b, i, j: (grids[b][0] + i * PITCH, grids[b][1] + j * PITCH)

    # 穴: ユニバーサル基板の穴の絵（銅でも外形でもない層の小さな円）が 50 個以上ある基板は、その円のある格子点だけ。無ければ枠の中の格子点すべて
    marks = defaultdict(set)
    for g in kids(root, 'gr_circle'):
        lay = kid(g, 'layer')[1]
        if lay == 'Edge.Cuts' or lay.endswith('.Cu'):
            continue
        c, e = kid(g, 'center'), kid(g, 'end')
        x, y = fnum(c[1]), fnum(c[2])
        if math.hypot(fnum(e[1]) - x, fnum(e[2]) - y) > 1.5:
            continue
        b = board_of(x, y)
        if b < 0:
            continue
        i, j = gidx(b, x, y)
        gx, gy = gpos(b, i, j)
        if math.hypot(gx - x, gy - y) <= 0.5:
            marks[b].add((i, j))
    holes = []
    for b, lp in enumerate(boards):
        if len(marks[b]) >= 50:
            holes.append(set(marks[b]))
            continue
        xs, ys = [p[0] for p in lp], [p[1] for p in lp]
        (i0, j0), (i1, j1) = gidx(b, min(xs), min(ys)), gidx(b, max(xs), max(ys))
        holes.append({(i, j) for i in range(i0, i1 + 1) for j in range(j0, j1 + 1)
                      if all(inside(lp, gpos(b, i, j)[0] + dx, gpos(b, i, j)[1] + dy) for dx in (-1.5, 1.5) for dy in (-1.5, 1.5))})
    for b in range(len(boards)):
        xs, ys = [p[0] for p in boards[b]], [p[1] for p in boards[b]]
        print(f'基板 {b + 1}: {max(xs) - min(xs):.1f} × {max(ys) - min(ys):.1f} mm、穴 {len(holes[b])} 個' + ('（穴の絵から）' if len(marks[b]) >= 50 else '（枠の中の格子点）'))

    # ふさがっているもの
    used = [set() for _ in boards]          # 足が入っている穴
    boxes = [[] for _ in boards]            # 部品の領域
    netpads = defaultdict(list)             # ネット → 置いてある足の位置
    def settle(f, x=None, y=None, r=None, b=None):
        b = f.board if b is None else b
        for px, py, p in abs_pads(f, x, y, r):
            if p['th']:
                used[b].add(gidx(b, px, py))
            if p['net'] and not p['net'].startswith('unconnected-'):
                netpads[p['net']].append((px, py))
        boxes[b].append(abs_box(f, x, y, r))
    for f in placed:
        settle(f)
    for b in range(len(boards)):
        boxes[b] += opens + [(x - r, y - r, x + r, y + r) for x, y, r in cuts]
        for lp in holes_cut:
            boxes[b].append((min(p[0] for p in lp), min(p[1] for p in lp), max(p[0] for p in lp), max(p[1] for p in lp)))
    tracks = []
    for s in kids(root, 'segment'):
        a, e, net = kid(s, 'start'), kid(s, 'end'), kid(s, 'net')
        tracks.append((fnum(a[1]), fnum(a[2]), fnum(e[1]), fnum(e[2]), fnum(kid(s, 'width')[1]), net[2] if net and len(net) > 2 else (net[1] if net else '')))
    netname = {n[1]: n[2] for n in kids(root, 'net') if len(n) > 2}
    tracks = [(x0, y0, x1, y1, w, netname.get(n, n)) for x0, y0, x1, y1, w, n in tracks]
    is_power = lambda n: bool(POWER.match(n)) or len(netpads[n]) >= 24
    # 電源の入口: 電源のネットにつながる、足が 6 本以下のコネクタ（J、JP、P、CN、BT）の足
    entry = defaultdict(list)
    for f in placed:
        if re.match(r'^(J|JP|P|CN|BT)\d', f.ref) and len(f.pads) <= 6:
            for px, py, p in abs_pads(f):
                if p['net'] and POWER.match(p['net']):
                    entry[p['net']].append((px, py))

    # 枠の外で隣り合っているものを、ひとかたまりにする
    lb = {f.i: abs_box(f) for f in loose}
    gap = lambda a, b: max(a[0] - b[2], b[0] - a[2], a[1] - b[3], b[1] - a[3])
    group_of = {f.i: f.i for f in loose}
    def find(i):
        while group_of[i] != i:
            i = group_of[i]
        return i
    for a in loose:
        for c in loose:
            if a.i < c.i and gap(lb[a.i], lb[c.i]) <= 0.3:
                group_of[find(c.i)] = find(a.i)
    groups = defaultdict(list)
    for f in loose:
        groups[find(f.i)].append(f)
    sig = lambda g: sum(1 for f in g for p in f.pads if p['net'] and not p['net'].startswith('unconnected-') and not POWER.match(p['net']))
    order = sorted(groups.values(), key=lambda g: (-sig(g), -sum(len(f.pads) for f in g)))

    # 同じ種類の部品が、どの向きで多く置かれているか
    common = {}
    for lib in {f.lib for f in feet}:
        c = Counter(round(f.r) % 360 for f in placed if f.lib == lib)
        if c:
            common[lib] = c.most_common(1)[0][0]

    edits, report = [], []
    for g in order:
        anchor = max(g, key=lambda f: (sum(p['th'] for p in f.pads), len(f.pads)))
        has_th = any(p['th'] for f in g for p in f.pads)
        power_only = sig(g) == 0 and any(entry.get(p['net']) for f in g for p in f.pads)
        # 置く基板: つながる相手の足が一番多い基板（信号が無ければ、電源の入口のある基板。それも無ければ一番大きい基板）
        votes = Counter()
        for f in g:
            for p in f.pads:
                n = p['net']
                if n and not n.startswith('unconnected-'):
                    for qx, qy in (entry.get(n, []) if is_power(n) else netpads[n]):
                        votes[board_of(qx, qy)] += 1
        votes.pop(-1, None)
        home = votes.most_common(1)[0][0] if votes else 0
        best = None
        for mg in (margin, margin / 2, 0.0):
          if best is not None:
            break
          for d in (0, 90, 180, 270):
              # かたまりを anchor の原点のまわりに d だけ回したときの、各部品の原点と足と領域（anchor の原点からの相対）
              mem = []
              for f in g:
                  ox, oy = rot(f.x - anchor.x, f.y - anchor.y, d)
                  mem.append((f, ox, oy, f.r + d))
              pads = [(ox + dx, oy + dy, p) for f, ox, oy, r in mem for dx, dy, p in ((*rot(p['x'], p['y'], r), p) for p in f.pads)]
              bxs = [abs_box(f, ox, oy, r) for f, ox, oy, r in mem]
              ref_pad = next(((x, y) for x, y, p in pads if p['th']), (0.0, 0.0))
              turn = 0.0
              if anchor.lib in common:
                  want, got = common[anchor.lib], round(anchor.r + d) % 360
                  turn = 0 if got == want else 3 if (got - want) % 180 == 0 else 10
              for b, lp in [(home, boards[home])]:
                  if has_th:
                      cands = [(gpos(b, i, j)[0] - ref_pad[0], gpos(b, i, j)[1] - ref_pad[1]) for i, j in holes[b] if (i, j) not in used[b]]
                  else:
                      xs, ys = [p[0] for p in lp], [p[1] for p in lp]
                      (i0, j0), (i1, j1) = gidx(b, min(xs), min(ys)), gidx(b, max(xs), max(ys))
                      cands = [(grids[b][0] + i * PITCH / 2, grids[b][1] + j * PITCH / 2) for i in range(2 * i0, 2 * i1 + 1) for j in range(2 * j0, 2 * j1 + 1)]
                  for ax, ay in cands:
                      ok = True
                      for dx, dy, p in pads:
                          if not p['th']:
                              continue
                          x, y = ax + dx, ay + dy
                          ij = gidx(b, x, y)
                          gx, gy = gpos(b, *ij)
                          if ij not in holes[b] or ij in used[b] or abs(gx - x) > 0.45 or abs(gy - y) > 0.45:
                              ok = False
                              break
                      if not ok:
                          continue
                      mine = [(ax + q[0] - mg, ay + q[1] - mg, ax + q[2] + mg, ay + q[3] + mg) for q in bxs]
                      if any(not inside(lp, x, y) for q in mine for x in (q[0] + mg - 1, q[2] - mg + 1) for y in (q[1] + mg - 1, q[3] - mg + 1)):
                          continue
                      if any(q[0] < o[2] and o[0] < q[2] and q[1] < o[3] and o[1] < q[3] for q in mine for o in boxes[b]):
                          continue
                      if any(n != p['net'] and seg_dist(ax + dx, ay + dy, x0, y0, x1, y1) < w / 2 + p['r'] + 0.2
                             for dx, dy, p in pads for x0, y0, x1, y1, w, n in tracks):
                          continue
                      cost = turn
                      if power_only:
                          for dx, dy, p in pads:
                              if entry.get(p['net']):
                                  cost += min(abs(ax + dx - qx) + abs(ay + dy - qy) for qx, qy in entry[p['net']])
                      for dx, dy, p in pads:
                          n = p['net']
                          if not n or n.startswith('unconnected-') or is_power(n) or not netpads[n]:
                              continue
                          x, y = ax + dx, ay + dy
                          cost += min(abs(x - qx) + abs(y - qy) for qx, qy in netpads[n])
                      cost += 1e-4 * (ax + ay)                    # 同じ値なら左上を選ぶ（結果を決まった形にするため）
                      if best is None or cost < best[0]:
                          best = (cost, b, ax, ay, d, mem, mg)
        names = ' + '.join(f'{f.ref}（{f.value or f.lib.split(":")[-1]}）' for f in g)
        if best is None:
            report.append(f'置けない: {names}（基板 {home + 1} に空いている所が見つからない）')
            continue
        cost, b, ax, ay, d, mem, mg = best
        for f, ox, oy, r in mem:
            nx, ny, nr = ax + ox, ay + oy, r % 360
            edits.append((f, nx, ny, nr, d))
            settle(f, nx, ny, nr, b)
            f.new = (nx, ny, nr, b)
        nsig = sig(g)
        report.append(f'置いた: {names} → 基板 {b + 1} の ({ax:.2f}, {ay:.2f})、{d} 度回す、つなぐ線の合計 約 {cost:.0f} mm（信号の足 {nsig} 本）' + ('' if mg == margin else f'、空ける幅を {mg:g} mm に狭めた'))
    for line in report:
        print(line)

    # 書き出す: 動かした部品の at と、その中の足と文字の向き（KiCad は基板に対する向きで持っている）だけを書き換える
    rep = []
    for f, nx, ny, nr, d in edits:
        rep.append((f.at.s, f.at.e, f'(at {fmt(nx)} {fmt(ny)}' + (f' {fmt(nr)})' if nr else ')')))
        if d:
            for c in f.node:
                if isinstance(c, Node) and c and c[0] in ('pad', 'property', 'fp_text'):
                    a = kid(c, 'at')
                    if a is None:
                        continue
                    ang = ((fnum(a[3]) if len(a) > 3 else 0.0) + d) % 360
                    rep.append((a.s, a.e, f'(at {a[1]} {a[2]}' + (f' {fmt(ang)})' if ang else ')')))
    out = text
    for s, e, t in sorted(rep, reverse=True):
        out = out[:s] + t + out[e:]
    io.open(dst, 'w', encoding='utf-8', newline='').write(out)
    print(f'書き出した: {dst}（動かした部品 {len(edits)} 個）')

    if 'svg' in opt:
        draw_svg(opt['svg'], boards, holes, gpos, feet, edits, netpads, is_power, tracks)


def draw_svg(path, boards, holes, gpos, feet, edits, netpads, is_power, tracks):
    moved = {f.i: (nx, ny, nr) for f, nx, ny, nr, d in edits}
    xs = [p[0] for lp in boards for p in lp]
    ys = [p[1] for lp in boards for p in lp]
    x0, y0, x1, y1 = min(xs) - 5, min(ys) - 5, max(xs) + 5, max(ys) + 5
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x0} {y0} {x1 - x0} {y1 - y0}" width="{(x1 - x0) * 5:.0f}" height="{(y1 - y0) * 5:.0f}" font-family="sans-serif">',
         f'<rect x="{x0}" y="{y0}" width="{x1 - x0}" height="{y1 - y0}" fill="#f8fafc"/>']
    for b, lp in enumerate(boards):
        o.append('<polygon points="' + ' '.join(f'{x},{y}' for x, y in lp) + '" fill="#ecfccb" stroke="#365314" stroke-width="0.4"/>')
        o += [f'<circle cx="{gpos(b, i, j)[0]:.2f}" cy="{gpos(b, i, j)[1]:.2f}" r="0.35" fill="#d4d4d8"/>' for i, j in holes[b]]
    for x0_, y0_, x1_, y1_, w, n in tracks:
        o.append(f'<line x1="{x0_}" y1="{y0_}" x2="{x1_}" y2="{y1_}" stroke="#fca5a5" stroke-width="{w}" stroke-linecap="round"/>')
    for f in feet:
        if f.i in moved:
            continue
        pts = [(x, y) for x, y, _ in abs_pads(f)]
        if not pts or not any(inside(lp, *pts[0]) for lp in boards):
            continue
        q = abs_box(f)
        o.append(f'<rect x="{q[0]:.2f}" y="{q[1]:.2f}" width="{q[2] - q[0]:.2f}" height="{q[3] - q[1]:.2f}" fill="#e2e8f0" fill-opacity="0.7" stroke="#64748b" stroke-width="0.15"/>')
        o += [f'<circle cx="{x:.2f}" cy="{y:.2f}" r="0.6" fill="#475569"/>' for x, y in pts]
        if not f.ref.startswith('REF'):
            o.append(f'<text x="{(q[0] + q[2]) / 2:.2f}" y="{(q[1] + q[3]) / 2 + 0.8:.2f}" font-size="2.2" text-anchor="middle" fill="#1e293b">{f.ref}</text>')
    for f, nx, ny, nr, d in edits:
        q = abs_box(f, nx, ny, nr)
        for x, y, p in abs_pads(f, nx, ny, nr):
            n = p['net']
            if n and not n.startswith('unconnected-') and not is_power(n):
                others = [t for t in netpads[n] if abs(t[0] - x) + abs(t[1] - y) > 0.01]
                if others:
                    tx, ty = min(others, key=lambda t: abs(t[0] - x) + abs(t[1] - y))
                    o.append(f'<line x1="{x:.2f}" y1="{y:.2f}" x2="{tx:.2f}" y2="{ty:.2f}" stroke="#f97316" stroke-width="0.25" stroke-opacity="0.8"/>')
        o.append(f'<rect x="{q[0]:.2f}" y="{q[1]:.2f}" width="{q[2] - q[0]:.2f}" height="{q[3] - q[1]:.2f}" fill="#bfdbfe" fill-opacity="0.8" stroke="#1d4ed8" stroke-width="0.4"/>')
        o += [f'<circle cx="{x:.2f}" cy="{y:.2f}" r="0.7" fill="#1d4ed8"/>' for x, y, _ in abs_pads(f, nx, ny, nr)]
        if not f.ref.startswith('REF'):
            o.append(f'<text x="{(q[0] + q[2]) / 2:.2f}" y="{(q[1] + q[3]) / 2 + 1:.2f}" font-size="3" font-weight="bold" text-anchor="middle" fill="#1e3a8a">{f.ref}</text>')
    o.append('</svg>')
    io.open(path, 'w', encoding='utf-8', newline='\n').write('\n'.join(o))
    print(f'図: {path}')


if __name__ == '__main__':
    main()
