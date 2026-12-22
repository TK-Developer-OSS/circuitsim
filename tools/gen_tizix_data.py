# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""tizix の基板（z80_tizix）に載せる中身を、画面が file:// のまま読める JS のファイルにする。

  python tools/gen_tizix_data.py <boot.rom> <sdcard.img>

  boot.rom    tizix のカーネル（arch/z80board/boot.rom、32768 バイト。ROM の 0000h から）
  sdcard.img  SD カードの中身（arch/z80board/sdcard.img、FAT12 の 4 MB）

出力は z80_tizix.data.js（globalThis.TIZIX_DATA = { rom, sd, … }。どちらも gzip して base64 にした文字列）。
画面は DecompressionStream で元に戻す（sim/dev.js の inflate）。
tizix は MIT ライセンス（Copyright (c) 2026 TK-Developer-OSS）。どちらのファイルも、公開されている Docker イメージ tkdevelopeross/tizix に入っている。
"""
import base64
import gzip
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def pack(data):
    return base64.b64encode(gzip.compress(data, 9, mtime=0)).decode("ascii")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    rom, sd = Path(sys.argv[1]).read_bytes(), Path(sys.argv[2]).read_bytes()
    if len(rom) != 32768:
        raise SystemExit(f"boot.rom は 32768 バイトのはずです（{len(rom)} バイト）")
    if len(sd) != 8192 * 512:
        raise SystemExit(f"sdcard.img は 4194304 バイトのはずです（{len(sd)} バイト）")
    out = ROOT / "z80_tizix.data.js"
    lines = [
        "// tizix（MIT License, Copyright (c) 2026 TK-Developer-OSS）のカーネル ROM と SD カードの中身。tools/gen_tizix_data.py が作る",
        "globalThis.TIZIX_DATA = {",
        f"    romSha1: '{hashlib.sha1(rom).hexdigest()}', sdSha1: '{hashlib.sha1(sd).hexdigest()}',",
        f"    rom: '{pack(rom)}',",
        f"    sd: '{pack(sd)}',",
        "};",
        "",
    ]
    out.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    print(f"wrote {out.name}: {out.stat().st_size} bytes (rom {len(rom)}, sd {len(sd)})")
