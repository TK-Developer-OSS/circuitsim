# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""KiCad の .kicad_pcb を、ビューア（index.html）が読める JS ファイルに変換する。

  python tools/pcb2js.py [入力.kicad_pcb] [出力.js]

既定: ff_2n7000.kicad_pcb → ff_2n7000.kicad_pcb.js
file:// で開いたページは fetch でローカルファイルを読めないため、
中身を JS の文字列（window.KICAD_PCB）として埋め込んで <script> で読ませる。
KiCad で基板を編集したら、これを実行し直す。
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def convert(src: Path, dst: Path):
    text = src.read_text(encoding="utf-8")
    dst.write_text(
        f"// {src.name} から tools/pcb2js.py で生成。直接編集しないこと\n"
        f"window.KICAD_PCB = {json.dumps(text, ensure_ascii=False)};\n",
        encoding="utf-8", newline="\n")


if __name__ == "__main__":
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "ff_2n7000.kicad_pcb"
    dst = Path(sys.argv[2]) if len(sys.argv) > 2 else src.with_name(src.name + ".js")
    convert(src, dst)
    print(f"wrote {dst.name}")
