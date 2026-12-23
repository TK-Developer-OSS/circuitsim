# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""ff_2n7000 の片面基板（100 x 100 mm、配線は B.Cu のみ）を生成する。

  python tools/gen_pcb.py

出力: ff_2n7000.kicad_pcb（KiCad 7 形式。KiCad 9 でもそのまま開ける）
生成後に、異なるネット間のクリアランスと、ネットごとの導通を簡易チェックする。
"""
import math
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "ff_2n7000.kicad_pcb"

TRACK_W = 0.5     # 配線幅 [mm]
CLEARANCE = 0.2   # 最小クリアランス [mm]
CHAMFER = 1.5     # 直角の折れを 45 度で面取りする長さ（各辺から切る長さ）[mm]
ZONE_NET = "/GND"  # B.Cu のベタ
ZONE_CLEARANCE = 0.5
ZONE_MIN_W = 0.25
ZONE_INSET = 0.5   # 基板外形から内側へ
MODEL_DIR = "${KICAD10_3DMODEL_DIR}"   # KiCad 10 の標準ライブラリの 3D モデル（.step）

# 配置の基準。中央の GND 縦線の x を C とし、最後に全体をずらして基板中央に寄せる
C = 151.27
DX, DY = -1.27, -3.0
BOARD = (100.0, 90.0, 200.0, 190.0)  # Edge.Cuts（ずらした後の座標）

NETS = ["", "/G1", "/G2", "/GND", "/Q", "/QN", "/VDD", "/LED_Q_A", "/LED_QN_A"]
NET_ID = {n: i for i, n in enumerate(NETS)}

# 回路図のシンボル（netlist の tstamps）。KiCad で回路図と関連付けるため
SYMBOL = {
    "J1": "85143087-ee15-4159-9559-4b9e478d650f",
    "Q1": "abc9cc27-805e-4a7d-b7fc-2788413d9f9b",
    "Q2": "d0eeb11f-3fd7-4b93-813a-324927feb5bf",
    "R1": "11634795-a4d4-4750-bb49-fcb91a708e54",
    "R2": "e685fb71-377e-4449-85bd-43bd868dcc04",
    "R3": "6219c4ec-2be3-4c75-9810-ff62e9f61fdd",
    "R4": "dc5ab0a2-a5c6-4b10-adf1-0f7a6ac9c9ed",
    "SW1": "801d2f7e-7f09-47e3-a8b6-99900ee454f6",
    "SW2": "0c641575-6776-4cc2-afa0-e391ccfd510e",
    # 表示用 LED と電流制限抵抗（回路図にはまだ無い。固定の UUID を振っておく）
    "D1": "6f1c2a3e-1d2b-4c5a-9e01-0d1a00000001",
    "D2": "6f1c2a3e-1d2b-4c5a-9e01-0d1a00000002",
    "R5": "6f1c2a3e-1d2b-4c5a-9e01-0d1a00000005",
    "R6": "6f1c2a3e-1d2b-4c5a-9e01-0d1a00000006",
}


def uid():
    return str(uuid.uuid4())


def fmt(v):
    s = f"{v:.4f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


# ---------------------------------------------------------------- footprints
# pads: (番号, 形状, x, y, w, h, drill)。drill が None なら表面実装（F.Cu だけの SMD パッド）。graphics: (layer, kind, data)
FOOTPRINTS = {
    "TO92": {
        "lib": "Package_TO_SOT_THT:TO-92_Inline",
        "descr": "TO-92 leads in-line, narrow, oval pads, drill 0.75mm",
        "model": "Package_TO_SOT_THT.3dshapes/TO-92_Inline.step",
        "pads": [("1", "rect", 0, 0, 1.05, 1.5, 0.75),
                 ("2", "oval", 1.27, 0, 1.05, 1.5, 0.75),
                 ("3", "oval", 2.54, 0, 1.05, 1.5, 0.75)],
        "ref": (1.27, -3.56), "val": (1.27, 2.79),
        "graphics": [
            ("F.SilkS", "line", (-0.53, 1.85, 3.07, 1.85)),
            ("F.SilkS", "arc", (-0.56, 1.85, 1.27, -2.6, 3.1, 1.85)),
            ("F.Fab", "line", (-0.5, 1.75, 3.04, 1.75)),
            ("F.Fab", "arc", (-0.5, 1.75, 1.27, -2.48, 3.04, 1.75)),
            ("F.CrtYd", "rect", (-1.55, -2.73, 4.05, 2.01)),
        ],
    },
    "R": {
        "lib": "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal",
        "descr": "Resistor, Axial_DIN0207 series, Axial, Horizontal, pin pitch=7.62mm, 0.25W",
        "model": "Resistor_THT.3dshapes/R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal.step",
        "pads": [("1", "rect", 0, 0, 1.6, 1.6, 0.8),
                 ("2", "oval", 7.62, 0, 1.6, 1.6, 0.8)],
        "ref": (3.81, -2.37), "val": (3.81, 2.37),
        "graphics": [
            ("F.SilkS", "rect", (1.02, -1.37, 6.6, 1.37)),
            ("F.Fab", "rect", (0.66, -1.25, 6.96, 1.25)),
            ("F.Fab", "line", (0, 0, 0.66, 0)),
            ("F.Fab", "line", (7.62, 0, 6.96, 0)),
            ("F.CrtYd", "rect", (-1.05, -1.5, 8.67, 1.5)),
        ],
    },
    "SW": {
        "lib": "Button_Switch_THT:SW_PUSH_6mm",
        "descr": "tactile push button, 6x6mm",
        "model": "Button_Switch_THT.3dshapes/SW_PUSH_6mm.step",
        "pads": [("1", "circle", 0, 0, 2, 2, 1.1),
                 ("1", "circle", 6.5, 0, 2, 2, 1.1),
                 ("2", "circle", 0, 4.5, 2, 2, 1.1),
                 ("2", "circle", 6.5, 4.5, 2, 2, 1.1)],
        "ref": (3.25, -2), "val": (3.25, 6.7),
        "graphics": [
            ("F.SilkS", "line", (1.25, -0.9, 5.25, -0.9)),
            ("F.SilkS", "line", (1.25, 5.4, 5.25, 5.4)),
            ("F.SilkS", "line", (-0.25, 1.4, -0.25, 3.1)),
            ("F.SilkS", "line", (6.75, 1.4, 6.75, 3.1)),
            ("F.Fab", "rect", (0.25, -0.75, 6.25, 5.25)),
            ("F.Fab", "circle", (3.25, 2.25, 2)),
            ("F.CrtYd", "rect", (-1.25, -1.5, 7.75, 6)),
        ],
    },
    "LED5": {
        "lib": "LED_THT:LED_D5.0mm",
        "descr": "LED, diameter 5.0mm, 2 pins",
        "model": "LED_THT.3dshapes/LED_D5.0mm.step",
        "pads": [("1", "rect", 0, 0, 1.8, 1.8, 0.9),
                 ("2", "circle", 2.54, 0, 1.8, 1.8, 0.9)],
        "ref": (1.27, -3.96), "val": (1.27, 3.96),
        "graphics": [
            ("F.SilkS", "line", (-1.29, -1.545, -1.29, 1.545)),
            ("F.Fab", "circle", (1.27, 0, 2.5)),
            ("F.Fab", "line", (-1.23, -1.469, -1.23, 1.469)),
            ("F.CrtYd", "rect", (-1.95, -3.25, 4.5, 3.25)),
        ],
    },
    # 1 ゲートの IC（74LVC1G 系）。実物は表面実装の SOT-23-5 だが、配線を両面スルーホール前提で引くので、
    # 5 ピン一列（2.54 mm）のスルーホールで代用する（KiCad の標準ライブラリには無い、このプロジェクトだけの形）。足の番号は SOT-23-5 と同じ
    "GATE5": {
        # 74LVC1G（SOT-23-5）の足の並びのまま、2.54 mm ピッチに広げた表面実装（F.Cu だけの SMD パッド）。
        # 1・2・3 が一列（下）、向かいに 5（1 の上）と 4（3 の上）。列の間は 6.35 mm
        "lib": "CircuitSim:GATE_SOT5_P2.54mm",
        "descr": "single gate logic (74LVC1G) in SOT-23-5 pin arrangement, enlarged to 2.54mm pitch SMD",
        "pads": [("1", "rect", 0, 0, 1.0, 1.8, None), ("2", "rect", 2.54, 0, 1.0, 1.8, None),
                 ("3", "rect", 5.08, 0, 1.0, 1.8, None), ("4", "rect", 5.08, -6.35, 1.0, 1.8, None),
                 ("5", "rect", 0, -6.35, 1.0, 1.8, None)],
        "ref": (2.54, -8.4), "val": (2.54, 2.1),
        "graphics": [
            ("F.SilkS", "rect", (-1.1, -5.1, 6.18, -1.25)),
            ("F.Fab", "rect", (-1.0, -5.0, 6.08, -1.35)),
            ("F.CrtYd", "rect", (-1.2, -7.6, 6.28, 1.25)),
        ],
    },
    "DIP14": {
        "lib": "Package_DIP:DIP-14_W7.62mm",
        "descr": "14-lead though-hole mounted DIP package, row spacing 7.62mm (300 mils)",
        "model": "Package_DIP.3dshapes/DIP-14_W7.62mm.step",
        "pads": [("1", "rect", 0, 0, 1.6, 1.6, 0.8)]
                + [(str(n), "oval", 0, 2.54 * (n - 1), 1.6, 1.6, 0.8) for n in range(2, 8)]
                + [(str(n), "oval", 7.62, 2.54 * (14 - n), 1.6, 1.6, 0.8) for n in range(8, 15)],
        "ref": (3.81, -2.33), "val": (3.81, 17.57),
        "graphics": [
            ("F.SilkS", "rect", (1.16, -1.33, 6.46, 16.57)),
            ("F.SilkS", "arc", (2.81, -1.33, 3.81, -0.33, 4.81, -1.33)),
            ("F.Fab", "rect", (0.635, -1.27, 6.985, 16.51)),
            ("F.CrtYd", "rect", (-1.1, -1.55, 8.7, 16.8)),
        ],
    },
    # 14 ピンの缶の発振器（足は四隅の 4 本だけ: 1 = NC、7 = GND、8 = OUT、14 = VCC）
    "OSC14": {
        "lib": "Oscillator:Oscillator_DIP-14",
        "descr": "Oscillator, DIP14, full size can, 4 pins",
        "model": "Oscillator.3dshapes/Oscillator_DIP-14.step",
        "pads": [("1", "rect", 0, 0, 1.6, 1.6, 0.8), ("7", "circle", 0, 15.24, 1.6, 1.6, 0.8),
                 ("8", "circle", 7.62, 15.24, 1.6, 1.6, 0.8), ("14", "circle", 7.62, 0, 1.6, 1.6, 0.8)],
        "ref": (3.81, -3.5), "val": (3.81, 18.7),
        "graphics": [
            ("F.SilkS", "rect", (-2.7, -2.7, 10.3, 17.9)),
            ("F.Fab", "rect", (-2.5, -2.5, 10.1, 17.7)),
            ("F.CrtYd", "rect", (-2.9, -2.9, 10.5, 18.1)),
        ],
    },
    "HDR4": {
        "lib": "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical",
        "descr": "Through hole straight pin header, 1x04, 2.54mm pitch, single row",
        "model": "Connector_PinHeader_2.54mm.3dshapes/PinHeader_1x04_P2.54mm_Vertical.step",
        "pads": [("1", "rect", 0, 0, 1.7, 1.7, 1.0),
                 ("2", "oval", 0, 2.54, 1.7, 1.7, 1.0),
                 ("3", "oval", 0, 5.08, 1.7, 1.7, 1.0),
                 ("4", "oval", 0, 7.62, 1.7, 1.7, 1.0)],
        "ref": (0, -2.33), "val": (0, 9.95),
        "graphics": [
            ("F.SilkS", "rect", (-1.33, 1.27, 1.33, 8.95)),
            ("F.SilkS", "line", (-1.33, 0, -1.33, -1.33)),
            ("F.SilkS", "line", (-1.33, -1.33, 0, -1.33)),
            ("F.Fab", "rect", (-1.27, -1.27, 1.27, 8.89)),
            ("F.CrtYd", "rect", (-1.8, -1.8, 1.8, 9.4)),
        ],
    },
}



def _dip(n, w):
    """n ピンの DIP（列の間 w mm）。1〜n/2 は左の列を下へ、n/2+1〜n は右の列を上へ"""
    h, L = n // 2, 2.54 * (n // 2 - 1)
    return {
        "lib": f"Package_DIP:DIP-{n}_W{w}mm",
        "descr": f"{n}-lead though-hole mounted DIP package, row spacing {w}mm",
        "model": f"Package_DIP.3dshapes/DIP-{n}_W{w}mm.step",
        "pads": [("1", "rect", 0, 0, 1.6, 1.6, 0.8)]
                + [(str(k), "oval", 0, 2.54 * (k - 1), 1.6, 1.6, 0.8) for k in range(2, h + 1)]
                + [(str(k), "oval", w, 2.54 * (n - k), 1.6, 1.6, 0.8) for k in range(h + 1, n + 1)],
        "ref": (w / 2, -2.33), "val": (w / 2, L + 2.33),
        "graphics": [
            ("F.SilkS", "rect", (1.16, -1.33, w - 1.16, L + 1.33)),
            ("F.SilkS", "arc", (w / 2 - 1, -1.33, w / 2, -0.33, w / 2 + 1, -1.33)),
            ("F.Fab", "rect", (0.635, -1.27, w - 0.635, L + 1.27)),
            ("F.CrtYd", "rect", (-1.1, -1.55, w + 1.1, L + 1.55)),
        ],
    }


FOOTPRINTS["DIP20"] = _dip(20, 7.62)        # 74HC573
FOOTPRINTS["DIP28"] = _dip(28, 15.24)       # ROM（28C256）、RAM（62256）
FOOTPRINTS["DIP40"] = _dip(40, 15.24)       # Z80
FOOTPRINTS["DIP16"] = _dip(16, 7.62)        # 74HC138
FOOTPRINTS["DIP8"] = _dip(8, 7.62)          # PIC、SD カード（代用）、オペアンプ（4558 など）

# ---------------------------------------------------------------- アナログの部品と端子（エフェクターの基板用）
# C・CP・D は KiCad の標準ライブラリと同じ寸法。可変抵抗とジャックは、足を 2.54 mm の格子に乗せた、このプロジェクトだけの形
# （シミュレータは名前の先頭で見分ける: Potentiometer… = 可変抵抗、…Conn… = コネクタ）
FOOTPRINTS["C"] = {
    "lib": "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm",
    "descr": "C, Disc series, Radial, pin pitch=5.00mm, diameter*width=5*2.5mm^2",
    "model": "Capacitor_THT.3dshapes/C_Disc_D5.0mm_W2.5mm_P5.00mm.step",
    "pads": [("1", "circle", 0, 0, 1.6, 1.6, 0.8), ("2", "circle", 5.0, 0, 1.6, 1.6, 0.8)],
    "ref": (2.5, -2.5), "val": (2.5, 2.5),
    "graphics": [
        ("F.SilkS", "rect", (-0.12, -1.37, 5.12, 1.37)),
        ("F.Fab", "rect", (0, -1.25, 5.0, 1.25)),
        ("F.CrtYd", "rect", (-1.05, -1.5, 6.05, 1.5)),
    ],
}
FOOTPRINTS["CP"] = {
    "lib": "Capacitor_THT:CP_Radial_D6.3mm_P2.50mm",
    "descr": "CP, Radial series, Radial, pin pitch=2.50mm, diameter=6.3mm, Electrolytic Capacitor",
    "model": "Capacitor_THT.3dshapes/CP_Radial_D6.3mm_P2.50mm.step",
    "pads": [("1", "rect", 0, 0, 1.6, 1.6, 0.8), ("2", "circle", 2.5, 0, 1.6, 1.6, 0.8)],
    "ref": (1.25, -4.4), "val": (1.25, 4.4),
    "graphics": [
        ("F.SilkS", "circle", (1.25, 0, 3.27)),
        ("F.SilkS", "line", (-1.8, -1.8, -1.2, -1.8)),
        ("F.SilkS", "line", (-1.5, -2.1, -1.5, -1.5)),
        ("F.Fab", "circle", (1.25, 0, 3.15)),
        ("F.CrtYd", "circle", (1.25, 0, 3.4)),
    ],
}
FOOTPRINTS["D"] = {
    "lib": "Diode_THT:D_DO-35_SOD27_P7.62mm_Horizontal",
    "descr": "Diode, DO-35_SOD27 series, Axial, Horizontal, pin pitch=7.62mm",
    "model": "Diode_THT.3dshapes/D_DO-35_SOD27_P7.62mm_Horizontal.step",
    "pads": [("1", "rect", 0, 0, 1.6, 1.6, 0.8), ("2", "oval", 7.62, 0, 1.6, 1.6, 0.8)],
    "ref": (3.81, -2.12), "val": (3.81, 2.12),
    "graphics": [
        ("F.SilkS", "rect", (1.69, -1.12, 5.93, 1.12)),
        ("F.SilkS", "line", (2.29, -1.12, 2.29, 1.12)),         # カソードの帯
        ("F.Fab", "rect", (1.81, -1.0, 5.81, 1.0)),
        ("F.CrtYd", "rect", (-1.05, -1.25, 8.67, 1.25)),
    ],
}
FOOTPRINTS["POT"] = {
    # 9 mm 角の縦型の可変抵抗（アルプスの RK09K の形）。足 1・2（つまみ）・3 が手前に一列、本体は奥
    "lib": "CircuitSim:Potentiometer_RK09K_1x03_P2.54mm_Vertical",
    "descr": "Potentiometer, 9mm, vertical, 3 pins in a row (2.54mm pitch)",
    "model": "",
    "pads": [("1", "rect", 0, 0, 1.8, 1.8, 1.0), ("2", "circle", 2.54, 0, 1.8, 1.8, 1.0), ("3", "circle", 5.08, 0, 1.8, 1.8, 1.0)],
    "ref": (2.54, -12.5), "val": (2.54, 3.0),
    "graphics": [
        ("F.SilkS", "rect", (-2.0, -11.0, 7.08, -1.5)),
        ("F.SilkS", "circle", (2.54, -6.25, 3.0)),
        ("F.Fab", "rect", (-1.96, -10.9, 7.04, -1.6)),
        ("F.CrtYd", "rect", (-2.3, -11.3, 7.4, 1.2)),
    ],
}
FOOTPRINTS["JACK"] = {
    # 6.35 mm（標準）のモノラルのフォーンジャック。T = 先（信号）、S = 胴（GND）。本体（差し込み口が左）は足の上
    "lib": "CircuitSim:Connector_Jack_6.35mm_Mono_P5.08mm",
    "descr": "6.35mm (1/4in) mono phone jack, T and S pins",
    "model": "",
    "pads": [("T", "circle", 0, 0, 2.4, 2.4, 1.3), ("S", "circle", 0, 7.62, 2.4, 2.4, 1.3)],
    "ref": (4.0, -6.5), "val": (4.0, 13.0),
    "graphics": [
        ("F.SilkS", "rect", (-3.0, -4.5, 11.0, 12.0)),
        ("F.SilkS", "rect", (-6.0, 1.0, -3.0, 6.6)),
        ("F.Fab", "rect", (-2.9, -4.4, 10.9, 11.9)),
        ("F.CrtYd", "rect", (-6.3, -4.8, 11.3, 12.3)),
    ],
}
FOOTPRINTS["DCJACK"] = {
    # 2.1 mm の DC ジャック。1 = 中心のピン、2 = 外側（スリーブ）。エフェクターの決まり（中心がマイナス）は基板の側でつなぐ
    "lib": "CircuitSim:Connector_BarrelJack_2.1mm_P6.35mm",
    "descr": "DC barrel jack 2.1mm, center pin and sleeve",
    "model": "",
    "pads": [("1", "rect", 0, 0, 2.6, 2.6, 1.4), ("2", "circle", 6.35, 0, 2.6, 2.6, 1.4)],
    "ref": (3.2, -8.0), "val": (3.2, 4.0),
    "graphics": [
        ("F.SilkS", "rect", (-2.5, -13.5, 8.85, -2.0)),
        ("F.Fab", "rect", (-2.4, -13.4, 8.75, -2.1)),
        ("F.CrtYd", "rect", (-2.8, -13.8, 9.15, 1.6)),
    ],
}

# (参照, 種類, 値, x, y, 回転, {パッド番号: ネット}, {パッド番号: pinfunction})
PARTS = [
    ("J1", "HDR4", "PWR_OUT", C, 126, 0,
     {"1": "/VDD", "2": "/Q", "3": "/QN", "4": "/GND"},
     {"1": "Pin_1", "2": "Pin_2", "3": "Pin_3", "4": "Pin_4"}),
    ("R1", "R", "10k", 132.38, 125, 0, {"1": "/VDD", "2": "/Q"}, {}),
    ("R2", "R", "10k", 170.16, 125, 180, {"1": "/VDD", "2": "/QN"}, {}),
    ("Q1", "TO92", "2N7000", 142.54, 150, 180,
     {"1": "/GND", "2": "/G1", "3": "/Q"}, {"1": "S", "2": "G", "3": "D"}),
    ("Q2", "TO92", "2N7000", 160, 150, 0,
     {"1": "/GND", "2": "/G2", "3": "/QN"}, {"1": "S", "2": "G", "3": "D"}),
    ("R3", "R", "10k", C - 3.81, 146, 0, {"1": "/Q", "2": "/G2"}, {}),
    ("R4", "R", "10k", C + 3.81, 155, 180, {"1": "/QN", "2": "/G1"}, {}),
    ("SW1", "SW", "SET", 142, 160, 0, {"1": "/G1", "2": "/GND"}, {"1": "1", "2": "2"}),
    ("SW2", "SW", "RESET", 160.5, 142, 180, {"1": "/G2", "2": "/GND"}, {"1": "1", "2": "2"}),
    # 状態表示 LED: VDD → 1k → LED → 反対側のドレイン。そのトランジスタが導通（Low）すると光る。
    # Q に直接 LED をぶら下げると High が順方向電圧（約 2 V）まで下がって相手を駆動できなくなるため
    ("R5", "R", "1k", 175, 125, 270, {"1": "/VDD", "2": "/LED_Q_A"}, {}),
    ("D1", "LED5", "LED_Q", 175, 140, 90, {"1": "/QN", "2": "/LED_Q_A"}, {"1": "K", "2": "A"}),
    ("R6", "R", "1k", 127, 125, 270, {"1": "/VDD", "2": "/LED_QN_A"}, {}),
    ("D2", "LED5", "LED_QN", 127, 140, 90, {"1": "/Q", "2": "/LED_QN_A"}, {"1": "K", "2": "A"}),
]

# 配線（B.Cu）。折れ線の頂点列。分岐点は必ず頂点にする（T 字接続を頂点どうしにするため）
R3L, R3R = C - 3.81, C + 3.81
TRACKS = [
    ("/VDD", [(132.38, 125), (132.38, 120), (C, 120), (170.16, 120), (170.16, 125)]),
    ("/VDD", [(C, 120), (C, 126)]),
    ("/VDD", [(170.16, 120), (175, 120), (175, 125)]),
    ("/VDD", [(132.38, 120), (127, 120), (127, 125)]),
    # LED: R5 → D1（Q 表示、カソードは QN）、R6 → D2（QN 表示、カソードは Q）
    ("/LED_Q_A", [(175, 132.62), (175, 137.46)]),
    ("/QN", [(175, 140), (162.54, 140)]),
    ("/LED_QN_A", [(127, 132.62), (127, 137.46)]),
    ("/Q", [(127, 140), (140, 140)]),
    # Q: J1.2 → 左へ → Q1.D / R1.2、途中から R3.1 へ分岐
    ("/Q", [(C, 128.54), (R3L, 128.54), (140, 128.54)]),
    ("/Q", [(140, 125), (140, 128.54), (140, 140), (140, 150)]),
    ("/Q", [(R3L, 128.54), (R3L, 146)]),
    # QN: J1.3 → 右へ → R2.2 / Q2.D → 下を回って R4.1 へ
    ("/QN", [(C, 131.08), (162.54, 131.08)]),
    ("/QN", [(162.54, 125), (162.54, 131.08), (162.54, 140), (162.54, 150), (162.54, 158), (R3R, 158), (R3R, 155)]),
    # G1: Q1.G → 下 → R4.2、途中から SW1.1 へ
    ("/G1", [(141.27, 150), (141.27, 155), (142, 155), (R3L, 155)]),
    ("/G1", [(142, 155), (142, 160)]),
    # G2: Q2.G → 上 → R3.2、途中から SW2.1 へ
    ("/G2", [(161.27, 150), (161.27, 146), (160.5, 146), (R3R, 146)]),
    ("/G2", [(160.5, 142), (160.5, 146)]),
    # GND: J1.4 から中央を縦に下り、SW2 / Q1.S / Q2.S / SW1 を拾う
    ("/GND", [(C, 133.62), (C, 137.5), (C, 152), (C, 164.5)]),
    ("/GND", [(154, 137.5), (C, 137.5)]),
    ("/GND", [(142.54, 150), (142.54, 152), (C, 152)]),
    ("/GND", [(160, 150), (160, 152), (C, 152)]),
    ("/GND", [(142, 164.5), (148.5, 164.5), (C, 164.5)]),
    # 押しボタンの同じ番号のパッドどうし（KiCad の標準フットプリントは部品内の導通を前提にしないので配線する）
    ("/G1", [(142, 160), (148.5, 160)]),
    ("/G2", [(154, 142), (160.5, 142)]),
    ("/GND", [(154, 137.5), (160.5, 137.5)]),
]


# ---------------------------------------------------------------- geometry
def rot(x, y, deg):
    """KiCad の回転（画面上で反時計回り、y は下向き）"""
    a = math.radians(deg)
    return (x * math.cos(a) + y * math.sin(a), -x * math.sin(a) + y * math.cos(a))


def place(px, py, x, y, deg):
    rx, ry = rot(x, y, deg)
    return (px + rx + DX, py + ry + DY)


def abs_pads():
    """全パッドの絶対座標: [(ref, 番号, net, shape, x, y, w, h, 回転)]"""
    out = []
    for ref, kind, _v, px, py, r, nets, _f in PARTS:
        for num, shape, x, y, w, h, _d in FOOTPRINTS[kind]["pads"]:
            ax, ay = place(px, py, x, y, r)
            out.append((ref, num, nets[num], shape, ax, ay, w, h, r))
    return out


def chamfered(pts, fixed):
    """折れ線の直角の頂点を 45 度の 2 頂点に置き換える。
    分岐点・パッド中心・端点（fixed）は他の配線とつながる点なので動かさない"""
    out = [pts[0]]
    for i in range(1, len(pts) - 1):
        (ax, ay), (bx, by), (cx, cy) = pts[i - 1], pts[i], pts[i + 1]
        u = (bx - ax, by - ay)
        v = (cx - bx, cy - by)
        lu, lv = math.hypot(*u), math.hypot(*v)
        dot = (u[0] * v[0] + u[1] * v[1]) / (lu * lv)
        if CHAMFER <= 0 or pts[i] in fixed or abs(dot) > 1e-6:   # 直角以外（直線・斜め）はそのまま
            out.append(pts[i])
            continue
        # 前後の辺を両側から面取りしても重ならないように、辺の長さの半分未満に抑える
        d = min(CHAMFER, 0.45 * lu, 0.45 * lv)
        out.append((bx - u[0] / lu * d, by - u[1] / lu * d))
        out.append((bx + v[0] / lv * d, by + v[1] / lv * d))
    out.append(pts[-1])
    return out


def fixed_points():
    count = {}
    for _net, pts in TRACKS:
        for q in set(pts):
            count[q] = count.get(q, 0) + 1
    fixed = {q for q, n in count.items() if n > 1}
    for _net, pts in TRACKS:
        fixed |= {pts[0], pts[-1]}
    fixed |= {(round(x - DX, 4), round(y - DY, 4)) for *_r, x, y, _w, _h, _rr in abs_pads()}
    return {(round(x, 4), round(y, 4)) for x, y in fixed}


def segments():
    fixed = fixed_points()
    out = []
    for net, pts in TRACKS:
        pts = [(round(x, 4), round(y, 4)) for x, y in pts]
        pts = [(x + DX, y + DY) for x, y in chamfered(pts, fixed)]
        for a, b in zip(pts, pts[1:]):
            out.append((net, a, b))
    return out


# ---------------------------------------------------------------- writer
def stroke(w):
    return f"(stroke (width {fmt(w)}) (type solid))"


def graphic(layer, kind, d):
    w = {"F.SilkS": 0.12, "F.Fab": 0.1, "F.CrtYd": 0.05}[layer]
    if kind == "line":
        body = f"(fp_line (start {fmt(d[0])} {fmt(d[1])}) (end {fmt(d[2])} {fmt(d[3])})"
    elif kind == "rect":
        body = f"(fp_rect (start {fmt(d[0])} {fmt(d[1])}) (end {fmt(d[2])} {fmt(d[3])}) (fill none)"
    elif kind == "arc":
        body = (f"(fp_arc (start {fmt(d[0])} {fmt(d[1])}) (mid {fmt(d[2])} {fmt(d[3])})"
                f" (end {fmt(d[4])} {fmt(d[5])})")
    elif kind == "circle":
        body = f"(fp_circle (center {fmt(d[0])} {fmt(d[1])}) (end {fmt(d[0] + d[2])} {fmt(d[1])}) (fill none)"
    return f"    {body} {stroke(w)} (layer \"{layer}\") (tstamp {uid()}))"


def footprint(part, sheetfile="ff_2n7000.kicad_sch"):
    ref, kind, value, px, py, r, nets, funcs = part
    fp = FOOTPRINTS[kind]
    x, y = px + DX, py + DY
    rs = f" {fmt(r)}" if r else ""
    lines = [
        f'  (footprint "{fp["lib"]}" (layer "F.Cu") (tstamp {uid()})',
        f"    (at {fmt(x)} {fmt(y)}{rs})",
        f'    (descr "{fp["descr"]}")',
        f'    (property "Sheetfile" "{sheetfile}")',
        f'    (property "Sheetname" "")',
        f'    (path "/{SYMBOL[ref]}")',
        "    (attr through_hole)",
        f'    (fp_text reference "{ref}" (at {fmt(fp["ref"][0])} {fmt(fp["ref"][1])}{rs}) (layer "F.SilkS")'
        f" (effects (font (size 1 1) (thickness 0.15))) (tstamp {uid()}))",
        f'    (fp_text value "{value}" (at {fmt(fp["val"][0])} {fmt(fp["val"][1])}{rs}) (layer "F.Fab")'
        f" (effects (font (size 1 1) (thickness 0.15))) (tstamp {uid()}))",
    ]
    lines += [graphic(*g) for g in fp["graphics"]]
    for num, shape, px_, py_, w, h, drill in fp["pads"]:
        net = nets[num]
        func = f' (pinfunction "{funcs[num]}")' if num in funcs else ""
        if drill is None:       # 表面実装（F.Cu だけ）
            kind, layers = "smd", ' (layers "F.Cu" "F.Paste" "F.Mask")'
        else:
            kind, layers = "thru_hole", f' (drill {fmt(drill)}) (layers "*.Cu" "*.Mask")'
        lines.append(
            f'    (pad "{num}" {kind} {shape} (at {fmt(px_)} {fmt(py_)}{rs}) (size {fmt(w)} {fmt(h)})'
            f'{layers} (net {NET_ID[net]} "{net}"){func}'
            f' (pintype "passive") (tstamp {uid()}))')
    if fp.get("model"):         # 3D モデルの無い形（GATE5）は書かない
        lines.append(f'    (model "{MODEL_DIR}/{fp["model"]}"')
        lines.append("      (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))")
    lines.append("  )")
    return "\n".join(lines)


LAYERS = """  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (32 "B.Adhes" user "B.Adhesive")
    (33 "F.Adhes" user "F.Adhesive")
    (34 "B.Paste" user)
    (35 "F.Paste" user)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (40 "Dwgs.User" user "User.Drawings")
    (41 "Cmts.User" user "User.Comments")
    (42 "Eco1.User" user "User.Eco1")
    (43 "Eco2.User" user "User.Eco2")
    (44 "Edge.Cuts" user)
    (45 "Margin" user)
    (46 "B.CrtYd" user "B.Courtyard")
    (47 "F.CrtYd" user "F.Courtyard")
    (48 "B.Fab" user)
    (49 "F.Fab" user)
  )"""


def write(path=OUT, sheetfile="ff_2n7000.kicad_sch", title="ff_2n7000 SR flip-flop (single-sided 100x100mm)",
          silk="ff_2n7000  SR-FF  100x100mm"):
    out = [
        "(kicad_pcb (version 20221018) (generator pcbnew)",
        "  (general (thickness 1.6))",
        '  (paper "A4")',
        f'  (title_block (title "{title}") (comment 1 "Generated by tools/gen_pcb.py"))',
        LAYERS,
        "  (setup (pad_to_mask_clearance 0))",
    ]
    out += [f'  (net {i} "{n}")' for i, n in enumerate(NETS)]
    out += [footprint(p, sheetfile) for p in PARTS]
    x0, y0, x1, y1 = BOARD
    out.append(f"  (gr_rect (start {fmt(x0)} {fmt(y0)}) (end {fmt(x1)} {fmt(y1)})"
               f' {stroke(0.1)} (fill none) (layer "Edge.Cuts") (tstamp {uid()}))')
    out.append(f'  (gr_text "{silk}" (at {fmt((x0 + x1) / 2)} {fmt(y1 - 4)})'
               f' (layer "F.SilkS") (tstamp {uid()}) (effects (font (size 1.5 1.5) (thickness 0.2))))')
    out.append(zone())
    for net, (ax, ay), (bx, by) in segments():
        out.append(f"  (segment (start {fmt(ax)} {fmt(ay)}) (end {fmt(bx)} {fmt(by)}) (width {fmt(TRACK_W)})"
                   f' (layer "B.Cu") (net {NET_ID[net]}) (tstamp {uid()}))')
    out.append(")")
    Path(path).write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")


def zone():
    """B.Cu の GND ベタ（外形だけ書く。塗りつぶしは kicad-cli の --refill-zones で KiCad に計算させる）"""
    x0, y0, x1, y1 = BOARD
    e = ZONE_INSET
    pts = " ".join(f"(xy {fmt(x)} {fmt(y)})" for x, y in
                   [(x0 + e, y0 + e), (x1 - e, y0 + e), (x1 - e, y1 - e), (x0 + e, y1 - e)])
    return (f'  (zone (net {NET_ID[ZONE_NET]}) (net_name "{ZONE_NET}") (layer "B.Cu") (tstamp {uid()})'
            f" (hatch edge 0.5)\n"
            f"    (connect_pads (clearance {fmt(ZONE_CLEARANCE)}))\n"
            f"    (min_thickness {fmt(ZONE_MIN_W)}) (filled_areas_thickness no)\n"
            f"    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))\n"
            f"    (polygon (pts {pts}))\n  )")


KICAD_CLI = Path(r"D:\Program Files\KiCad\10.0\bin\kicad-cli.exe")


def fill_zones(path):
    """kicad-cli でベタを塗りつぶして保存する（KiCad 10 の形式に変換される）。kicad-cli が無ければ外形だけ残る"""
    import subprocess
    if not KICAD_CLI.exists():
        print(f"kicad-cli が見つからないのでベタの塗りつぶしを省略: {KICAD_CLI}")
        return False
    rpt = Path(path).with_suffix(".fill.rpt")
    subprocess.run([str(KICAD_CLI), "pcb", "drc", "--refill-zones", "--save-board", "-o", str(rpt), str(path)],
                   capture_output=True, text=True, encoding="utf-8", errors="replace")
    rpt.unlink(missing_ok=True)
    return "filled_polygon" in Path(path).read_text(encoding="utf-8")


# ---------------------------------------------------------------- checks
def seg_dist(p1, p2, q1, q2):
    def pt_seg(p, a, b):
        ax, ay = a; bx, by = b; px, py = p
        dx, dy = bx - ax, by - ay
        L = dx * dx + dy * dy
        t = 0 if L == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L))
        return math.hypot(px - (ax + t * dx), py - (ay + t * dy))

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    d1, d2 = cross(q1, q2, p1), cross(q1, q2, p2)
    d3, d4 = cross(p1, p2, q1), cross(p1, p2, q2)
    if d1 * d2 < 0 and d3 * d4 < 0:
        return 0.0
    return min(pt_seg(p1, q1, q2), pt_seg(p2, q1, q2), pt_seg(q1, p1, p2), pt_seg(q2, p1, p2))


def shapes():
    """全導体をカプセル（線分 + 半径）で近似する。
    矩形パッドも長円と同じカプセルにする（辺方向は正確、角だけ最大 0.41*半径 ほど甘くなる）"""
    out = []
    for ref, num, net, shape, x, y, w, h, r in abs_pads():
        rad = min(w, h) / 2
        half = (max(w, h) - min(w, h)) / 2
        vx, vy = (0, half) if h > w else (half, 0)
        vx, vy = rot(vx, vy, r)
        a, b = (x - vx, y - vy), (x + vx, y + vy)
        out.append((f"{ref}.{num}", net, a, b, rad))
    for i, (net, a, b) in enumerate(segments()):
        out.append((f"track#{i}", net, a, b, TRACK_W / 2))
    return out


def check():
    sh = shapes()
    errors = []
    parent = list(range(len(sh)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(sh)):
        for j in range(i + 1, len(sh)):
            n1, net1, a1, b1, r1 = sh[i]
            n2, net2, a2, b2, r2 = sh[j]
            gap = seg_dist(a1, b1, a2, b2) - r1 - r2
            if net1 == net2:
                if gap <= 1e-6:
                    parent[find(i)] = find(j)
            elif n1.split(".")[0] == n2.split(".")[0] and not n1.startswith("track"):
                continue  # 同じ部品内のパッド間隔はライブラリの寸法どおりなので対象外
            elif gap < CLEARANCE - 1e-6:
                errors.append(f"clearance {gap:.3f} mm: {n1} ({net1}) <-> {n2} ({net2})")

    # 同じ番号のパッド（押しボタンの左右など）も、KiCad の DRC と同じく配線でつながっていることを求める
    pads = [k for k, s in enumerate(sh) if not s[0].startswith("track")]

    for net in NETS[1:]:
        roots = {find(k) for k in pads if sh[k][1] == net}
        if len(roots) != 1:
            names = sorted({sh[k][0] for k in pads if sh[k][1] == net})
            errors.append(f"net {net} is split into {len(roots)} islands: {names}")

    x0, y0, x1, y1 = BOARD
    for n, net, a, b, r in sh:
        for (x, y) in (a, b):
            if not (x0 + 1 < x - r and x + r < x1 - 1 and y0 + 1 < y - r and y + r < y1 - 1):
                errors.append(f"{n} is too close to the board edge")
    return errors


if __name__ == "__main__":
    write()
    filled = fill_zones(OUT)
    from pcb2js import convert
    convert(OUT, OUT.with_name(OUT.name + ".js"))   # ビューア用
    errs = check()
    print(f"wrote {OUT.name}: {len(PARTS)} footprints, {len(segments())} segments,"
          f" GND zone {'filled' if filled else 'NOT filled'}")
    if errs:
        print("CHECK FAILED:")
        for e in errs:
            print("  " + e)
        sys.exit(1)
    print(f"check OK: clearance >= {CLEARANCE} mm, all {len(NETS) - 1} nets connected")
