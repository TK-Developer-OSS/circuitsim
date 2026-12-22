# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
# KiCad の回路図から出したネットリスト（kicad-cli sch export netlist --format kicadsexpr）を、シミュレータが読める「基板」の形の JS にする。
#   python tools/net2board.py <入力.net> <出力.js> [--name 変数名] [--vdd +5V] [--gnd GND]
# 配線の形は持たない（1 ネット = 1 接点の集中定数の回路になる）。部品は全部そのまま入れ、モデルの無い部品を外すのは読む側（確認の式）でやる。
# 出力: window.<変数名> = { source, footprints: [{ ref, value, lib, pads: [{ num, net, func }] }] }
#   電源のネットは、シミュレータの決まりの名前（/VDD、/GND）に付け替える。入力のファイルは読むだけ。
import json
import sys
from pathlib import Path


def parse(t):
    """S 式を入れ子のリストにする（文字列は ("s", 値) の組）"""
    i, n, stack, root = 0, len(t), [], None
    while i < n:
        c = t[i]
        if c == "(":
            nd = []
            if stack:
                stack[-1].append(nd)
            stack.append(nd)
            i += 1
        elif c == ")":
            nd = stack.pop()
            if not stack:
                root = nd
            i += 1
        elif c == '"':
            j, buf = i + 1, []
            while t[j] != '"':
                if t[j] == "\\":
                    buf.append(t[j + 1])
                    j += 2
                else:
                    buf.append(t[j])
                    j += 1
            stack[-1].append(("s", "".join(buf)))
            i = j + 1
        elif c.isspace():
            i += 1
        else:
            j = i
            while j < n and not t[j].isspace() and t[j] not in "()":
                j += 1
            stack[-1].append(t[i:j])
            i = j
    return root


def val(x):
    return x[1] if isinstance(x, tuple) else x


def kids(nd, name):
    return [c for c in nd if isinstance(c, list) and c and c[0] == name]


def kid(nd, name):
    k = kids(nd, name)
    return k[0] if k else None


def main():
    args = sys.argv[1:]
    opt = {"--name": "NET_BOARD", "--vdd": "+5V", "--gnd": "GND"}
    pos = []
    while args:
        a = args.pop(0)
        if a in opt:
            opt[a] = args.pop(0)
        else:
            pos.append(a)
    if len(pos) != 2:
        raise SystemExit("使い方: python tools/net2board.py <入力.net> <出力.js> [--name 変数名] [--vdd +5V] [--gnd GND]")
    src, dst = Path(pos[0]), Path(pos[1])
    root = parse(src.read_text(encoding="utf-8"))
    rename = {opt["--vdd"]: "/VDD", opt["--gnd"]: "/GND"}
    parts = {}
    for c in kids(kid(root, "components"), "comp"):
        ref = val(kid(c, "ref")[1])
        fp = kid(c, "footprint")
        parts[ref] = {"ref": ref, "value": val(kid(c, "value")[1]), "lib": val(fp[1]) if fp else "", "pads": []}
    for nn in kids(kid(root, "nets"), "net"):
        name = val(kid(nn, "name")[1])
        name = rename.get(name, name)
        for nd in kids(nn, "node"):
            ref, num = val(kid(nd, "ref")[1]), val(kid(nd, "pin")[1])
            pf = kid(nd, "pinfunction")
            parts[ref]["pads"].append({"num": num, "net": name, "func": val(pf[1]) if pf else ""})
    order = sorted(parts.values(), key=lambda p: (p["ref"].rstrip("0123456789"), int("".join(ch for ch in p["ref"] if ch.isdigit()) or 0)))
    for p in order:
        p["pads"].sort(key=lambda q: (len(q["num"]), q["num"]))
    body = json.dumps({"source": src.name, "footprints": order}, ensure_ascii=False, separators=(",", ":"))
    dst.write_text(f"// {src.name} から tools/net2board.py が作ったもの。手で直さない。\nwindow.{opt['--name']} = {body};\n", encoding="utf-8")
    print(f"{dst}: 部品 {len(order)}、パッド {sum(len(p['pads']) for p in order)}")


if __name__ == "__main__":
    main()
