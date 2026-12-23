# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""部品を格子に置いて自動配線し、基板を作る。D フリップフロップ 2 種類、ALU、Z80 マイコンがある。

  python tools/gen_dff.py           2N7000 だけで組んだ D-FF（dff_2n7000.kicad_pcb）
  python tools/gen_dff.py 74ls00    74LS00 を 3 個使った D-FF（dff_74ls00.kicad_pcb）
  python tools/gen_dff.py alu       1 ゲートの IC（74LVC1G 系）32 個で組んだ 2 ビットの ALU（alu_1g.kicad_pcb）
  python tools/gen_dff.py z80       Z80 + ROM + RAM + 74HC00 / 74HC32 / 74HC573 のマイコン（z80_led.kicad_pcb）
  python tools/gen_dff.py od        オペアンプ（4558）1 個のオーバードライブ。9 V の DC ジャック、入出力のフォーンジャック（od_4558.kicad_pcb）

--- オーバードライブ（od） ---
非反転増幅の帰還に、向きをそろえないダイオード（片側 1 本、反対側 2 本）を入れて歪ませる形。1970 年代末のコンパクトなエフェクターで知られた回路の考え方を、部品を減らして組み直したもの。
  電源: DC ジャック（中心がマイナス = エフェクターの決まり。1 番 = GND、2 番 = +9 V）→ 逆接続の保護の 1N4001 → V9。100 µF と 0.1 µF。
  基準: V9 を 10 kΩ と 10 kΩ で分けた VB（4.5 V）。10 µF で落ち着かせる。
  入力: IN（入力のジャックの先）→ 1 MΩ で GND（つないだときの音を抑える）→ 47 nF → 増幅段の + 入力（1 MΩ で VB）。
  増幅段（4558 の A）: 帰還 = 出力 → 10 kΩ → DRIVE（A500k の可変抵抗。1 番と 2 番の間を使う）→ − 入力。帰還に 100 pF と、ダイオード（1S1588: 出力 → − 入力に 1 本、− 入力 → 出力に 2 本直列）。
    − 入力 → 4.7 kΩ → 47 nF → VB（低い音の利得を下げる）。利得は 1 + (10 kΩ + DRIVE) ÷ 4.7 kΩ（ダイオードが開くまで）。
  音色: 出力 → 10 kΩ → TONE、10 nF で GND（約 1.6 kHz の低域通過）。
  音量: LEVEL（A10k）。1 番 = VB、3 番 = TONE、つまみ → 4558 の B（ボルテージフォロワ）。どちらも直流は 4.5 V なので、間にコンデンサは要らない。
  出力: フォロワ → 1 µF → OUT（出力のジャックの先）、100 kΩ で GND。電源の LED（4.7 kΩ）。
  踏んで切り替えるスイッチ（バイパス）は無い（いつも効いている）。

--- Z80 マイコン ---
Z80（DIP40）、ROM 28C256（0000〜7FFF）、RAM 62256（8000〜FFFF）、出力ポート 74HC573（LED 8 個）、8 MHz の発振器、RESET のボタン。
  デコード（74HC32 と 74HC00）:
    /ROMCS = A15 OR /MREQ          /RAMCS = NAND(A15, MREQP)      MREQP = NAND(/MREQ, /MREQ)
    /IORD  = /IORQ OR /RD          /IOWR  = /IORQ OR /WR          LE = NAND(/IOWR, /IOWR)
  ROM と RAM の /OE は /RD、RAM の /WE は /WR。573 は /OE を GND、LE が High の間 D を通す（OUT 命令で書いた値が LED に出る）。
  I/O のアドレスは見ていない（どのポートへ書いても LED に出る）。/IORD はコネクタに出すだけ。
  LED は Q → 1 kΩ → LED → GND。Z80 の使わない入力（/INT、/NMI、/WAIT、/BUSREQ）は VDD。RESET は 10 kΩ で VDD、ボタンで GND。
  ROM の中身は sim/packet_sim.js の Z80_PROGRAMS（LED を 1 個ずつ流す）。

--- ALU ---
入力 A1 A0、B1 B0、桁上げの入力 CIN、命令 S1 S0。出力 Y1 Y0 と、桁上げの出力 COUT（LED）。
  命令: S1 S0 = 00 → A AND B、01 → A OR B、10 → A XOR B、11 → A + B + CIN
  1 ビットぶん（i = 0, 1。C0 = CIN、C2 = COUT）:
    ANDi = AND(Ai, Bi)   ORi = OR(Ai, Bi)   XORi = XOR(Ai, Bi)
    SUMi = XOR(XORi, Ci)   PCi = AND(XORi, Ci)   Ci+1 = OR(ANDi, PCi)       （全加算器。AND は論理演算と共用）
    セレクタ（2 入力のセレクタを NAND 3 個で作る: OUT = NAND(NAND(X0, SELN), NAND(X1, SEL))）:
      MLi = S0 ? ORi : ANDi    MAi = S0 ? SUMi : XORi    Yi = S1 ? MAi : MLi
  S0N = NOT(S0)、S1N = NOT(S1)。ゲートの数は 1 ビットに 15 個（演算 6、セレクタ 9）と NOT 2 個で 32 個。
  COUT は命令にかかわらず A + B + CIN の桁上げを出す。
  入力は 10 kΩ で GND に引き下げ、ボタンで VDD へ上げる（CMOS の入力に電流は流れないので 10 kΩ でよい）。
  LED は 出力 → 1 kΩ → LED → GND。出力が High のとき光る。
  基板は 200 × 130 mm。GND は配線を引かず、裏面のベタだけでつなぐ（ゲートが多く、GND の配線で道がふさがるため）。

--- 74LS00 版 ---
回路: 2 入力 NAND 9 個（74LS00 × 3、ゲート 3 個は余り）のマスター・スレーブ型 D-FF。
  マスター（CLK が High の間、D を通す）:  M1 = NAND(D, CLK)     M2 = NAND(M1, CLK)    MQ = NAND(M1, MQN)   MQN = NAND(M2, MQ)
  スレーブ（CLK が Low の間、MQ を通す）:  S1 = NAND(MQ, CLKN)   S2 = NAND(MQN, CLKN)   Q  = NAND(S1, QN)    QN  = NAND(S2, Q)
  CLKN = NAND(CLK, CLK)
  スレーブの S2 は MQN から作る。S1 から作る（S2 = NAND(S1, CLKN)）と、S1 が切り替わるまでの 1 ゲート分の間 S2 が Low になり、QN に短いパルス（ハザード）が出る。
  マスターの M2 は D の反転が無いので M1 から作っている。こちらのハザード（MQN の短いパルス）は、その間スレーブが閉じているので Q には出ない。
  CLK は 4.7 kΩ で VDD に引き上げ、ボタンで GND へ落とす → ボタンを押した瞬間（CLK が High → Low）に D を Q へ取り込む。
  D は 1 kΩ で GND に引き下げ、ボタンで VDD へ上げる（LS の入力は Low のとき電流が流れ出すので、引き下げは小さい抵抗にする）。
  LED は VDD → 1 kΩ → LED → 反対側の出力（TTL は吸い込みが強い）。Q が High（= QN が Low）のとき LED_Q が光る。
  余ったゲートの入力はつないでいない（計算では High に見える。実物では VDD か GND につなぐのが作法）。パスコンも載せていない。

--- 2N7000 版 ---

回路: NOR ゲート 6 個（2N7000 を並列にして 10 kΩ でプルアップ）の、縁で取り込む D-FF。トランジスタ 13 個。
  N1 = NOR(N4, N2)      N2 = NOR(N1, CLK)      N3 = NOR(N2, CLK, N4)      N4 = NOR(N3, D)
  Q  = NOR(N2, QN)      QN = NOR(N3, Q)
  74 シリーズの 7474（NAND 6 個）の NAND を NOR に置き換えたもの。信号の向きがすべて逆になるので、
  CLK が High → Low になる瞬間に D を Q へ取り込む。
  CLK は 10 kΩ で VDD に引き上げ、ボタンで GND へ落とす → ボタンを押した瞬間に取り込む。
  D は 10 kΩ で GND に引き下げ、ボタンで VDD へ上げる → 押している間が 1。
  LED は VDD → 1 kΩ → LED → 反対側の出力。Q が High（= QN が Low）のとき LED_Q が光る。

部品は 1.27 mm の格子に置き、配線は両面（B.Cu = 横向きを優先、F.Cu = 縦向きを優先）の格子上を自動で引く。
フットプリントの定義と KiCad への書き出しは gen_pcb.py のものを使う。
"""
import heapq
import math
import sys
import uuid
from pathlib import Path

import gen_pcb as g

ROOT = Path(__file__).resolve().parent.parent
KIND = sys.argv[1].lower() if len(sys.argv) > 1 else "2n7000"
if KIND not in ("2n7000", "74ls00", "alu", "z80", "tizix", "od"):
    raise SystemExit("使い方: python tools/gen_dff.py [2n7000 | 74ls00 | alu | z80 | tizix | od]")
NAME = {"alu": "alu_1g", "z80": "z80_led", "tizix": "z80_tizix", "od": "od_4558"}.get(KIND, f"dff_{KIND}")
OUT = ROOT / f"{NAME}.kicad_pcb"
TITLE = {"od": "Overdrive (4558, asymmetric diode clipping, 9 V)", "alu": "2-bit ALU (74LVC1G gates)", "z80": "Z80 microcomputer (LED port)", "tizix": "Z80 board for tizix (FT245RL console, SD card)"}.get(KIND, "D flip-flop")
SIZE = {"od": (100.0, 80.0), "alu": (200.0, 130.0), "z80": (200.0, 130.0), "tizix": (270.0, 170.0)}.get(KIND, (100.0, 100.0))     # 基板の大きさ [mm]
GND_BY_ZONE = KIND in ("alu", "z80", "tizix", "od")    # GND は配線を引かず、裏面のベタだけでつなぐ

GRID = 1.27
X0, Y0 = 100.0, 90.0                    # 格子の原点 = 基板の左上
BOARD = (X0, Y0, X0 + SIZE[0], Y0 + SIZE[1])
NI, NJ = int(SIZE[0] / GRID) + 1, int(SIZE[1] / GRID) + 1     # 格子の点の数（100 mm なら 79）
MARGIN = 3                              # 基板の縁からこの数の格子には配線しない
VIA_D, VIA_DRILL = 0.8, 0.4
LAYER = ["B.Cu", "F.Cu"]

g.DX = g.DY = 0.0
g.BOARD = BOARD


def P(i, j):
    return (round(X0 + i * GRID, 4), round(Y0 + j * GRID, 4))


# ---------------------------------------------------------------- 回路
PARTS = []          # (参照, 種類, 値, x, y, 回転, {パッド: ネット}, {パッド: pinfunction})
_count = {}


def add(prefix, kind, value, ij, rot, nets, funcs=None):
    _count[prefix] = _count.get(prefix, 0) + 1
    x, y = P(*ij)
    PARTS.append((f"{prefix}{_count[prefix]}", kind, value, x, y, rot, nets, funcs or {}))


if KIND == "2n7000":
    GATES = [   # (出力, 入力, 左上の格子)
        ("/N1", ["/N4", "/N2"], (8, 22)),
        ("/N2", ["/N1", "/CLK"], (30, 22)),
        ("/Q", ["/N2", "/QN"], (54, 22)),
        ("/N4", ["/N3", "/D"], (8, 42)),
        ("/N3", ["/N2", "/CLK", "/N4"], (28, 42)),
        ("/QN", ["/N3", "/Q"], (54, 42)),
    ]
    NETS = ["", "/VDD", "/GND", "/Q", "/QN", "/N1", "/N2", "/N3", "/N4", "/CLK", "/D", "/LED_Q_A", "/LED_QN_A"]

    add("J", "HDR4", "PWR_OUT", (38, 6), 0, {"1": "/VDD", "2": "/Q", "3": "/QN", "4": "/GND"},
        {"1": "Pin_1", "2": "Pin_2", "3": "Pin_3", "4": "Pin_4"})
    for out, ins, (bx, by) in GATES:
        add("R", "R", "10k", (bx, by), 0, {"1": "/VDD", "2": out})                      # プルアップ
        for t, net in enumerate(ins):                                                    # 並列の NMOS（S, G, D の順に並ぶ）
            add("Q", "TO92", "2N7000", (bx + 6 * t, by + 6), 0, {"1": "/GND", "2": net, "3": out}, {"1": "S", "2": "G", "3": "D"})
    add("SW", "SW", "D", (10, 60), 0, {"1": "/D", "2": "/VDD"}, {"1": "1", "2": "2"})
    add("R", "R", "10k", (22, 62), 0, {"1": "/D", "2": "/GND"})                          # D の引き下げ
    add("SW", "SW", "CLK", (36, 60), 0, {"1": "/CLK", "2": "/GND"}, {"1": "1", "2": "2"})
    add("R", "R", "10k", (48, 62), 0, {"1": "/CLK", "2": "/VDD"})                        # CLK の引き上げ
    add("R", "R", "1k", (54, 8), 0, {"1": "/VDD", "2": "/LED_Q_A"})
    add("D", "LED5", "LED_Q", (66, 8), 180, {"1": "/QN", "2": "/LED_Q_A"}, {"1": "K", "2": "A"})
    add("R", "R", "1k", (10, 8), 0, {"1": "/VDD", "2": "/LED_QN_A"})
    add("D", "LED5", "LED_QN", (22, 8), 180, {"1": "/Q", "2": "/LED_QN_A"}, {"1": "K", "2": "A"})
    ORDER = ["/LED_Q_A", "/LED_QN_A", "/D", "/CLK", "/N1", "/N4", "/N2", "/N3", "/Q", "/QN"]
elif KIND == "74ls00":
    NETS = ["", "/VDD", "/GND", "/Q", "/QN", "/D", "/CLK", "/CLKN", "/M1", "/M2", "/MQ", "/MQN", "/S1", "/S2", "/LED_Q_A", "/LED_QN_A"]
    FUNC = {"1": "1A", "2": "1B", "3": "1Y", "4": "2A", "5": "2B", "6": "2Y", "7": "GND",
            "8": "3Y", "9": "3A", "10": "3B", "11": "4Y", "12": "4A", "13": "4B", "14": "VCC"}

    def ls00(ij, gates):
        """74LS00 を置く。gates = [(出力, 入力 A, 入力 B)] を 4 個まで（足りない分はつながない）"""
        nets = {str(n): "" for n in range(1, 15)}
        nets["14"], nets["7"] = "/VDD", "/GND"
        for (y, a, b), (pa, pb, py) in zip(gates, [("1", "2", "3"), ("4", "5", "6"), ("9", "10", "8"), ("12", "13", "11")]):
            nets[pa], nets[pb], nets[py] = a, b, y
        add("U", "DIP14", "74LS00", ij, 0, nets, FUNC)

    add("J", "HDR4", "PWR_OUT", (38, 6), 0, {"1": "/VDD", "2": "/Q", "3": "/QN", "4": "/GND"},
        {"1": "Pin_1", "2": "Pin_2", "3": "Pin_3", "4": "Pin_4"})
    ls00((16, 26), [("/M1", "/D", "/CLK"), ("/M2", "/M1", "/CLK"), ("/MQN", "/M2", "/MQ"), ("/MQ", "/M1", "/MQN")])       # U1 マスター
    ls00((46, 26), [("/S1", "/MQ", "/CLKN"), ("/S2", "/MQN", "/CLKN"), ("/QN", "/S2", "/Q"), ("/Q", "/S1", "/QN")])        # U2 スレーブ
    ls00((32, 46), [("/CLKN", "/CLK", "/CLK")])                                                                           # U3 CLK の反転
    add("SW", "SW", "D", (8, 62), 0, {"1": "/D", "2": "/VDD"}, {"1": "1", "2": "2"})
    add("R", "R", "1k", (20, 66), 0, {"1": "/D", "2": "/GND"})                        # D の引き下げ
    add("SW", "SW", "CLK", (44, 62), 0, {"1": "/CLK", "2": "/GND"}, {"1": "1", "2": "2"})
    add("R", "R", "4.7k", (56, 66), 0, {"1": "/CLK", "2": "/VDD"})                    # CLK の引き上げ
    add("R", "R", "1k", (54, 8), 0, {"1": "/VDD", "2": "/LED_Q_A"})
    add("D", "LED5", "LED_Q", (66, 8), 180, {"1": "/QN", "2": "/LED_Q_A"}, {"1": "K", "2": "A"})
    add("R", "R", "1k", (10, 8), 0, {"1": "/VDD", "2": "/LED_QN_A"})
    add("D", "LED5", "LED_QN", (22, 8), 180, {"1": "/Q", "2": "/LED_QN_A"}, {"1": "K", "2": "A"})
    ORDER = ["/LED_Q_A", "/LED_QN_A", "/M1", "/S1", "/M2", "/S2", "/MQ", "/MQN", "/CLKN", "/D", "/CLK", "/Q", "/QN"]
elif KIND == "alu":   # ALU（1 ゲートの IC で組む）
    GATE_PART = {"BUF": "74LVC1G34", "NOT": "74LVC1G04", "AND": "74LVC1G08", "OR": "74LVC1G32",
                 "NAND": "74LVC1G00", "NOR": "74LVC1G02", "XOR": "74LVC1G86"}
    GATE_FUNC = {"1": "A", "2": "B", "3": "GND", "4": "Y", "5": "VCC"}

    def gate(kind, ij, y, a, b=None):
        """1 ゲートの IC を置く。kind = GATE_PART のキー、ij = 1 番の足の格子、y = 出力のネット、a, b = 入力のネット（1 入力なら a だけ）"""
        if b is None:       # 1 入力（NOT、BUF）: 1 番は空き、2 番が入力
            nets = {"1": "", "2": a, "3": "/GND", "4": y, "5": "/VDD"}
        else:
            nets = {"1": a, "2": b, "3": "/GND", "4": y, "5": "/VDD"}
        add("U", "GATE5", GATE_PART[kind], ij, 0, nets, GATE_FUNC)

    NETS = ["", "/VDD", "/GND", "/A0", "/A1", "/B0", "/B1", "/CIN", "/S0", "/S1", "/S0N", "/S1N", "/COUT"]
    for i in (0, 1):
        NETS += [f"/{n}{i}" for n in ("AND", "OR", "XOR", "SUM", "PC", "XL0_", "XL1_", "ML", "XA0_", "XA1_", "MA", "XY0_", "XY1_", "Y", "LY")]
    NETS += ["/C1", "/LCOUT"]

    add("J", "HDR4", "PWR_OUT", (78, 6), 0, {"1": "/VDD", "2": "/Y0", "3": "/Y1", "4": "/GND"},
        {"1": "Pin_1", "2": "Pin_2", "3": "Pin_3", "4": "Pin_4"})
    # 画面（index.html）の固定アングルでは、基板の左右が逆に、上下も逆に見える（KiCad の右下が画面の左奥）。
    # 画面で読みやすいように置く: bit 1 を右半分、bit 0 を左半分（画面では Y1 Y0 の順）。LED は上の段（画面の手前）、ボタンは下の段（画面の奥）
    # 1 ビットぶんのゲート。3 段 × 5 個
    for i, xo in ((1, 88), (0, 8)):
        cin = "/CIN" if i == 0 else "/C1"
        cout = "/C1" if i == 0 else "/COUT"
        rows = [
            [("AND", f"/AND{i}", f"/A{i}", f"/B{i}"), ("OR", f"/OR{i}", f"/A{i}", f"/B{i}"), ("XOR", f"/XOR{i}", f"/A{i}", f"/B{i}"),
             ("XOR", f"/SUM{i}", f"/XOR{i}", cin), ("AND", f"/PC{i}", f"/XOR{i}", cin)],
            [("OR", cout, f"/AND{i}", f"/PC{i}"), ("NAND", f"/XL0_{i}", f"/AND{i}", "/S0N"), ("NAND", f"/XL1_{i}", f"/OR{i}", "/S0"),
             ("NAND", f"/ML{i}", f"/XL0_{i}", f"/XL1_{i}"), ("NAND", f"/XA0_{i}", f"/XOR{i}", "/S0N")],
            [("NAND", f"/XA1_{i}", f"/SUM{i}", "/S0"), ("NAND", f"/MA{i}", f"/XA0_{i}", f"/XA1_{i}"),
             ("NAND", f"/XY0_{i}", f"/ML{i}", "/S1N"), ("NAND", f"/XY1_{i}", f"/MA{i}", "/S1"), ("NAND", f"/Y{i}", f"/XY0_{i}", f"/XY1_{i}")],
        ]
        for r, row in enumerate(rows):
            for k, (kind, y, a, b) in enumerate(row):
                gate(kind, (xo + 13 * k, 70 - 16 * r), y, a, b)
    gate("NOT", (74, 54), "/S1N", "/S1")       # 命令の反転は真ん中に置く（両側のセレクタへ配る）
    gate("NOT", (74, 70), "/S0N", "/S0")
    # 入力のボタン（下の段）と引き下げ抵抗。画面の左から A1 B1 S1 S0 A0 B0 CIN（KiCad では右から）
    for k, (label, net) in enumerate([("A1", "/A1"), ("B1", "/B1"), ("S1", "/S1"), ("S0", "/S0"), ("A0", "/A0"), ("B0", "/B0"), ("CIN", "/CIN")]):
        x = 140 - 22 * k
        add("SW", "SW", label, (x, 84), 0, {"1": net, "2": "/VDD"}, {"1": "1", "2": "2"})
        add("R", "R", "10k", (x + 8, 92), 0, {"1": net, "2": "/GND"})
    # 出力の LED（上の段）: 出力 → 1 kΩ → LED → GND
    for x, net, led in ((136, "/COUT", "/LCOUT"), (110, "/Y1", "/LY1"), (30, "/Y0", "/LY0")):
        add("R", "R", "1k", (x + 6, 12), 0, {"1": led, "2": net})
        add("D", "LED5", f"LED_{net[1:]}", (x, 12), 0, {"1": "/GND", "2": led}, {"1": "K", "2": "A"})
    ORDER = ["/LY0", "/LY1", "/LCOUT", "/S0N", "/S1N", "/S0", "/S1",
             "/AND0", "/OR0", "/XOR0", "/SUM0", "/PC0", "/AND1", "/OR1", "/XOR1", "/SUM1", "/PC1",
             "/XL0_0", "/XL1_0", "/ML0", "/XA0_0", "/XA1_0", "/MA0", "/XY0_0", "/XY1_0",
             "/XL0_1", "/XL1_1", "/ML1", "/XA0_1", "/XA1_1", "/MA1", "/XY0_1", "/XY1_1",
             "/C1", "/CIN", "/A0", "/B0", "/A1", "/B1", "/Y0", "/Y1", "/COUT"]

elif KIND == "tizix":
    # tizix（https://github.com/TK-Developer-OSS/tizix の arch/z80board）が動く Z80 の基板。回路図は公開されていないので、ソースの注釈から読み取れる範囲で組んだ:
    #   ROM 0000〜7FFF、RAM 8000〜FFFF。I/O は 74HC138 でデコード（A4・A5・A7 を選択、A6 は Low のときだけ有効）: 0xh = FT245RL、1xh = 状態のラッチ、8xh = SPI
    #   01h: FT245RL のデータ。10h: OUT でラッチを開き、IN で読む（bit 6 = RXF#、bit 5 = TXE#、bit 7 = 0、bit 4〜0 = 1）
    #   80h OUT: 74HC574（bit 7 MOSI、bit 6 SD の CS、bit 5 SCK）。80h IN: 74HC541（bit 7 MISO、ほかは 1）
    #   /INT = FT245RL の RXF# と、1 kHz の方形波（PIC の GP5）の AND（実物はダイオードの OR。ここでは 74HC08 で代える）
    A = [f"/A{i}" for i in range(16)]
    D = [f"/D{i}" for i in range(8)]
    NETS = ["", "/VDD", "/GND", *A, *D, "/CLK", "/RESET", "/MREQ", "/IORQ", "/RD", "/WR", "/M1", "/INT",
            "/NA15", "/ROMCS", "/RAMCS", "/IO0", "/IO1", "/IO8", "/FTRD", "/FTWRN", "/FTWR", "/STOE", "/STLEN", "/STLE", "/SPCLK", "/SPOE",
            "/RXF", "/TXE", "/TICK", "/MOSI", "/SDCS", "/SCK", "/MISO"]

    def dip(value, kind, ij, nets, n):
        """n ピンの DIP を置く。nets = {足: ネット}（書かない足はつながない）"""
        add("U", kind, value, ij, 0, {str(k): nets.get(k, "") for k in range(1, n + 1)}, {str(k): str(k) for k in range(1, n + 1)})

    def quad(value, ij, gates):
        """2 入力ゲート × 4 の 14 ピン IC。gates = [(出力, 入力 A, 入力 B)]。余ったゲートの入力は GND へ"""
        nets = {14: "/VDD", 7: "/GND"}
        slots = [(1, 2, 3), (4, 5, 6), (9, 10, 8), (12, 13, 11)]
        for k, (pa, pb, py) in enumerate(slots):
            y, a, b = gates[k] if k < len(gates) else ("", "/GND", "/GND")
            nets[pa], nets[pb], nets[py] = a, b, y
        dip(value, "DIP14", ij, nets, 14)

    add("J", "HDR4", "PWR_OUT", (10, 8), 0, {"1": "/VDD", "2": "/IO0", "3": "/IO1", "4": "/GND"},
        {"1": "Pin_1", "2": "Pin_2", "3": "Pin_3", "4": "Pin_4"})
    # Z80（DIP40）。/NMI、/WAIT、/BUSREQ は VDD へ。/RFSH、/HALT、/BUSACK はつながない
    dip("Z80", "DIP40", (56, 62), {
        1: A[11], 2: A[12], 3: A[13], 4: A[14], 5: A[15], 6: "/CLK", 7: D[4], 8: D[3], 9: D[5], 10: D[6], 11: "/VDD",
        12: D[2], 13: D[7], 14: D[0], 15: D[1], 16: "/INT", 17: "/VDD", 19: "/MREQ", 20: "/IORQ",
        21: "/RD", 22: "/WR", 24: "/VDD", 25: "/VDD", 26: "/RESET", 27: "/M1", 29: "/GND",
        **{30 + i: A[i] for i in range(11)}}, 40)
    MEM = {1: A[14], 2: A[12], 3: A[7], 4: A[6], 5: A[5], 6: A[4], 7: A[3], 8: A[2], 9: A[1], 10: A[0],
           11: D[0], 12: D[1], 13: D[2], 14: "/GND", 15: D[3], 16: D[4], 17: D[5], 18: D[6], 19: D[7],
           21: A[10], 22: "/RD", 23: A[11], 24: A[9], 25: A[8], 26: A[13], 28: "/VDD"}
    dip("28C256", "DIP28", (88, 64), {**MEM, 20: "/ROMCS", 27: "/VDD"}, 28)        # ROM: 0000〜7FFF（カーネル）
    dip("62256", "DIP28", (118, 64), {**MEM, 20: "/RAMCS", 27: "/WR"}, 28)         # RAM: 8000〜FFFF
    # デコード（上の段）
    dip("74HC138", "DIP16", (40, 20), {1: A[4], 2: A[5], 3: A[7], 4: "/IORQ", 5: A[6], 6: "/M1", 8: "/GND",
                                        11: "/IO8", 14: "/IO1", 15: "/IO0", 16: "/VDD"}, 16)
    dip("74HC04", "DIP14", (60, 20), {1: A[15], 2: "/NA15", 3: "/FTWRN", 4: "/FTWR", 5: "/STLEN", 6: "/STLE",
                                       9: "/GND", 11: "/GND", 13: "/GND", 7: "/GND", 14: "/VDD"}, 14)
    quad("74HC32", (80, 20), [("/ROMCS", A[15], "/MREQ"), ("/RAMCS", "/NA15", "/MREQ"), ("/FTRD", "/IO0", "/RD"), ("/FTWRN", "/IO0", "/WR")])
    quad("74HC32", (100, 20), [("/STOE", "/IO1", "/RD"), ("/STLEN", "/IO1", "/WR"), ("/SPCLK", "/IO8", "/WR"), ("/SPOE", "/IO8", "/RD")])
    quad("74HC08", (120, 20), [("/INT", "/RXF", "/TICK")])
    # 1 kHz の割り込み源（8 ピンの PIC。2 番 = GP5）
    dip("PIC_1kHz", "DIP8", (140, 20), {1: "/VDD", 2: "/TICK", 8: "/GND"}, 8)
    # FT245RL（USB の FIFO。28 ピンの DIP で代用。足の番号は実物と同じ）
    dip("FT245RL", "DIP28", (152, 46), {1: D[0], 5: D[1], 3: D[2], 11: D[3], 2: D[4], 9: D[5], 10: D[6], 6: D[7],
                                         13: "/FTRD", 14: "/FTWR", 23: "/RXF", 22: "/TXE", 20: "/VDD", 4: "/VDD", 7: "/GND", 18: "/GND", 21: "/GND"}, 28)
    # 状態のラッチ（74HC573。実物は 74LS573 で、つながない入力が 1 に読める。ここでは VDD へつなぐ）: D7 = GND、D6 = RXF#、D5 = TXE#、D4〜D0 = VDD
    dip("74HC573", "DIP20", (160, 16), {1: "/STOE", 2: "/VDD", 3: "/VDD", 4: "/VDD", 5: "/VDD", 6: "/VDD", 7: "/TXE", 8: "/RXF", 9: "/GND",
                                         10: "/GND", 11: "/STLE", **{19 - i: D[i] for i in range(8)}, 20: "/VDD"}, 20)
    # SPI の出力（74HC574。Q7 = MOSI、Q6 = CS、Q5 = SCK）と入力（74HC541。A7 = MISO、ほかは VDD）
    dip("74HC574", "DIP20", (150, 96), {1: "/GND", **{2 + i: D[i] for i in range(8)}, 10: "/GND", 11: "/SPCLK",
                                         12: "/MOSI", 13: "/SDCS", 14: "/SCK", 20: "/VDD"}, 20)
    dip("74HC541", "DIP20", (172, 96), {1: "/SPOE", **{2 + i: "/VDD" for i in range(7)}, 9: "/MISO", 10: "/GND",
                                         **{18 - i: D[i] for i in range(8)}, 19: "/GND", 20: "/VDD"}, 20)
    # SD カード（8 ピンの DIP で代用。足の番号はカードの端子と同じ: 1 = CS、2 = DI、3 = GND、4 = VDD、5 = CLK、7 = DO）
    dip("SDCARD", "DIP8", (192, 104), {1: "/SDCS", 2: "/MOSI", 3: "/GND", 4: "/VDD", 5: "/SCK", 7: "/MISO"}, 8)
    # クロック（缶の発振器。実物は水晶 + 74HC04）とリセット
    add("X", "OSC14", "OSC_8MHz", (26, 66), 0, {"1": "", "7": "/GND", "8": "/CLK", "14": "/VDD"},
        {"1": "NC", "7": "GND", "8": "OUT", "14": "VCC"})
    add("SW", "SW", "RESET", (12, 104), 0, {"1": "/RESET", "2": "/GND"}, {"1": "1", "2": "2"})
    add("R", "R", "10k", (24, 112), 0, {"1": "/RESET", "2": "/VDD"})
    ORDER = ["/CLK", "/RESET", "/NA15", "/FTWRN", "/STLEN", "/FTWR", "/STLE", "/FTRD", "/STOE", "/SPCLK", "/SPOE", "/TICK", "/RXF", "/TXE",
             "/MOSI", "/SDCS", "/SCK", "/MISO", "/ROMCS", "/RAMCS", "/IO0", "/IO1", "/IO8", "/INT", "/M1",
             "/MREQ", "/IORQ", "/RD", "/WR", *D, *A]

elif KIND == "od":
    NETS = ["", "/GND", "/V9RAW", "/V9", "/VB", "/IN", "/NP", "/NM", "/NF", "/NG", "/OD", "/DX",
            "/TONE", "/LV", "/BUF", "/OUT", "/LED_A"]
    two = {"1": "1", "2": "2"}
    # 電源（上の段）
    add("J", "DCJACK", "DC_9V", (6, 12), 0, {"1": "/GND", "2": "/V9RAW"}, two)
    add("D", "D", "1N4001", (16, 10), 0, {"1": "/V9", "2": "/V9RAW"}, {"1": "K", "2": "A"})
    add("C", "CP", "100u", (28, 10), 0, {"1": "/V9", "2": "/GND"}, two)
    add("C", "C", "100n", (34, 10), 0, {"1": "/V9", "2": "/GND"}, two)
    add("R", "R", "10k", (42, 10), 0, {"1": "/V9", "2": "/VB"})
    add("R", "R", "10k", (52, 10), 0, {"1": "/VB", "2": "/GND"})
    add("C", "CP", "10u", (62, 10), 0, {"1": "/VB", "2": "/GND"}, two)
    add("R", "R", "4.7k", (66, 4), 0, {"1": "/V9", "2": "/LED_A"})
    add("D", "LED5", "LED_PWR", (72, 10), 0, {"1": "/GND", "2": "/LED_A"}, {"1": "K", "2": "A"})
    # 入力と増幅段（中の段）
    add("J", "JACK", "IN", (8, 30), 0, {"T": "/IN", "S": "/GND"}, {"T": "T", "S": "S"})
    add("R", "R", "1M", (19, 40), 90, {"1": "/IN", "2": "/GND"})
    add("C", "C", "47n", (18, 28), 0, {"1": "/IN", "2": "/NP"}, two)
    add("R", "R", "1M", (26, 34), 0, {"1": "/NP", "2": "/VB"})
    add("U", "DIP8", "TA75558P", (38, 26), 0, {"1": "/OD", "2": "/NM", "3": "/NP", "4": "/GND", "5": "/LV", "6": "/BUF", "7": "/BUF", "8": "/V9"},
        {str(k): str(k) for k in range(1, 9)})
    # 帰還（下の段）
    add("R", "R", "10k", (28, 46), 0, {"1": "/OD", "2": "/NF"})
    add("RV", "POT", "A500k", (40, 58), 0, {"1": "/NF", "2": "/NM", "3": "/NM"}, {"1": "1", "2": "2", "3": "3"})
    add("C", "C", "100p", (28, 52), 0, {"1": "/OD", "2": "/NM"}, two)
    add("D", "D", "1S1588", (48, 40), 0, {"1": "/NM", "2": "/OD"}, {"1": "K", "2": "A"})
    add("D", "D", "1S1588", (48, 46), 0, {"1": "/DX", "2": "/NM"}, {"1": "K", "2": "A"})
    add("D", "D", "1S1588", (48, 52), 0, {"1": "/OD", "2": "/DX"}, {"1": "K", "2": "A"})
    add("R", "R", "4.7k", (12, 52), 0, {"1": "/NM", "2": "/NG"})
    add("C", "C", "47n", (12, 58), 0, {"1": "/NG", "2": "/VB"}, two)
    # 音色・音量・出力（右）
    add("R", "R", "10k", (54, 26), 0, {"1": "/OD", "2": "/TONE"})
    add("C", "C", "10n", (56, 32), 0, {"1": "/TONE", "2": "/GND"}, two)
    add("RV", "POT", "A10k", (58, 58), 0, {"1": "/VB", "2": "/LV", "3": "/TONE"}, {"1": "1", "2": "2", "3": "3"})
    add("C", "CP", "1u", (60, 44), 0, {"1": "/BUF", "2": "/OUT"}, two)
    add("R", "R", "100k", (66, 52), 90, {"1": "/OUT", "2": "/GND"})
    add("J", "JACK", "OUT", (68, 30), 0, {"T": "/OUT", "S": "/GND"}, {"T": "T", "S": "S"})
    ORDER = ["/V9RAW", "/V9", "/VB", "/LED_A", "/IN", "/NP", "/NM", "/OD", "/NF", "/NG", "/DX", "/TONE", "/LV", "/BUF", "/OUT"]
else:   # Z80 マイコン
    A = [f"/A{i}" for i in range(16)]
    D = [f"/D{i}" for i in range(8)]
    NETS = ["", "/VDD", "/GND", *A, *D, "/CLK", "/RESET", "/MREQ", "/IORQ", "/RD", "/WR",
            "/MREQP", "/ROMCS", "/RAMCS", "/IORD", "/IOWR", "/LE",
            *[f"/Q{i}" for i in range(8)], *[f"/L{i}" for i in range(8)]]

    def dip(value, kind, ij, nets, n):
        """n ピンの DIP を置く。nets = {足: ネット}（書かない足はつながない）"""
        add("U", kind, value, ij, 0, {str(k): nets.get(k, "") for k in range(1, n + 1)}, {str(k): str(k) for k in range(1, n + 1)})

    def quad(value, ij, gates):
        """2 入力ゲート × 4 の 14 ピン IC（74HC00、74HC32）。gates = [(出力, 入力 A, 入力 B)]。余ったゲートの入力は GND へ"""
        nets = {14: "/VDD", 7: "/GND"}
        slots = [(1, 2, 3), (4, 5, 6), (9, 10, 8), (12, 13, 11)]
        for k, (pa, pb, py) in enumerate(slots):
            y, a, b = gates[k] if k < len(gates) else ("", "/GND", "/GND")
            nets[pa], nets[pb], nets[py] = a, b, y
        dip(value, "DIP14", ij, nets, 14)

    add("J", "HDR4", "PWR_OUT", (10, 8), 0, {"1": "/VDD", "2": "/IORD", "3": "/IOWR", "4": "/GND"},
        {"1": "Pin_1", "2": "Pin_2", "3": "Pin_3", "4": "Pin_4"})
    # Z80（DIP40）。使わない入力（/INT、/NMI、/WAIT、/BUSREQ）は VDD へ。/M1、/RFSH、/HALT、/BUSACK はつながない
    dip("Z80", "DIP40", (60, 52), {
        1: A[11], 2: A[12], 3: A[13], 4: A[14], 5: A[15], 6: "/CLK", 7: D[4], 8: D[3], 9: D[5], 10: D[6], 11: "/VDD",
        12: D[2], 13: D[7], 14: D[0], 15: D[1], 16: "/VDD", 17: "/VDD", 19: "/MREQ", 20: "/IORQ",
        21: "/RD", 22: "/WR", 24: "/VDD", 25: "/VDD", 26: "/RESET", 29: "/GND",
        **{30 + i: A[i] for i in range(11)}}, 40)
    # ROM（28C256）と RAM（62256）。足の並びは同じ（JEDEC の 28 ピン）
    MEM = {1: A[14], 2: A[12], 3: A[7], 4: A[6], 5: A[5], 6: A[4], 7: A[3], 8: A[2], 9: A[1], 10: A[0],
           11: D[0], 12: D[1], 13: D[2], 14: "/GND", 15: D[3], 16: D[4], 17: D[5], 18: D[6], 19: D[7],
           21: A[10], 22: "/RD", 23: A[11], 24: A[9], 25: A[8], 26: A[13], 28: "/VDD"}
    dip("28C256", "DIP28", (90, 54), {**MEM, 20: "/ROMCS", 27: "/VDD"}, 28)        # ROM: 0000〜7FFF。/WE は VDD
    dip("62256", "DIP28", (118, 54), {**MEM, 20: "/RAMCS", 27: "/WR"}, 28)         # RAM: 8000〜FFFF
    # デコード
    quad("74HC32", (90, 24), [("/ROMCS", A[15], "/MREQ"), ("/IORD", "/IORQ", "/RD"), ("/IOWR", "/IORQ", "/WR")])
    quad("74HC00", (112, 24), [("/MREQP", "/MREQ", "/MREQ"), ("/RAMCS", A[15], "/MREQP"), ("/LE", "/IOWR", "/IOWR")])
    # 出力ポート（74HC573）。/OE は GND、LE = /IOWR の反転。足 12〜19 = Q7〜Q0
    dip("74HC573", "DIP20", (52, 24), {1: "/GND", **{2 + i: D[i] for i in range(8)}, 10: "/GND", 11: "/LE",
                                        **{19 - i: f"/Q{i}" for i in range(8)}, 20: "/VDD"}, 20)
    # LED（上の段）: Q → 1 kΩ → LED → GND。画面では左右が逆に見えるので、bit 7 を右に置く
    for i in range(8):
        x = 30 + 15 * i
        add("R", "R", "1k", (x + 6, 12), 0, {"1": f"/L{i}", "2": f"/Q{i}"})
        add("D", "LED5", f"LED_{i}", (x, 12), 0, {"1": "/GND", "2": f"/L{i}"}, {"1": "K", "2": "A"})
    # クロック（缶の発振器）とリセット（10 kΩ で VDD へ引き上げ、ボタンで GND へ）
    add("X", "OSC14", "OSC_8MHz", (28, 58), 0, {"1": "", "7": "/GND", "8": "/CLK", "14": "/VDD"},
        {"1": "NC", "7": "GND", "8": "OUT", "14": "VCC"})
    add("SW", "SW", "RESET", (12, 84), 0, {"1": "/RESET", "2": "/GND"}, {"1": "1", "2": "2"})
    add("R", "R", "10k", (24, 92), 0, {"1": "/RESET", "2": "/VDD"})
    ORDER = [*[f"/L{i}" for i in range(8)], *[f"/Q{i}" for i in range(8)], "/LE", "/CLK", "/RESET",
             "/MREQP", "/ROMCS", "/RAMCS", "/IORD", "/IOWR", "/MREQ", "/IORQ", "/RD", "/WR", *D, *A]

g.PARTS = PARTS
g.NETS = NETS
g.NET_ID = {n: i for i, n in enumerate(NETS)}
g.SYMBOL = {p[0]: str(uuid.uuid5(uuid.NAMESPACE_URL, f"circuitsim/{NAME}/{p[0]}")) for p in PARTS}

if "--netlist" in sys.argv:
    # 配線を引かずに、部品とネットだけを JSON で出す（基板を描く前に、回路だけで動きを確かめるため）
    import json
    print(json.dumps({"footprints": [{"ref": r, "value": v, "lib": g.FOOTPRINTS[k]["lib"],
                                      "pads": [{"num": n, "net": net, "func": fn.get(n, "")} for n, net in nets.items()]}
                                     for r, k, v, _x, _y, _rot, nets, fn in PARTS]}))
    sys.exit(0)


# ---------------------------------------------------------------- 配線（格子の上を A* で引く）
def pad_shapes():
    """パッド: (名前, ネット, カプセルの両端 a, b, 半径, 中心)"""
    out = []
    for ref, num, net, _shape, x, y, w, h, r in g.abs_pads():
        rad, half = min(w, h) / 2, (max(w, h) - min(w, h)) / 2
        vx, vy = g.rot(*((0, half) if h > w else (half, 0)), r)
        out.append((f"{ref}.{num}", net, (x - vx, y - vy), (x + vx, y + vy), rad, (x, y)))
    return out


PADS = pad_shapes()
NEED = g.TRACK_W / 2 + g.CLEARANCE + 0.05           # 配線の中心線が他ネットのパッドの縁から離れるべき距離
_edge_cache = {}


def edge_ok(net, a, b, extra=0.0):
    """線分 a-b（半径 TRACK_W/2 + extra）が、他ネットのパッドに近すぎないか"""
    key = (net, a, b, extra)
    if key not in _edge_cache:
        ok = True
        for _n, pnet, pa, pb, rad, (cx, cy) in PADS:
            if pnet == net or abs(cx - a[0]) > 4 and abs(cx - b[0]) > 4 or abs(cy - a[1]) > 4 and abs(cy - b[1]) > 4:
                continue
            if g.seg_dist(a, b, pa, pb) - rad < NEED + extra:
                ok = False
                break
        _edge_cache[key] = ok
    return _edge_cache[key]


def nearest(x, y):
    return (round((x - X0) / GRID), round((y - Y0) / GRID))


# 表面実装のパッド（drill が None。F.Cu = 層 1 だけ）の名前「U3.2」
SMD = {f"{ref}.{pad[0]}" for ref, kind, *_rest in PARTS for pad in g.FOOTPRINTS[kind]["pads"] if pad[6] is None}
FRONT = 1                                # 層の番号: 0 = B.Cu（裏）、1 = F.Cu（表）

occ = {}            # (i, j, 層) → ネット
via_at = {}         # (i, j) → ネット（ビア、または層をまたぐ自分のパッド）
pad_nodes = {}      # (i, j) → ネット（スルーホールのパッド。両面でつながる）
smd_nodes = {}      # (i, j) → ネット（表面実装のパッド。表だけ）
stubs = []          # 格子から外れたパッドへの短い線: (ネット, 層, a, b)
for _name, net, _a, _b, _rad, (x, y) in PADS:
    ij = nearest(x, y)
    if _name in SMD:
        smd_nodes[ij] = net
        occ[(*ij, FRONT)] = net
        occ[(*ij, 0)] = "#smd"          # 真下の裏面は使わない（座標でつながりを見るシミュレータが、別の配線とつなげてしまうため）
    else:
        pad_nodes[ij] = net
        occ[(*ij, 0)] = occ[(*ij, 1)] = net
    if math.hypot(x - P(*ij)[0], y - P(*ij)[1]) > 1e-3:
        stubs.append((net, FRONT if _name in SMD else 0, (x, y), P(*ij)))

DIRS = [(1, 0), (-1, 0), (0, 1), (0, -1)]


def route(net, sources, target, layers=(0, 1)):
    """sources（すでにつながっている点の集合 (i, j, 層)）から target (i, j) まで。経路 [(i, j, 層)] を返す"""
    heap, best, prev = [], {}, {}
    for s in sources:
        if s[2] in layers:
            st = (*s, -1)
            best[st] = 0.0
            heapq.heappush(heap, (abs(s[0] - target[0]) + abs(s[1] - target[1]), 0.0, st))
    while heap:
        _f, cost, st = heapq.heappop(heap)
        if cost > best.get(st, 1e18):
            continue
        i, j, l, d = st
        if (i, j) == target and (target not in smd_nodes or l == FRONT):     # 表面実装のパッドには表から入る
            path = [st]
            while path[-1] in prev:
                path.append(prev[path[-1]])
            return [(a, b, c) for a, b, c, _d in reversed(path)]
        moves = []
        for nd, (di, dj) in enumerate(DIRS):
            ni, nj = i + di, j + dj
            if not (MARGIN <= ni < NI - MARGIN and MARGIN <= nj < NJ - MARGIN):
                continue
            if occ.get((ni, nj, l), net) != net or via_at.get((ni, nj), net) != net:
                continue
            if not edge_ok(net, P(i, j), P(ni, nj)):
                continue
            step = 1.0 + (0.4 if (l == 0) == (di == 0) else 0.0) + (1.0 if d not in (-1, nd) else 0.0)
            moves.append(((ni, nj, l, nd), step))
        if len(layers) == 2:
            o = 1 - l
            if pad_nodes.get((i, j)) == net:
                moves.append(((i, j, o, -1), 0.0))                                   # 自分のパッドは両面でつながっている
            elif (i, j) not in pad_nodes and (i, j) not in smd_nodes and occ.get((i, j, o), net) == net and edge_ok(net, P(i, j), P(i, j), VIA_D / 2 - g.TRACK_W / 2):
                moves.append(((i, j, o, -1), 8.0))                                   # ビア
        for nst, step in moves:
            nc = cost + step
            if nc < best.get(nst, 1e18):
                best[nst] = nc
                prev[nst] = st
                heapq.heappush(heap, (nc + abs(nst[0] - target[0]) + abs(nst[1] - target[1]), nc, nst))
    return None


edges = {n: set() for n in NETS[1:]}        # ネット → {((i, j), (i, j), 層)}
vias = []                                   # (ネット, (i, j))
OCC0, VIA0 = dict(occ), dict(via_at)        # 配線する前の状態（やり直すときに戻す）


class RouteFailed(Exception):
    def __init__(self, net, target):
        super().__init__(f"配線できません: {net} → {target}")
        self.net = net


NET_ID_LOCAL = set(NETS)


def route_all(order, tries=60):
    """電源 → order の順に配線する。途中で行き詰まったら、そのネットを先頭に回して最初からやり直す（tries 回まで）"""
    order = list(order)
    for t in range(tries):
        occ.clear(); occ.update(OCC0); via_at.clear(); via_at.update(VIA0)
        for es in edges.values():
            es.clear()
        vias.clear()
        gnd_vias()
        try:
            if not GND_BY_ZONE:
                route_net("/GND", layers=(0,))
            if "/VDD" in NET_ID_LOCAL:
                route_net("/VDD")      # 電源（9 V の基板は /VDD が無く、電源のネットは order に入れる）
            for net in order:
                route_net(net)
            return t
        except RouteFailed as e:
            if e.net in ("/GND", "/VDD"):
                raise SystemExit(str(e))
            order.remove(e.net)
            order.insert(0, e.net)
    raise SystemExit(f"配線できません（{tries} 回やり直した）: 最後に行き詰まったのは {order[0]}")


def pin_layers(ij):
    """パッドが載っている層の点: 表面実装なら表だけ、スルーホールなら両面"""
    return {(*ij, FRONT)} if ij in smd_nodes else {(*ij, 0), (*ij, 1)}


def gnd_vias():
    """GND をベタだけでつなぐ基板で、表面実装の GND パッドの外側 2 マスにビアを打ち、表の短い配線でつなぐ（裏のベタへ落とす）"""
    if not GND_BY_ZONE:
        return
    for (i, j), net in smd_nodes.items():
        if net != "/GND":
            continue
        v = (i, j + 2)                  # パッドの列の外側（本体と反対の下側）
        if any(occ.get((*v, l), net) != net for l in (0, 1)):
            raise SystemExit(f"GND のビアを打てません: {P(i, j)}")
        vias.append((net, v))
        via_at[v] = net
        occ[(*v, 0)] = occ[(*v, 1)] = net
        occ[(i, j + 1, FRONT)] = net
        edges[net].add(((i, j), (i, j + 1), FRONT))
        edges[net].add(((i, j + 1), v, FRONT))


def route_net(net, layers=(0, 1)):
    pins = sorted({nearest(x, y) for _n, pnet, _a, _b, _r, (x, y) in PADS if pnet == net})
    # 近い順につないでいく（最初のピンから始め、木に一番近いピンを次に選ぶ）
    tree = set(pin_layers(pins[0]))
    todo = pins[1:]
    while todo:
        todo.sort(key=lambda p: min(abs(p[0] - t[0]) + abs(p[1] - t[1]) for t in tree))
        target = todo.pop(0)
        path = route(net, tree, target, layers)
        if path is None:
            raise RouteFailed(net, target)
        for a, b in zip(path, path[1:]):
            if a[2] != b[2]:
                if (a[0], a[1]) not in pad_nodes:
                    vias.append((net, (a[0], a[1])))
                    via_at[(a[0], a[1])] = net
                    occ[(a[0], a[1], 0)] = occ[(a[0], a[1], 1)] = net
            else:
                edges[net].add((min(a[:2], b[:2]), max(a[:2], b[:2]), a[2]))
        for n in path:
            occ[n] = net
            tree.add(n)
        tree |= pin_layers(target)


def tracks():
    """格子の辺をまっすぐな区間にまとめる。分岐・折れ・ビア・パッド・短い線の付け根は必ず頂点にする: [(ネット, 層, a, b)]"""
    out = []
    for net, es in edges.items():
        special = {ij for n, ij in vias if n == net} | {ij for ij, n in pad_nodes.items() if n == net} \
            | {ij for ij, n in smd_nodes.items() if n == net}
        for l in (0, 1):
            adj = {}
            for a, b, el in es:
                if el == l:
                    adj.setdefault(a, set()).add(b)
                    adj.setdefault(b, set()).add(a)

            def is_key(n):
                nb = list(adj[n])
                return n in special or len(nb) != 2 or (nb[0][0] - n[0], nb[0][1] - n[1]) != (n[0] - nb[1][0], n[1] - nb[1][1])
            done = set()
            for start in adj:
                if not is_key(start):
                    continue
                for nxt in adj[start]:
                    if (start, nxt) in done:
                        continue
                    prev_, cur = start, nxt
                    done.add((prev_, cur)); done.add((cur, prev_))
                    while not is_key(cur):
                        n2 = next(n for n in adj[cur] if n != prev_)
                        prev_, cur = cur, n2
                        done.add((prev_, cur)); done.add((cur, prev_))
                    out.append((net, l, P(*start), P(*cur)))
    return out + stubs


# ---------------------------------------------------------------- 書き出し
def write(segs):
    out = [
        "(kicad_pcb (version 20221018) (generator pcbnew)",
        "  (general (thickness 1.6))",
        '  (paper "A4")',
        f'  (title_block (title "{NAME} {TITLE} (two-sided {SIZE[0]:g}x{SIZE[1]:g}mm)") (comment 1 "Generated by tools/gen_dff.py"))',
        g.LAYERS,
        "  (setup (pad_to_mask_clearance 0))",
    ]
    out += [f'  (net {i} "{n}")' for i, n in enumerate(NETS)]
    out += [g.footprint(p, f"{NAME}.kicad_sch") for p in PARTS]
    x0, y0, x1, y1 = BOARD
    out.append(f"  (gr_rect (start {g.fmt(x0)} {g.fmt(y0)}) (end {g.fmt(x1)} {g.fmt(y1)})"
               f' {g.stroke(0.1)} (fill none) (layer "Edge.Cuts") (tstamp {g.uid()}))')
    out.append(f'  (gr_text "{NAME}  {TITLE}  {SIZE[0]:g}x{SIZE[1]:g}mm" (at {g.fmt((x0 + x1) / 2)} {g.fmt(y1 - 4)})'
               f' (layer "F.SilkS") (tstamp {g.uid()}) (effects (font (size 1.5 1.5) (thickness 0.2))))')
    out.append(g.zone())        # B.Cu の GND ベタ（塗りつぶしは kicad-cli に計算させる）
    for net, l, (ax, ay), (bx, by) in segs:
        out.append(f"  (segment (start {g.fmt(ax)} {g.fmt(ay)}) (end {g.fmt(bx)} {g.fmt(by)}) (width {g.fmt(g.TRACK_W)})"
                   f' (layer "{LAYER[l]}") (net {g.NET_ID[net]}) (tstamp {g.uid()}))')
    for net, ij in vias:
        x, y = P(*ij)
        out.append(f"  (via (at {g.fmt(x)} {g.fmt(y)}) (size {g.fmt(VIA_D)}) (drill {g.fmt(VIA_DRILL)})"
                   f' (layers "F.Cu" "B.Cu") (net {g.NET_ID[net]}) (tstamp {g.uid()}))')
    out.append(")")
    OUT.write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")


# ---------------------------------------------------------------- 検査（すき間、つながり、基板の縁）
def check(segs):
    sh = [(n, net, a, b, rad, (FRONT,) if n in SMD else (0, 1)) for n, net, a, b, rad, _c in PADS]
    sh += [(f"track#{k}", net, a, b, g.TRACK_W / 2, (l,)) for k, (net, l, a, b) in enumerate(segs)]
    sh += [(f"via#{k}", net, P(*ij), P(*ij), VIA_D / 2, (0, 1)) for k, (net, ij) in enumerate(vias)]
    errors = []
    parent = list(range(len(sh)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(sh)):
        n1, net1, a1, b1, r1, l1 = sh[i]
        for j in range(i + 1, len(sh)):
            n2, net2, a2, b2, r2, l2 = sh[j]
            if not set(l1) & set(l2):
                continue
            if min(a1[0], b1[0]) - max(a2[0], b2[0]) > 3 or min(a2[0], b2[0]) - max(a1[0], b1[0]) > 3 \
                    or min(a1[1], b1[1]) - max(a2[1], b2[1]) > 3 or min(a2[1], b2[1]) - max(a1[1], b1[1]) > 3:
                continue
            gap = g.seg_dist(a1, b1, a2, b2) - r1 - r2
            if net1 == net2:
                if gap <= 1e-6:
                    parent[find(i)] = find(j)
            elif n1.split(".")[0] == n2.split(".")[0] and "#" not in n1:
                continue        # 同じ部品内のパッド間隔はライブラリの寸法どおり
            elif gap < g.CLEARANCE - 1e-6:
                errors.append(f"clearance {gap:.3f} mm: {n1} ({net1}) <-> {n2} ({net2})")
    pads = range(len(PADS))
    for net in NETS[1:]:
        if net == "/GND" and GND_BY_ZONE:
            continue        # GND は裏面のベタでつながる（配線は引いていない）
        roots = {find(k) for k in pads if sh[k][1] == net}
        if len(roots) != 1:
            groups = {}
            for k in pads:
                if sh[k][1] == net:
                    groups.setdefault(find(k), []).append(sh[k][0])
            errors.append(f"net {net} is split into {len(roots)} islands: " + " | ".join(", ".join(v) for v in groups.values()))
    x0, y0, x1, y1 = BOARD
    for n, _net, a, b, r, _l in sh:
        for x, y in (a, b):
            if not (x0 + 1 < x - r and x + r < x1 - 1 and y0 + 1 < y - r and y + r < y1 - 1):
                errors.append(f"{n} is too close to the board edge")
    return errors


if __name__ == "__main__":
    # 電源を先に（GND は B.Cu だけ。ベタと同じ面）、信号は ORDER の順。行き詰まったら順番を入れ替えてやり直す
    retries = route_all(ORDER)
    segs = tracks()
    write(segs)
    filled = g.fill_zones(OUT)
    from pcb2js import convert
    convert(OUT, OUT.with_name(OUT.name + ".js"))
    errs = check(segs)
    print(f"wrote {OUT.name}: {len(PARTS)} footprints, {len(segs)} segments, {len(vias)} vias,"
          f" GND zone {'filled' if filled else 'NOT filled'}, routing retries {retries}")
    if errs:
        print("CHECK FAILED:")
        for e in errs[:40]:
            print("  " + e)
        sys.exit(1)
    print(f"check OK: clearance >= {g.CLEARANCE} mm, all {len(NETS) - 1} nets connected")
