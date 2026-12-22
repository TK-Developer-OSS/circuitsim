# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
# 8088 の 1 命令ずつの試験データ（SingleStepTests/8088 の v2、MIT License）を、ブラウザーが file:// のまま読める形（JS のファイル）に詰め直す。
#   python -I tools/sst_pack.py <v2 のフォルダー> <出力のフォルダー> [--take 1000]
# 入力: v2/00.json.gz 〜 FF.json.gz（F6.0.json.gz のように /reg ごとに分かれたものもある）と metadata.json。入力は読むだけ。
# 出力: <出力>/<名前>.js（1 ファイル = 1 命令コード）と <出力>/index.js（ファイルの一覧）。確認は tools/check_i88_ops.js。
#   各ファイルは window.SST_ADD('<名前>', { n, mask, status, b64 })。b64 = 32 ビット語の並び（下位バイトから）を base64 にしたもの:
#     語 0 = 試験の数 n、語 1〜n = 試験ごとの先頭の位置、そのあとに試験が並ぶ。
#     試験 1 件 = [始めのメモリの数 | 終わりのメモリの数 << 16]、始めのレジスタ 14 語、終わりのレジスタ 14 語（変わらないものも入れる）、
#                 始めのメモリ（番地 << 8 | 値）× 数、終わりのメモリ（変わった所だけ。番地 << 8 | 値）× 数
#     レジスタの並び: ax bx cx dx cs ss ds es sp bp si di ip flags
#   mask = 比べるフラグのビット（文書で「不定」とされているフラグを除いたもの）、status = normal / undocumented / undefined など（metadata.json のまま）
# --take: 1 ファイルから取る件数（先頭から。既定 1000。0 で全部）
import base64
import gzip
import json
import os
import struct
import sys

REGS = ['ax', 'bx', 'cx', 'dx', 'cs', 'ss', 'ds', 'es', 'sp', 'bp', 'si', 'di', 'ip', 'flags']


def pack(tests):
    words = [len(tests)] + [0] * len(tests)
    for i, t in enumerate(tests):
        words[1 + i] = len(words)
        ini, fin = t['initial'], t['final']
        r0 = [ini['regs'][k] for k in REGS]
        r1 = [fin['regs'].get(k, ini['regs'][k]) for k in REGS]
        m0 = [(a << 8) | v for a, v in ini['ram']]
        m1 = [(a << 8) | v for a, v in fin['ram']]
        words += [len(m0) | (len(m1) << 16)] + r0 + r1 + m0 + m1
    return struct.pack(f'<{len(words)}I', *words)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    take = 1000
    if '--take' in sys.argv:
        take = int(sys.argv[sys.argv.index('--take') + 1])
        args.remove(str(take))
    src, dst = args
    os.makedirs(dst, exist_ok=True)
    meta = {}
    mp = os.path.join(src, 'metadata.json')
    if os.path.exists(mp):
        with open(mp, encoding='utf-8') as f:
            meta = json.load(f).get('opcodes', {})
    names = []
    for fn in sorted(os.listdir(src)):
        if not fn.endswith('.json.gz'):
            continue
        name = fn[:-8]
        with gzip.open(os.path.join(src, fn), 'rt', encoding='utf-8') as f:
            tests = json.load(f)
        if take:
            tests = tests[:take]
        # metadata.json: 命令コードごと。/reg で分かれるものは reg の下にある
        op, _, reg = name.partition('.')
        m = meta.get(op, {})
        if reg and 'reg' in m:
            m = m['reg'].get(reg, {})
        info = {'n': len(tests), 'mask': m.get('flags-mask', 0xffff), 'status': m.get('status', '?'),
                'b64': base64.b64encode(pack(tests)).decode('ascii')}
        with open(os.path.join(dst, name + '.js'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(f"window.SST_ADD({json.dumps(name)}, {json.dumps(info)});\n")
        names.append(name)
        print(name, len(tests), info['status'], hex(info['mask']), flush=True)
    with open(os.path.join(dst, 'index.js'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(f"window.SST_INDEX = {json.dumps(names)};\n")
    print(f'{len(names)} files')


if __name__ == '__main__':
    main()
