# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""8088 のボードに載せる中身（ROM と CF カード）を、画面が file:// のまま読める JS のファイルにする。

  python -I tools/gen_i88_data.py <rom.bin> <cf.img> <出力.js> [--name I88_DATA]

  rom.bin  ROM の中身（32768 バイト。F8000h から。FFFF0h = 7FF0h にリセットの飛び先）
  cf.img   CF カードの中身（生のセクタ列。512 バイトの倍数）

出力は window.<名前> = { rom, cf, romSha256, cfSha256, sectors }（rom と cf は gzip して base64 にした文字列。sim/dev.js の inflate で戻す）。
入力は読むだけ。よそから受け取ったファイルは、それ用のフォルダに置いて、ここへはパスで渡す。
"""
import base64
import gzip
import hashlib
import sys
from pathlib import Path


def pack(data):
    return base64.b64encode(gzip.compress(data, 9, mtime=0)).decode("ascii")


if __name__ == "__main__":
    args = sys.argv[1:]
    name = "I88_DATA"
    if "--name" in args:
        k = args.index("--name")
        name = args[k + 1]
        del args[k:k + 2]
    if len(args) != 3:
        raise SystemExit(__doc__)
    rom, cf = Path(args[0]).read_bytes(), Path(args[1]).read_bytes()
    if len(rom) != 32768:
        raise SystemExit(f"ROM は 32768 バイトのはずです（{len(rom)} バイト）")
    if len(cf) % 512:
        raise SystemExit(f"CF カードの中身は 512 バイトの倍数のはずです（{len(cf)} バイト）")
    out = Path(args[2])
    out.write_text("\n".join([
        f"// {Path(args[0]).name} と {Path(args[1]).name} から tools/gen_i88_data.py が作った。直接編集しないこと",
        f"window.{name} = {{",
        f"    romSha256: '{hashlib.sha256(rom).hexdigest()}', cfSha256: '{hashlib.sha256(cf).hexdigest()}', sectors: {len(cf) // 512},",
        f"    rom: '{pack(rom)}',",
        f"    cf: '{pack(cf)}',",
        "};", ""]), encoding="utf-8", newline="\n")
    print(f"wrote {out}: {out.stat().st_size} bytes（ROM {len(rom)}、CF {len(cf) // 512} セクタ）")
