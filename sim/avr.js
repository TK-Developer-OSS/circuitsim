// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// ATmega328P（Arduino Uno の CPU）の命令と周辺。ここに 1 回だけ書き、高速版（下の createAvr）と精密版（sim/engine.js の種類 14）の両方が同じ WGSL を組み込む。
//   SimAvr.flash(バイト列) → GPU に渡す表。前半 16384 語 = 1 番地 1 語に解読した命令、後半 8192 語 = 元の機械語（LPM 用。1 語に 2 番地）
//   SimAvr.parseHex(文字列) → バイト列（Intel HEX）、SimAvr.asm() = 確認用のプログラムを書く小さな道具、SimAvr.disasm(番地, 機械語, 次の語) → 文
//   SimAvr.SKETCHES = 書き込んでおくプログラム
// 入っているもの: AVRe+ の全命令（SPM は何もしない）、GPIO、外部割り込み（INT0/1、PCINT）、Timer0/1/2（通常、CTC、PWM、割り込み、OC の足）、
//   USART0（送受信と割り込み。ボーレートどおりの時間がかかる）、ADC（足の電圧、内部の 1.1 V と GND）、SPI のマスター（相手なし）、TWI のマスター（相手なし。いつも NACK）、EEPROM、SLEEP
// 入っていないもの: ウォッチドッグ、アナログ比較器、入力キャプチャ、SPI / TWI のスレーブ、USART の同期モード、ブートローダー（電源を入れるとすぐ 0 番地から）、
//   PWM のときの OCR の二重バッファ（書いた値がすぐ効く）、クロックの分周（CLKPR）、ブラウンアウト
// 状態の並び（X から）: 0〜63 = 下の W（周辺の作業用）、64〜2367 = データ空間（0〜1Fh = R0〜R31、20h〜FFh = I/O、100h〜8FFh = SRAM。1 番地 1 語）、
//   2368〜 = コンソールとの輪（FT245RL と同じ並び。sim/dev.js の ftServe がそのまま使える）、6728〜 = EEPROM（1 番地 1 語）、7752〜 = 実行した番地の輪（64 個）
(function (global) {
    'use strict';
    const MEM = 64 + 2304, FT = MEM, EEP = FT + 8 + 256 + 4096, LOG = EEP + 1024, WORDS = LOG + 64, CLOCK = 16e6;
    // 周辺の作業用の語
    const W = { PC: 0, SREG: 1, SP: 2, CYC: 3, FLAG: 4, COUNT: 5, NEXT: 6, CHECK: 7, T: 8 /* タイマー 3 個 × 4: 数、向き、最後に合わせた時刻、OC の出力 */,
        ADCEND: 20, ADCON: 21, TXEND: 22, TXSTAT: 23, TXSHIFT: 24, TXBUF: 25, RXEND: 26, RXBUSY: 27, RXN: 28, RXFIFO: 29, WAIT: 30, PINS: 31, TEMP: 32, SPIEND: 33, SPION: 34,
        TWIEND: 35, OUT: 36, OE: 37, PULL: 38, TWION: 39, EEEND: 40, EXT: 41, STRONG: 42, TXBEGIN: 43, EEON: 44, TWIST: 45, BAD: 46 };
    const PINMASK = 0xff7f3f;       // 28 ピンの足にあるもの: PB0〜5、PC0〜6、PD0〜7

    // ---------------------------------------------------------------- 命令
    // I/O とメモリの読み書きは acc（1 = 読む、2 = 書く、3 / 4 = ビットが 0 / 1 なら飛び越す、5 / 6 = ビットを立てる / 下ろす）、ad（番地）、vv（値）に頼むだけで、
    // 実際に動かすのは access() の 1 か所。GPU のコンパイラは関数を呼んだ所に全部展開するので、命令ごとに I/O を呼ぶと、組み立てが何分もかかる
    // [名前, クロック, 中身]。中身の $a と $b は解読した引数、$n は次の命令の番地。R[…] = レジスタ、S = SREG。pc に書くと飛ぶ
    const INS = [
        ['ILL', 1, 'mset(46u, pc); pc = pc - 1u; cyc += 15u;'],             // 知らない命令: そこで止まる
        ['NOP', 1, ''],
        ['MOVW', 1, 'let v0 = R[$b]; let v1 = R[$b + 1u]; R[$a] = v0; R[$a + 1u] = v1;'],
        ['MOV', 1, 'let v = R[$b]; R[$a] = v;'],
        ['LDI', 1, 'R[$a] = $b;'],
        ['ADD', 1, 'let x = R[$a]; let y = R[$b]; let r = (x + y) & 255u; S = fAdd(S, x, y, r); R[$a] = r;'],
        ['ADC', 1, 'let x = R[$a]; let y = R[$b]; let r = (x + y + (S & 1u)) & 255u; S = fAdd(S, x, y, r); R[$a] = r;'],
        ['SUB', 1, 'let x = R[$a]; let y = R[$b]; let r = (x - y) & 255u; S = fSub(S, x, y, r, 2u); R[$a] = r;'],
        ['SBC', 1, 'let x = R[$a]; let y = R[$b]; let r = (x - y - (S & 1u)) & 255u; S = fSub(S, x, y, r, S & 2u); R[$a] = r;'],
        ['CP', 1, 'let x = R[$a]; let y = R[$b]; S = fSub(S, x, y, (x - y) & 255u, 2u);'],
        ['CPC', 1, 'let x = R[$a]; let y = R[$b]; S = fSub(S, x, y, (x - y - (S & 1u)) & 255u, S & 2u);'],
        ['SUBI', 1, 'let x = R[$a]; let r = (x - $b) & 255u; S = fSub(S, x, $b, r, 2u); R[$a] = r;'],
        ['SBCI', 1, 'let x = R[$a]; let r = (x - $b - (S & 1u)) & 255u; S = fSub(S, x, $b, r, S & 2u); R[$a] = r;'],
        ['CPI', 1, 'let x = R[$a]; S = fSub(S, x, $b, (x - $b) & 255u, 2u);'],
        ['AND', 1, 'let x = R[$a]; let r = x & R[$b]; S = fLog(S, r); R[$a] = r;'],
        ['EOR', 1, 'let x = R[$a]; let r = x ^ R[$b]; S = fLog(S, r); R[$a] = r;'],
        ['OR', 1, 'let x = R[$a]; let r = x | R[$b]; S = fLog(S, r); R[$a] = r;'],
        ['ANDI', 1, 'let x = R[$a]; let r = x & $b; S = fLog(S, r); R[$a] = r;'],
        ['ORI', 1, 'let x = R[$a]; let r = x | $b; S = fLog(S, r); R[$a] = r;'],
        ['COM', 1, 'let r = R[$a] ^ 255u; S = fLog(S, r) | 1u; R[$a] = r;'],
        ['NEG', 1, 'let x = R[$a]; let r = (0u - x) & 255u; S = fSub(S, 0u, x, r, 2u); R[$a] = r;'],
        ['SWAP', 1, 'let x = R[$a]; R[$a] = ((x << 4u) | (x >> 4u)) & 255u;'],
        ['INC', 1, 'let r = (R[$a] + 1u) & 255u; S = fNzv(S, r, u32(r == 128u)); R[$a] = r;'],
        ['DEC', 1, 'let r = (R[$a] - 1u) & 255u; S = fNzv(S, r, u32(r == 127u)); R[$a] = r;'],
        ['ASR', 1, 'let x = R[$a]; let r = (x >> 1u) | (x & 128u); S = fShr(S, r, x & 1u); R[$a] = r;'],
        ['LSR', 1, 'let x = R[$a]; let r = x >> 1u; S = fShr(S, r, x & 1u); R[$a] = r;'],
        ['ROR', 1, 'let x = R[$a]; let r = (x >> 1u) | ((S & 1u) << 7u); S = fShr(S, r, x & 1u); R[$a] = r;'],
        ['ADIW', 2, 'let x = R[$a] | (R[$a + 1u] << 8u); let r = (x + $b) & 65535u; S = fWord(S, r, (~x & r) >> 15u, (~r & x) >> 15u); R[$a] = r & 255u; R[$a + 1u] = r >> 8u;'],
        ['SBIW', 2, 'let x = R[$a] | (R[$a + 1u] << 8u); let r = (x - $b) & 65535u; S = fWord(S, r, (x & ~r) >> 15u, (r & ~x) >> 15u); R[$a] = r & 255u; R[$a + 1u] = r >> 8u;'],
        ['MUL', 2, 'let r = R[$a] * R[$b]; S = fMul(S, r, r >> 15u); R[0u] = r & 255u; R[1u] = (r >> 8u) & 255u;'],
        ['MULS', 2, 'let r = u32(sx(R[$a]) * sx(R[$b])) & 65535u; S = fMul(S, r, r >> 15u); R[0u] = r & 255u; R[1u] = r >> 8u;'],
        ['MULSU', 2, 'let r = u32(sx(R[$a]) * i32(R[$b])) & 65535u; S = fMul(S, r, r >> 15u); R[0u] = r & 255u; R[1u] = r >> 8u;'],
        ['FMUL', 2, 'let r = R[$a] * R[$b]; let f = (r << 1u) & 65535u; S = fMul(S, f, r >> 15u); R[0u] = f & 255u; R[1u] = f >> 8u;'],
        ['FMULS', 2, 'let r = u32(sx(R[$a]) * sx(R[$b])) & 65535u; let f = (r << 1u) & 65535u; S = fMul(S, f, r >> 15u); R[0u] = f & 255u; R[1u] = f >> 8u;'],
        ['FMULSU', 2, 'let r = u32(sx(R[$a]) * i32(R[$b])) & 65535u; let f = (r << 1u) & 65535u; S = fMul(S, f, r >> 15u); R[0u] = f & 255u; R[1u] = f >> 8u;'],
        ['BSET', 1, 'if ($a == 7u) { ion(); } S |= 1u << $a;'],          // SEI のあとの 1 命令は、割り込みを受け付けない
        ['BCLR', 1, 'S &= ~(1u << $a);'],
        ['BST', 1, 'S = (S & ~64u) | (((R[$a] >> $b) & 1u) << 6u);'],
        ['BLD', 1, 'let x = R[$a]; R[$a] = (x & ~(1u << $b)) | (((S >> 6u) & 1u) << $b);'],
        ['BRBS', 1, 'if (((S >> $a) & 1u) == 1u) { pc = $b; cyc += 1u; }'],
        ['BRBC', 1, 'if (((S >> $a) & 1u) == 0u) { pc = $b; cyc += 1u; }'],
        ['CPSE', 1, 'if (R[$a] == R[$b & 31u]) { pc = $n + ($b >> 8u); cyc += $b >> 8u; }'],               // 飛び越し: b の上位 = 次の命令の語数
        ['SBRC', 1, 'if (((R[$a] >> ($b & 7u)) & 1u) == 0u) { pc = $n + ($b >> 8u); cyc += $b >> 8u; }'],
        ['SBRS', 1, 'if (((R[$a] >> ($b & 7u)) & 1u) == 1u) { pc = $n + ($b >> 8u); cyc += $b >> 8u; }'],
        ['SBIC', 1, 'acc = 3u; ad = $a; vv = $b;'],
        ['SBIS', 1, 'acc = 4u; ad = $a; vv = $b;'],
        ['RJMP', 2, 'pc = $b;'],
        ['JMP', 3, 'pc = $b;'],
        ['IJMP', 2, 'pc = (R[30u] | (R[31u] << 8u)) & 16383u;'],
        ['RCALL', 3, 'push($n & 255u); push($n >> 8u); pc = $b;'],
        ['CALL', 4, 'push($n & 255u); push($n >> 8u); pc = $b;'],
        ['ICALL', 3, 'push($n & 255u); push($n >> 8u); pc = (R[30u] | (R[31u] << 8u)) & 16383u;'],
        ['RET', 4, 'let h = pop(); let l = pop(); pc = ((h << 8u) | l) & 16383u;'],
        ['RETI', 4, 'let h = pop(); let l = pop(); pc = ((h << 8u) | l) & 16383u; ion(); S |= 128u;'],
        ['PUSH', 2, 'push(R[$a]);'],
        ['POP', 2, 'let v = pop(); R[$a] = v;'],
        ['IN', 1, 'acc = 1u; ad = $b; vv = $a;'],
        ['OUT', 1, 'acc = 2u; ad = $b; vv = R[$a];'],
        ['SBI', 2, 'acc = 5u; ad = $a; vv = $b;'],
        ['CBI', 2, 'acc = 6u; ad = $a; vv = $b;'],
        ['LDS', 2, 'acc = 1u; ad = $b; vv = $a;'],
        ['STS', 2, 'acc = 2u; ad = $b; vv = R[$a];'],
        // 間接の読み書き。b = レジスタの組の番号（26 X、28 Y、30 Z） | 変位 << 8 | 後で足す << 14 | 先に引く << 15
        ['LD', 2, 'let p = $b & 31u; var q = R[p] | (R[p + 1u] << 8u); if ($b >= 32768u) { q = (q - 1u) & 65535u; } acc = 1u; ad = (q + (($b >> 8u) & 63u)) & 65535u; vv = $a; if (($b & 16384u) != 0u) { q = (q + 1u) & 65535u; } if ($b >= 16384u) { R[p] = q & 255u; R[p + 1u] = q >> 8u; }'],
        ['ST', 2, 'let p = $b & 31u; var q = R[p] | (R[p + 1u] << 8u); if ($b >= 32768u) { q = (q - 1u) & 65535u; } acc = 2u; ad = (q + (($b >> 8u) & 63u)) & 65535u; vv = R[$a]; if (($b & 16384u) != 0u) { q = (q + 1u) & 65535u; } if ($b >= 16384u) { R[p] = q & 255u; R[p + 1u] = q >> 8u; }'],
        ['LPM', 3, 'let z = R[30u] | (R[31u] << 8u); let v = lpm(z); if ($b == 1u) { let q = (z + 1u) & 65535u; R[30u] = q & 255u; R[31u] = q >> 8u; } R[$a] = v;'],
        ['SLEEP', 1, 'if ((R[83u] & 1u) == 1u) { slp = 1u; chk = 1u; }'],            // SMCR の SE が立っているときだけ眠る
    ];
    const ID = Object.fromEntries(INS.map(([n], i) => [n, i]));

    // 機械語 1 語（と次の語）を解読する。返り値 { n, a, b, len }
    const isLong = (w) => (w & 0xfe0f) === 0x9000 || (w & 0xfe0f) === 0x9200 || (w & 0xfe0c) === 0x940c;
    function decode(pc, w, w2 = 0) {
        const d5 = (w >> 4) & 31, r5 = (w & 15) | ((w >> 5) & 16), d4 = 16 + ((w >> 4) & 15), k8 = (w & 15) | ((w >> 4) & 0xf0), io6 = (w & 15) | ((w >> 5) & 48), wrap = (x) => x & 0x3fff;
        const skip = (r) => r | ((isLong(w2) ? 2 : 1) << 8), I = (n, a = 0, b = 0, len = 1) => ({ n, a, b, len });
        if (w === 0) return I('NOP');
        switch (w >> 12) {
            case 0:
                if ((w & 0xff00) === 0x0100) return I('MOVW', ((w >> 4) & 15) * 2, (w & 15) * 2);
                if ((w & 0xff00) === 0x0200) return I('MULS', d4, 16 + (w & 15));
                if ((w & 0xff00) === 0x0300) return I([['MULSU', 'FMUL'], ['FMULS', 'FMULSU']][(w >> 7) & 1][(w >> 3) & 1], 16 + ((w >> 4) & 7), 16 + (w & 7));
                return I(['ILL', 'CPC', 'SBC', 'ADD'][(w >> 10) & 3], d5, r5);
            case 1: { const n = ['CPSE', 'CP', 'SUB', 'ADC'][(w >> 10) & 3]; return I(n, d5, n === 'CPSE' ? skip(r5) : r5); }
            case 2: return I(['AND', 'EOR', 'OR', 'MOV'][(w >> 10) & 3], d5, r5);
            case 3: return I('CPI', d4, k8);
            case 4: return I('SBCI', d4, k8);
            case 5: return I('SUBI', d4, k8);
            case 6: return I('ORI', d4, k8);
            case 7: return I('ANDI', d4, k8);
            case 8: case 10: { const q = (w & 7) | ((w >> 7) & 0x18) | ((w >> 8) & 0x20); return I(w & 0x200 ? 'ST' : 'LD', d5, (w & 8 ? 28 : 30) | (q << 8)); }
            case 9: {
                const lo = w & 15;
                if ((w & 0xfc00) === 0x9000) {      // 読み書き、PUSH / POP
                    const st = !!(w & 0x200);
                    if (lo === 0) return I(st ? 'STS' : 'LDS', d5, w2, 2);
                    if (lo === 15) return I(st ? 'PUSH' : 'POP', d5);
                    const ptr = { 1: 30 | 16384, 2: 30 | 32768, 9: 28 | 16384, 10: 28 | 32768, 12: 26, 13: 26 | 16384, 14: 26 | 32768 }[lo];
                    if (ptr !== undefined) return I(st ? 'ST' : 'LD', d5, ptr);
                    if (!st && (lo === 4 || lo === 5)) return I('LPM', d5, lo & 1);
                    return I('ILL');
                }
                if ((w & 0xfe00) === 0x9400) {
                    if ((w & 0xff0f) === 0x9408) return I(w & 0x80 ? 'BCLR' : 'BSET', (w >> 4) & 7);
                    if (w === 0x9409) return I('IJMP');
                    if (w === 0x9508) return I('RET');
                    if (w === 0x9509) return I('ICALL');
                    if (w === 0x9518) return I('RETI');
                    if (w === 0x9588) return I('SLEEP');
                    if (w === 0x95c8) return I('LPM', 0, 0);
                    if (w === 0x9598 || w === 0x95a8 || w === 0x95e8) return I('NOP');      // BREAK、WDR、SPM
                    if ((lo & 12) === 12) return I(lo & 2 ? 'CALL' : 'JMP', 0, wrap(w2), 2);
                    const n = { 0: 'COM', 1: 'NEG', 2: 'SWAP', 3: 'INC', 5: 'ASR', 6: 'LSR', 7: 'ROR', 10: 'DEC' }[lo];
                    return n ? I(n, d5) : I('ILL');
                }
                if ((w & 0xfe00) === 0x9600) return I(w & 0x100 ? 'SBIW' : 'ADIW', 24 + ((w >> 4) & 3) * 2, (w & 15) | ((w >> 2) & 48));
                if ((w & 0xfc00) === 0x9800) { const n = ['CBI', 'SBIC', 'SBI', 'SBIS'][(w >> 8) & 3]; return I(n, 32 + ((w >> 3) & 31), /^SBI[CS]$/.test(n) ? skip(w & 7) : w & 7); }
                return I('MUL', d5, r5);
            }
            case 11: return I(w & 0x800 ? 'OUT' : 'IN', d5, 32 + io6);
            case 12: return I('RJMP', 0, wrap(pc + 1 + (((w & 0xfff) << 20) >> 20)));
            case 13: return I('RCALL', 0, wrap(pc + 1 + (((w & 0xfff) << 20) >> 20)));
            case 14: return I('LDI', d4, k8);
            default: {
                if (!(w & 0x800)) return I(w & 0x400 ? 'BRBC' : 'BRBS', w & 7, wrap(pc + 1 + (((w >> 3) & 127) << 25 >> 25)));
                if (w & 8) return I('ILL');
                return I(['BLD', 'BST', 'SBRC', 'SBRS'][(w >> 9) & 3], d5, w & 0x400 ? skip(w & 7) : w & 7);
            }
        }
    }
    // 解読した語 = b | a << 16 | 種類 << 22（7 ビット） | 語数が 2 なら bit 31
    function flash(bytes) {
        const t = new Uint32Array(16384 + 8192), w = (i) => (i * 2 + 1 < bytes.length ? bytes[2 * i] | (bytes[2 * i + 1] << 8) : 0xffff);
        for (let i = 0; i < 16384; i++) {
            const d = decode(i, w(i), w(i + 1));
            t[i] = (d.b | (d.a << 16) | (ID[d.n] << 22) | ((d.len - 1) << 31)) >>> 0;
            t[16384 + (i >> 1)] |= w(i) << (16 * (i & 1));
        }
        return t;
    }
    function parseHex(text) {
        const out = new Uint8Array(32768).fill(0xff); let top = 0, base = 0;
        for (const line of text.split(/\r?\n/)) {
            const s = line.trim();
            if (!s) continue;
            if (!/^:([0-9a-f]{2}){5,}$/i.test(s)) throw new Error('Intel HEX の形ではない行があります');
            const b = s.slice(1).match(/../g).map(x => parseInt(x, 16));
            if (b.reduce((t, x) => t + x, 0) & 255) throw new Error('チェックサムが合わない行があります');
            if (b.length !== b[0] + 5) throw new Error('長さの合わない行があります');
            const at = base + b[1] * 256 + b[2];
            if (b[3] === 1) break;
            if (b[3] === 2) base = (b[4] * 256 + b[5]) * 16; else if (b[3] === 4) base = (b[4] * 256 + b[5]) * 65536;
            else if (b[3] === 0) { if (at + b[0] > 32768) throw new Error('ATmega328P の 32 KB に入りません'); out.set(b.slice(4, 4 + b[0]), at); top = Math.max(top, at + b[0]); }
        }
        if (!top) throw new Error('プログラムが入っていません');
        return out.slice(0, top);
    }

    // ---------------------------------------------------------------- 逆アセンブル（実行ログ用）
    const hx = (v, n = 2) => v.toString(16).toUpperCase().padStart(n, '0');
    const FLAGS = 'CZNVSHTI';
    function disasm(pc, w, w2) {
        const d = decode(pc, w, w2), R = (k) => `r${k}`, io = `0x${hx((/^(IN|OUT)$/.test(d.n) ? d.b : d.a) - 32)}`, name = d.n.toLowerCase(), to = `0x${hx(d.b * 2, 4)}`;
        const ptr = (b) => { const p = { 26: 'X', 28: 'Y', 30: 'Z' }[b & 31], q = (b >> 8) & 63; return b & 32768 ? `-${p}` : b & 16384 ? `${p}+` : q ? `${p}+${q}` : p; };
        const text = /^(NOP|IJMP|ICALL|RET|RETI|SLEEP|ILL)$/.test(d.n) ? (d.n === 'ILL' ? `.word 0x${hx(w, 4)}` : name)
            : /^(RJMP|JMP|RCALL|CALL)$/.test(d.n) ? `${name} ${to}` : /^BRB/.test(d.n) ? `${name} ${d.a}, ${to}` : /^BSET$/.test(d.n) ? `se${FLAGS[d.a].toLowerCase()}` : /^BCLR$/.test(d.n) ? `cl${FLAGS[d.a].toLowerCase()}`
            : /^(LDI|CPI|SUBI|SBCI|ORI|ANDI|ADIW|SBIW)$/.test(d.n) ? `${name} ${R(d.a)}, 0x${hx(d.b)}` : /^(COM|NEG|SWAP|INC|DEC|ASR|LSR|ROR|PUSH|POP)$/.test(d.n) ? `${name} ${R(d.a)}`
            : /^(SBI|CBI|SBIC|SBIS)$/.test(d.n) ? `${name} ${io}, ${d.b & 7}` : d.n === 'IN' ? `in ${R(d.a)}, ${io}` : d.n === 'OUT' ? `out ${io}, ${R(d.a)}`
            : d.n === 'LDS' ? `lds ${R(d.a)}, 0x${hx(d.b, 4)}` : d.n === 'STS' ? `sts 0x${hx(d.b, 4)}, ${R(d.a)}` : d.n === 'LD' ? `ld ${R(d.a)}, ${ptr(d.b)}` : d.n === 'ST' ? `st ${ptr(d.b)}, ${R(d.a)}`
            : d.n === 'LPM' ? `lpm ${R(d.a)}, Z${d.b ? '+' : ''}` : /^(BST|BLD|SBRC|SBRS)$/.test(d.n) ? `${name} ${R(d.a)}, ${d.b & 7}` : `${name} ${R(d.a)}, ${R(d.b & 31)}`;
        return { len: d.len, text };
    }

    // ---------------------------------------------------------------- WGSL
    // R[式] の読み書きを dr / dw に置き換える
    function regs(src) {
        let out = '', i = 0;
        for (;;) {
            const k = src.indexOf('R[', i);
            if (k < 0) return out + src.slice(i);
            out += src.slice(i, k);
            const j = src.indexOf(']', k), idx = src.slice(k + 2, j), m = /^ = /.exec(src.slice(j + 1));
            if (m) { const e = src.indexOf(';', j); out += `dw(${idx}, ${regs(src.slice(j + 4, e))})`; i = e; } else { out += `dr(${idx})`; i = j + 1; }
        }
    }
    // 名前には av_ を付ける（Z80 や 8088 の定義と同じシェーダーに入ってもぶつからないように）
    const NAMES = ['mget', 'mset', 'dr', 'dw', 'mr', 'mw', 'ior', 'iow', 'iobit', 'push', 'pop', 'lpm', 'fAdd', 'fSub', 'fLog', 'fNzv', 'fShr', 'fWord', 'fMul', 'sx', 'pc', 'S', 'cyc', 'chk', 'hold', 'slp', 'sp', 'nxt',
        'tcfg', 'tsync', 'sched', 'pins', 'service', 'irq', 'step', 'acc', 'ad', 'vv', 'pz', 'access', 'post', 'tmask', 'tsyncM', 'load', 'save', 'boot', 'LUTAT', 'BX', 'TC', 'frame', 'exec', 'ocr', 'psh', 'TB', 'TIFRA', 'adcVal', 'sget', 'sset', 'ocEvent', 'ocPins', 'due', 'ion', 'tq', 'cnt', 'itp', 'blk'];
    const prefix = (src) => src.replace(new RegExp(`(?<![\\w.])(${NAMES.join('|')})(?!\\w)`, 'g'), 'av_$1');

    // live = 精密版（タイマーを命令ごとに合わせて、OC の足をその都度動かす）。mem = 作業用とデータ空間の読み書きの式、st = 輪・EEPROM・記録の読み書き、fetch = 命令の表、adc = ADC の値の式
    const wgsl = ({ live, mget, mset, sget, sset, table, adc }) => prefix(/* wgsl */ `
var<private> BX: u32;                       // この IC の状態の位置
var<private> LUTAT: u32;                    // 命令の表の位置
var<private> pc: u32;
var<private> S: u32;
var<private> sp: u32;
var<private> cyc: u32;                      // クロックの通し番号（2^32 で一周する。比べるのは差だけ）
var<private> nxt: u32;                      // 次に周辺の面倒を見る時刻
var<private> chk: u32;                      // すぐに面倒を見る（割り込みの許可が変わった、など）
var<private> hold: u32;                     // 次の 1 命令は割り込みを受け付けない
var<private> slp: u32;
var<private> acc: u32;
var<private> ad: u32;
var<private> vv: u32;
var<private> pz: u32;                       // 足を決め直す
fn mget(i: u32) -> u32 { return ${mget('i')}; }
fn mset(i: u32, v: u32) { ${mset('i', 'v')} }
fn sget(i: u32) -> u32 { return ${sget('i')}; }
fn sset(i: u32, v: u32) { ${sset('i', 'v')} }
fn dr(a: u32) -> u32 { return mget(64u + a); }
fn dw(a: u32, v: u32) { mset(64u + a, v); }
fn sx(v: u32) -> i32 { return i32(v << 24u) >> 24u; }
// フラグ: bit 0 C、1 Z、2 N、3 V、4 S、5 H、6 T、7 I
fn fNzv(s: u32, r: u32, v: u32) -> u32 { let n = r >> 7u; return (s & 0xe1u) | (u32(r == 0u) << 1u) | (n << 2u) | (v << 3u) | ((n ^ v) << 4u); }
fn fLog(s: u32, r: u32) -> u32 { return fNzv(s, r, 0u); }
fn fShr(s: u32, r: u32, c: u32) -> u32 { let n = r >> 7u; return (fNzv(s, r, n ^ c) & 0xfeu) | c; }
fn fAdd(s: u32, x: u32, y: u32, r: u32) -> u32 {
    let c = (x & y) | (y & ~r) | (~r & x); let v = (((x & y & ~r) | (~x & ~y & r)) >> 7u) & 1u;
    return (fNzv(s, r, v) & 0xdeu) | ((c >> 7u) & 1u) | (((c >> 3u) & 1u) << 5u);
}
fn fSub(s: u32, x: u32, y: u32, r: u32, z: u32) -> u32 {      // z = Z を立ててよいか（2）、前の Z を引き継ぐか（SBC、CPC、SBCI）
    let c = (~x & y) | (y & r) | (r & ~x); let v = (((x & ~y & ~r) | (~x & y & r)) >> 7u) & 1u;
    let f = (fNzv(s, r, v) & 0xdeu) | ((c >> 7u) & 1u) | (((c >> 3u) & 1u) << 5u);
    return f & (0xfdu | z);
}
fn fWord(s: u32, r: u32, v1: u32, c1: u32) -> u32 { let v = v1 & 1u; let n = r >> 15u; return (s & 0xe0u) | (c1 & 1u) | (u32(r == 0u) << 1u) | (n << 2u) | (v << 3u) | ((n ^ v) << 4u); }
fn fMul(s: u32, r: u32, c: u32) -> u32 { return (s & 0xfcu) | (c & 1u) | (u32((r & 65535u) == 0u) << 1u); }
fn lpm(z: u32) -> u32 { return (${table('16384u + ((z & 32767u) >> 2u)')} >> (8u * (z & 3u))) & 255u; }
fn due(t: u32) -> bool { return i32(cyc - t) >= 0; }

// ---- タイマー。n = 0、1、2。作業用の語 8 + 4n: 数、向き（1 = 下り）、最後に合わせた時刻、OC の出力（bit 0 = A、1 = B）
// レジスタの始まり: TCCRnA = 44h、80h、B0h（B が +1）。TIFR = 35h + n、TIMSK = 6Eh + n
struct TC { top: u32, mx: u32, dual: u32, pwm: u32, a: u32, b: u32, com: u32, sh: u32 }      // sh = 分周のシフト（止まっていれば 99）
fn psh(n: u32, cs: u32) -> u32 {
    if (n == 2u) { return array<u32, 8>(99u, 0u, 3u, 5u, 6u, 7u, 8u, 10u)[cs]; }
    return array<u32, 8>(99u, 0u, 3u, 6u, 8u, 10u, 99u, 99u)[cs];
}
fn TB(n: u32) -> u32 { return array<u32, 3>(0x44u, 0x80u, 0xb0u)[n]; }
fn tcfg(n: u32) -> TC {
    let ra = dr(TB(n)); let rb = dr(TB(n) + 1u);
    var c = TC(255u, 255u, 0u, 0u, 0u, 0u, ra >> 4u, psh(n, rb & 7u));
    if (n == 1u) {
        c.mx = 65535u; c.a = dr(0x88u) | (dr(0x89u) << 8u); c.b = dr(0x8au) | (dr(0x8bu) << 8u);
        let icr = dr(0x86u) | (dr(0x87u) << 8u);
        let m = (ra & 3u) | ((rb >> 1u) & 12u);
        c.top = 65535u;
        if (m != 0u && m != 13u) {
            if (m < 4u) { c.top = (256u << (m - 1u)) - 1u; } else if (m == 4u) { c.top = c.a; } else if (m < 8u) { c.top = (256u << (m - 5u)) - 1u; } else { c.top = select(icr, c.a, (m & 1u) == 1u); }
            c.dual = u32(m < 4u || (m >= 8u && m < 12u)); c.pwm = u32(m != 4u && m != 12u);
        }
        if (c.dual == 0u && m == 0u) { c.pwm = 0u; }
    } else {
        c.a = dr(TB(n) + 3u); c.b = dr(TB(n) + 4u);
        let m = (ra & 3u) | ((rb >> 1u) & 4u);
        c.dual = m & 1u & u32((m & 3u) == 1u); c.pwm = m & 1u;
        if (m == 2u || m == 5u || m == 7u) { c.top = c.a; }
    }
    return c;
}
// OC の出力を動かす。ev: 0 = 一致（上り）、1 = 一致（下り）、2 = 0 へ戻った（片側の PWM）
fn ocEvent(oc: u32, ch: u32, com: u32, ev: u32, pwm: u32, atTop: bool) -> u32 {
    if (com == 0u) { return oc; }
    let bit = 1u << ch;
    if (pwm == 0u || com == 1u) {
        if (ev == 2u || (pwm == 1u && ch == 1u)) { return oc; }
        if (com == 1u) { return oc ^ bit; }
        return select(oc & ~bit, oc | bit, com == 3u);
    }
    if (ev == 0u && atTop) { return oc; }                   // いちばん上での一致は、出力を変えない（ずっと High / Low になる）
    let hi = (ev != 0u) != (com == 3u);
    return select(oc & ~bit, oc | bit, hi);
}
// 近道: 語 48 + n = 次の出来事（一致、一周）の時刻、51 + n = 分周のシフト + 1（0 = 近道は使えない）。それまでは数が増えるだけなので、足し算で済む
fn tq(n: u32) -> bool {
    let v = mget(51u + n);
    if (v == 0u || i32(cyc - mget(48u + n)) >= 0) { return false; }
    let q = 8u + 4u * n; let sh = v - 1u;
    mset(q, mget(q) + (((cyc >> sh) - (mget(q + 2u) >> sh)) & (0xffffffffu >> sh)));
    mset(q + 2u, cyc);
    return true;
}
// タイマー n を今の時刻に合わせる。通り過ぎた一致と一周で、フラグと OC の出力を動かす
fn tsync(n: u32) {
    if (tq(n)) { return; }
    let c = tcfg(n);
    let q = 8u + 4u * n;
    let last = mget(q + 2u);
    mset(q + 2u, cyc);
    mset(51u + n, 0u);
    if (c.sh > 31u) { return; }
    var k = ((cyc >> c.sh) - (last >> c.sh)) & (0xffffffffu >> c.sh);
    if (k == 0u) { return; }
    var t = mget(q); var dir = mget(q + 1u); var oc = mget(q + 3u); var fl = 0u;
    let ca = c.com >> 2u; let cb = c.com & 3u;
    let top = select(c.top, max(c.top, 1u), c.dual == 1u);
    let per = select(top + 1u, 2u * top, c.dual == 1u);
    if (k >= 3u * per && t <= top) { k = 2u * per + k % per; }
    for (var g = 0u; g < 40u; g++) {
        if (c.dual == 0u) {
            let lim = select(c.mx, top, t <= top);
            let dW = lim - t + 1u;
            let dA = select(0x7fffffffu, c.a - t, c.a > t && c.a <= lim);
            let dB = select(0x7fffffffu, c.b - t, c.b > t && c.b <= lim);
            let d = min(dW, min(dA, dB));
            if (k < d) { t += k; mset(48u + n, ((cyc >> c.sh) + (d - k)) << c.sh); mset(51u + n, c.sh + 1u); break; }
            k -= d;
            if (d == dW) {
                t = 0u;
                if (c.pwm == 1u || lim == c.mx) { fl |= 1u; }
                if (c.pwm == 1u) { oc = ocEvent(oc, 0u, ca, 2u, 1u, false); oc = ocEvent(oc, 1u, cb, 2u, 1u, false); }
                if (c.a == 0u) { fl |= 2u; oc = ocEvent(oc, 0u, ca, 0u, c.pwm, top == 0u); }
                if (c.b == 0u) { fl |= 4u; oc = ocEvent(oc, 1u, cb, 0u, c.pwm, top == 0u); }
            } else {
                t += d;
                if (t == c.a) { fl |= 2u; oc = ocEvent(oc, 0u, ca, 0u, c.pwm, t == top); }
                if (t == c.b) { fl |= 4u; oc = ocEvent(oc, 1u, cb, 0u, c.pwm, t == top); }
            }
        } else {
            if (t > top) { t = top; }
            if (dir == 0u && t >= top) { dir = 1u; }
            if (dir == 1u && t == 0u) { dir = 0u; }
            let dE = select(top - t, t, dir == 1u);
            let dA = select(0x7fffffffu, select(c.a - t, t - c.a, dir == 1u), select(c.a > t && c.a <= top, c.a < t, dir == 1u));
            let dB = select(0x7fffffffu, select(c.b - t, t - c.b, dir == 1u), select(c.b > t && c.b <= top, c.b < t, dir == 1u));
            let d = min(dE, min(dA, dB));
            if (k < d) { t = select(t + k, t - k, dir == 1u); break; }
            k -= d;
            t = select(t + d, t - d, dir == 1u);
            if (t == c.a) { fl |= 2u; oc = ocEvent(oc, 0u, ca, dir, 1u, t == top); }
            if (t == c.b) { fl |= 4u; oc = ocEvent(oc, 1u, cb, dir, 1u, t == top); }
            // OCR が 0 ならずっと Low、TOP ならずっと High（反転なしのとき）。上の端で決め直す
            if (t == top) { if (c.a == top && ca >= 2u) { oc = select(oc & ~1u, oc | 1u, ca == 2u); } if (c.b == top && cb >= 2u) { oc = select(oc & ~2u, oc | 2u, cb == 2u); } }
            if (t == 0u) { fl |= 1u; if (c.a == 0u && ca >= 2u) { oc = select(oc | 1u, oc & ~1u, ca == 2u); } if (c.b == 0u && cb >= 2u) { oc = select(oc | 2u, oc & ~2u, cb == 2u); } }
        }
    }
    mset(q, t); mset(q + 1u, dir); mset(q + 3u, oc);
    if (fl != 0u) { dw(0x35u + n, dr(0x35u + n) | fl); }
}
fn tsyncM(m0: u32) { var m = m0; loop { if (m == 0u) { break; } let n = firstTrailingBit(m); m &= m - 1u; tsync(n); } }
fn tmask() -> u32 { return u32((dr(0x45u) & 7u) != 0u) | (u32((dr(0x81u) & 7u) != 0u) << 1u) | (u32((dr(0xb1u) & 7u) != 0u) << 2u); }      // 動いているタイマー
fn frame() -> u32 {                         // UART の 1 フレームのクロック数
    let c = dr(0xc2u);
    let bits = 7u + ((c >> 1u) & 3u) + ((c >> 3u) & 1u) + u32((c & 0x20u) != 0u);      // スタート + データ 5〜8 + ストップ + パリティ
    return bits * ((dr(0xc4u) | ((dr(0xc5u) & 15u) << 8u)) + 1u) * select(16u, 8u, (dr(0xc0u) & 2u) != 0u);
}
// 次に面倒を見る時刻を決める: 割り込みを許したタイマーの、次の一致か折り返し。UART・ADC・SPI・TWI・EEPROM の終わり
fn sched() {
    var best = 0x04000000u;                 // 長くても 約 4 秒ごと（時刻が一周しても迷わない）
    var tm = tmask();
    loop {
        if (tm == 0u) { break; }
        let n = firstTrailingBit(tm); tm &= tm - 1u;
        let en = dr(0x6eu + n) & 7u;
        if (en == 0u) { continue; }
        let c = tcfg(n);
        if (c.sh > 31u) { continue; }
        let q = 8u + 4u * n; let t = mget(q);
        let down = c.dual == 1u && (mget(q + 1u) == 1u || t >= c.top) && t != 0u;
        let lim = select(c.mx, c.top, t <= c.top);
        var d = select(select(lim - t + 1u, max(lim - t, 1u), c.dual == 1u), t, down);
        if ((en & 2u) != 0u) { if (!down && c.a > t) { d = min(d, c.a - t); } if (down && c.a < t) { d = min(d, t - c.a); } }
        if ((en & 4u) != 0u) { if (!down && c.b > t) { d = min(d, c.b - t); } if (down && c.b < t) { d = min(d, t - c.b); } }
        let last = mget(q + 2u);
        let at = (((last >> c.sh) + d) << c.sh) - cyc;
        best = min(best, select(at, 0u, i32(at) < 0));
    }
    if ((mget(23u) & 1u) != 0u) { best = min(best, u32(max(0, i32(mget(22u) - cyc)))); }
    if (mget(27u) != 0u) { best = min(best, u32(max(0, i32(mget(26u) - cyc)))); }
    if (mget(21u) != 0u) { best = min(best, u32(max(0, i32(mget(20u) - cyc)))); }
    if (mget(34u) != 0u) { best = min(best, u32(max(0, i32(mget(33u) - cyc)))); }
    if (mget(39u) != 0u) { best = min(best, u32(max(0, i32(mget(35u) - cyc)))); }
    if (mget(44u) != 0u) { best = min(best, u32(max(0, i32(mget(40u) - cyc)))); }
    nxt = cyc + best;
}
// 足: PORT と DDR、タイマーの OC、UART の送信から、出す値・出すか・プルアップを決め、足の読み値と外部割り込みを更新する
fn pins() {
    var o = (dr(0x25u) & 63u) | ((dr(0x28u) & 63u) << 8u) | (dr(0x2bu) << 16u);
    var oe = (dr(0x24u) & 63u) | ((dr(0x27u) & 63u) << 8u) | (dr(0x2au) << 16u);
    let pull = select(o & ~oe, 0u, (dr(0x55u) & 16u) != 0u);
    let c0 = dr(0x44u) >> 4u; let c1 = dr(0x80u) >> 4u; let c2 = dr(0xb0u) >> 4u;
    let o0 = mget(11u); let o1 = mget(15u); let o2 = mget(19u);
    if ((c0 >> 2u) != 0u) { o = (o & ~0x400000u) | ((o0 & 1u) << 22u); }      // OC0A = PD6
    if ((c0 & 3u) != 0u) { o = (o & ~0x200000u) | ((o0 >> 1u) << 21u); }      // OC0B = PD5
    if ((c1 >> 2u) != 0u) { o = (o & ~2u) | ((o1 & 1u) << 1u); }              // OC1A = PB1
    if ((c1 & 3u) != 0u) { o = (o & ~4u) | ((o1 >> 1u) << 2u); }              // OC1B = PB2
    if ((c2 >> 2u) != 0u) { o = (o & ~8u) | ((o2 & 1u) << 3u); }              // OC2A = PB3
    if ((c2 & 3u) != 0u) { o = (o & ~0x80000u) | ((o2 >> 1u) << 19u); }       // OC2B = PD3
    let ucb = dr(0xc1u);
    if ((ucb & 8u) != 0u) {                                                   // TXEN: PD1 は送信の線
        oe |= 0x20000u; var lv = 1u;
        if ((mget(23u) & 1u) != 0u) {
            let f = frame(); let len = max(1u, f / (7u + ((dr(0xc2u) >> 1u) & 3u) + ((dr(0xc2u) >> 3u) & 1u) + u32((dr(0xc2u) & 0x20u) != 0u)));
            let b = (cyc - mget(43u)) / len;
            lv = (((mget(24u) | 0xffffff00u) << 1u) >> min(b, 31u)) & 1u;
        }
        o = (o & ~0x20000u) | (lv << 17u);
    }
    if ((ucb & 16u) != 0u) { oe &= ~0x10000u; }                               // RXEN: PD0 は入力
    mset(36u, o & oe); mset(37u, oe); mset(38u, pull & ~oe);
    // 読み値。精密版は足の電圧そのもの。高速版は、出していればその値、外が強く決めていれば外の値、プルアップがあれば High、どれでもなければ外の値
    let ext = mget(41u);
    let strong = mget(42u);
    ${live ? 'let v = ext;' : 'let v = (o & oe) | (~oe & ((ext & strong) | (~strong & (pull | ext))));'}
    let old = mget(31u);
    mset(31u, v);
    let ch = (old ^ v) & 0x${PINMASK.toString(16)}u;
    if (ch == 0u) { return; }
    let pcm = (dr(0x6bu) & 255u) | ((dr(0x6cu) & 127u) << 8u) | (dr(0x6du) << 16u);
    let hit = ch & pcm;
    dw(0x3bu, dr(0x3bu) | u32((hit & 0xffu) != 0u) | (u32((hit & 0xff00u) != 0u) << 1u) | (u32((hit & 0xff0000u) != 0u) << 2u));
    for (var n = 0u; n < 2u; n++) {                                           // INT0 = PD2、INT1 = PD3
        let b = 18u + n;
        if (((ch >> b) & 1u) == 0u) { continue; }
        let isc = (dr(0x69u) >> (2u * n)) & 3u; let now = (v >> b) & 1u;
        if (isc == 1u || (isc == 2u && now == 0u) || (isc == 3u && now == 1u)) { dw(0x3cu, dr(0x3cu) | (1u << n)); }
    }
    chk = 1u;
}

// 割り込みの許可が 0 → 1 になる所。待っている割り込み（語 54。service が決める）があれば、次の 1 命令のあとで受け付ける。
// 待っているものが無く、次の出来事もまだなら、何もしなくてよい（micros() のように、許可を切って戻すだけの所が速くなる）
fn ion() { if ((S & 128u) == 0u && (mget(54u) != 0u || i32(cyc - nxt) >= 0)) { hold = 1u; chk = 1u; } }
// ---- I/O の読み書き（a = データ空間の番地 20h〜FFh）
fn ior(a: u32) -> u32 {
    if (a == 0x5fu) { return S; }
    if (a == 0x5du) { return sp & 255u; }
    if (a == 0x5eu) { return sp >> 8u; }
    if (a == 0x23u || a == 0x26u || a == 0x29u) {
        return (mget(31u) >> (8u * ((a - 0x23u) / 3u))) & 255u;
    }
    if (a == 0x46u) { return mget(8u); }
    if (a == 0xb2u) { return mget(16u); }
    if (a == 0x84u) { let t = mget(12u); mset(32u, t >> 8u); return t & 255u; }
    if (a == 0x85u || a == 0x87u) { return mget(32u); }
    if (a == 0x86u) { mset(32u, dr(0x87u)); return dr(a); }
    if (a == 0xc6u) {                                                         // UDR0: 受信の先頭
        let n = mget(28u); let f = mget(29u);
        if (n == 0u) { return f & 255u; }
        mset(29u, f >> 8u); mset(28u, n - 1u);
        if (mget(27u) == 2u) { chk = 1u; }                                    // 待っていた文字がすぐ入る
        if (n == 1u) { mset(29u, f); dw(0xc0u, dr(0xc0u) & 0x7fu); }
        dw(0xc0u, dr(0xc0u) & ~8u);
        return f & 255u;
    }
    return dr(a);
}
fn iow(a: u32, v0: u32) {
    let v = v0 & 255u;
    if (a == 0x5fu) { if ((v & 128u) != 0u) { ion(); } S = v; return; }
    if (a == 0x5du) { sp = (sp & 0xff00u) | v; return; }
    if (a == 0x5eu) { sp = (sp & 0xffu) | (v << 8u); return; }
    if (a >= 0x23u && a <= 0x2bu) {
        let k = (a - 0x23u) % 3u;
        if (k == 0u) { dw(a + 2u, dr(a + 2u) ^ v); } else { dw(a, v); }       // PIN に 1 を書くと PORT が反転する
        pz = 1u; return;
    }
    if ((a >= 0x35u && a <= 0x37u) || a == 0x3bu || a == 0x3cu) {             // 割り込みのフラグ: 1 を書いた所が 0 になる
        dw(a, dr(a) & ~v); return;
    }
    let t0 = (a >= 0x44u && a <= 0x48u); let t1 = (a >= 0x80u && a <= 0x8bu); let t2 = (a >= 0xb0u && a <= 0xb4u);
    if (t0 || t1 || t2 || (a >= 0x6eu && a <= 0x70u)) {
        if (t1 && a >= 0x84u) {                                               // 16 ビットのレジスタ: 上位は控えに置き、下位を書いたときに一緒に入る
            if ((a & 1u) == 1u) { mset(32u, v); return; }
            if (a == 0x84u) { mset(12u, v | (mget(32u) << 8u)); } else { dw(a, v); dw(a + 1u, mget(32u)); }
        }
        else if (a == 0x46u) { mset(8u, v); } else if (a == 0xb2u) { mset(16u, v); }
        else if (a == 0x82u) {                                                // TCCR1C: 出力を強制的に動かす
            let q = tcfg(1u); if (q.pwm == 0u) { if ((v & 128u) != 0u) { mset(15u, ocEvent(mget(15u), 0u, q.com >> 2u, 0u, 0u, false)); } if ((v & 64u) != 0u) { mset(15u, ocEvent(mget(15u), 1u, q.com & 3u, 0u, 0u, false)); } }
        }
        else { dw(a, v); }
        if (a == 0x44u || a == 0x80u || a == 0xb0u || a == 0x82u) { pz = 1u; }
        chk = 1u; return;
    }
    if (a == 0xc6u) {                                                         // UDR0: 送信
        if ((dr(0xc1u) & 8u) == 0u) { return; }
        let s = mget(23u);
        if ((s & 1u) == 0u) { mset(24u, v); mset(43u, cyc); mset(22u, cyc + frame()); mset(23u, 1u); dw(0xc0u, dr(0xc0u) & ~0x40u); pz = 1u; }
        else { mset(25u, v); mset(23u, 3u); dw(0xc0u, dr(0xc0u) & ~0x60u); }
        chk = 1u; return;
    }
    if (a == 0xc0u) { dw(a, (dr(a) & 0xbcu & ~(v & 0u)) | (dr(a) & 0x40u & ~v) | (v & 3u)); return; }
    if (a == 0xc1u) { dw(a, (v & 0xfdu) | (dr(a) & 2u)); if ((v & 16u) == 0u) { mset(28u, 0u); mset(27u, 0u); dw(0xc0u, dr(0xc0u) & 0x7fu); } pz = 1u; chk = 1u; return; }
    if (a == 0x7au) {                                                         // ADCSRA
        let old = dr(a);
        var w = (v & 0xefu) | (old & 0x10u & ~v);
        if ((v & 128u) == 0u) { w &= ~64u; mset(21u, 0u); }
        else if ((v & 64u) != 0u && mget(21u) == 0u) {                        // 変換を始める（ADC を入れて最初の 1 回は 25、ふだんは 13 クロック）
            mset(21u, 1u); mset(20u, cyc + (select(13u, 25u, (old & 128u) == 0u) << max(1u, v & 7u)));
        } else if (mget(21u) != 0u) { w |= 64u; }
        dw(a, w); chk = 1u; return;
    }
    if (a == 0x4eu) {                                                         // SPDR: 相手がいないので FFh が返る
        if ((dr(0x4cu) & 0x50u) == 0x50u) {
            let r = dr(0x4cu) & 3u; let d = array<u32, 4>(2u, 4u, 6u, 7u)[r] - (dr(0x4du) & 1u);
            mset(34u, 1u); mset(33u, cyc + (8u << d)); dw(0x4du, dr(0x4du) & 0x7fu); chk = 1u;
        }
        return;
    }
    if (a == 0x4du) { dw(a, (dr(a) & 0xc0u) | (v & 1u)); return; }
    if (a == 0xbcu) {                                                         // TWCR: TWINT に 1 を書くと次の動作が始まる
        if ((v & 0x84u) == 0x84u) {
            if ((v & 0x10u) != 0u) { dw(a, v & 0x45u); dw(0xb9u, (dr(0xb9u) & 7u) | 0xf8u); mset(39u, 0u); return; }        // STOP
            let bits = select(9u, 2u, (v & 0x20u) != 0u);
            mset(45u, v & 0x20u); mset(39u, 1u); mset(35u, cyc + bits * (16u + ((2u * dr(0xb8u)) << (2u * (dr(0xb9u) & 3u)))));
            dw(a, v & 0x75u); chk = 1u; return;
        }
        dw(a, (v & 0x75u) | (dr(a) & 0x80u)); chk = 1u; return;
    }
    if (a == 0xb9u) { dw(a, (dr(a) & 0xf8u) | (v & 3u)); return; }
    if (a == 0x3fu) {                                                         // EECR: 読み（EERE）、書き（EEMPE のあとの EEPE）
        let ad = (dr(0x41u) | (dr(0x42u) << 8u)) & 1023u; let old = dr(a);
        var w = (old & 2u) | (v & 0x3cu);
        if ((v & 1u) != 0u && (old & 2u) == 0u) { dw(0x40u, (sget(${EEP}u + ad) & 255u) ^ 255u); cyc += 4u; }       // 状態の 0 = まっさら（FFh）
        if ((v & 2u) != 0u && (old & 6u) == 4u) { sset(${EEP}u + ad, dr(0x40u) ^ 255u); w = (w | 2u) & ~4u; mset(44u, 1u); mset(40u, cyc + 54400u); cyc += 2u; }
        dw(a, w); chk = 1u; return;
    }
    dw(a, v);
    if (a >= 0x68u && a <= 0x70u) { chk = 1u; }
    if (a == 0x3du) { chk = 1u; }
    if (a == 0x55u) { pz = 1u; }
    if (a == 0x4cu) { chk = 1u; }
}
// 命令が頼んだ読み書きを 1 つ動かす
fn access() {
    if (ad >= 0x100u || ad < 32u) {
        if (acc == 1u) { var v = 0u; if (ad < 0x900u) { v = dr(ad); } dw(vv, v); } else if (ad < 0x900u) { dw(ad, vv & 255u); }
        return;
    }
    let pin = ad == 0x23u || ad == 0x26u || ad == 0x29u;
    // タイマーのレジスタに触る前に、そのタイマーを今の時刻に合わせる
    var m = 0u;
    if (ad >= 0x35u && ad <= 0x37u) { m = 1u << (ad - 0x35u); } else if (ad >= 0x6eu && ad <= 0x70u) { m = 1u << (ad - 0x6eu); }
    else if (ad >= 0x44u && ad <= 0x48u) { m = 1u; } else if (ad >= 0x80u && ad <= 0x8bu) { m = 2u; } else if (ad >= 0xb0u && ad <= 0xb4u) { m = 4u; }
    else if (pin && acc != 2u && acc < 5u && (dr(0x44u) | dr(0x80u) | dr(0xb0u)) > 15u) { m = tmask(); }
    tsyncM(m);
    if (m != 0u && (acc == 2u || acc >= 5u)) { mset(51u + firstTrailingBit(m), 0u); }      // 書くと、次の出来事が変わる
    pz = 0u;
    if (acc == 2u || acc >= 5u) {
        var v = vv;
        if (acc >= 5u) {                    // SBI / CBI: PIN と割り込みのフラグの番地では、そのビットだけを書く
            let bit = 1u << vv;
            if (pin || (ad >= 0x35u && ad <= 0x3cu)) { if (acc == 6u) { return; } v = bit; }
            else { v = select(dr(ad) & ~bit, dr(ad) | bit, acc == 5u); }
        }
        iow(ad, v);
    }
    if (pz == 1u || (pin && acc != 2u && acc < 5u)) { pins(); }
    if (acc == 2u || acc >= 5u) { return; }
    let v = ior(ad);
    if (acc == 1u) { dw(vv, v); return; }
    if (((v >> (vv & 7u)) & 1u) == acc - 3u) { pc += vv >> 8u; cyc += vv >> 8u; }
}
fn push(v: u32) { if (sp < 0x900u) { dw(sp, v & 255u); } sp = (sp - 1u) & 65535u; }
fn pop() -> u32 { sp = (sp + 1u) & 65535u; if (sp < 0x900u) { return dr(sp); } return 0u; }

// ---- 周辺の面倒を見て、受け付けられる割り込みがあれば入る
fn irq(v: u32) { push(pc & 255u); push(pc >> 8u); S &= 0x7fu; pc = 2u * v; cyc += 4u; slp = 0u; }
fn service() {
    chk = 0u;
    ${live ? '' : 'tsyncM(tmask() & (u32((dr(0x6eu) & 7u) != 0u) | (u32((dr(0x6fu) & 7u) != 0u) << 1u) | (u32((dr(0x70u) & 7u) != 0u) << 2u)));'}
    if (mget(21u) != 0u && due(mget(20u))) {                                  // ADC の終わり
        let r = ${adc('dr(0x7cu) & 15u')};
        let left = (dr(0x7cu) & 32u) != 0u; let w = select(r, r << 6u, left);
        dw(0x78u, w & 255u); dw(0x79u, (w >> 8u) & 255u);
        var s = dr(0x7au) | 16u;
        if ((s & 0x20u) != 0u && (dr(0x7bu) & 7u) == 0u) { mset(20u, mget(20u) + (13u << max(1u, s & 7u))); } else { mset(21u, 0u); s &= ~64u; }      // 続けて変換する設定
        dw(0x7au, s);
    }
    if ((mget(23u) & 1u) != 0u && due(mget(22u))) {                           // 送信の 1 バイトが終わった → コンソールへ
        let wr = sget(${FT + 2}u);
        sset(${FT + 8 + 256}u + (wr & 4095u), mget(24u)); sset(${FT + 2}u, wr + 1u);
        if ((mget(23u) & 2u) != 0u) { mset(24u, mget(25u)); mset(43u, mget(22u)); mset(22u, mget(22u) + frame()); mset(23u, 1u); dw(0xc0u, dr(0xc0u) | 0x20u); }
        else { mset(23u, 0u); dw(0xc0u, dr(0xc0u) | 0x60u); }
    }
    if ((dr(0xc1u) & 16u) != 0u) {                                            // 受信: コンソールの輪から、1 フレームの時間をかけて入れる
        // バッファは 2 文字。いっぱいのときに終わった文字は、シフトレジスタに残って空きを待つ（語 27 = 2）。その間に次の文字が来ると、残っていたほうが失われて DOR が立つ
        let n = mget(28u); let rs = mget(27u); let at = due(mget(26u));
        if ((rs == 1u && at) || (rs == 2u && (n < 2u || at))) {
            let rd = sget(${FT}u);
            if (n < 2u) {
                let b = sget(${FT + 8}u + (rd & 255u)) & 255u;
                sset(${FT}u, rd + 1u); mset(27u, 0u);
                mset(29u, select(b, (mget(29u) & 255u) | (b << 8u), n == 1u)); mset(28u, n + 1u); dw(0xc0u, dr(0xc0u) | 0x80u);
            } else {
                if (rs == 2u && sget(${FT + 1}u) - rd > 1u) { sset(${FT}u, rd + 1u); dw(0xc0u, dr(0xc0u) | 8u); }
                mset(27u, 2u); mset(26u, cyc + frame());
            }
        }
        if (mget(27u) == 0u && sget(${FT}u) != sget(${FT + 1}u)) { mset(27u, 1u); mset(26u, cyc + frame()); }
    }
    if (mget(34u) != 0u && due(mget(33u))) { mset(34u, 0u); dw(0x4eu, 255u); dw(0x4du, dr(0x4du) | 128u); }
    if (mget(39u) != 0u && due(mget(35u))) {                                  // TWI: START は 08h、アドレスとデータは相手がいないので NACK
        mset(39u, 0u); let s = dr(0xb9u) & 0xf8u; var c = 0x08u;
        if (mget(45u) != 0u) { if (s != 0xf8u && s != 0u) { c = 0x10u; } } else { c = select(0x30u, select(0x20u, 0x48u, (dr(0xbbu) & 1u) == 1u), s == 8u || s == 0x10u); }
        dw(0xb9u, (dr(0xb9u) & 7u) | c); dw(0xbcu, dr(0xbcu) | 128u);
    }
    if (mget(44u) != 0u && due(mget(40u))) { mset(44u, 0u); dw(0x3fu, dr(0x3fu) & ~2u); }
    if (hold == 1u) { hold = 0u; chk = 1u; mset(54u, 1u); sched(); return; }
    // 眠りの深さ（SMCR）: 0 = アイドルと 1 = ADC 待ちはどの割り込みでも起きる。ほかは、足の割り込みと TWI だけ
    var vec = 0u; let on = (S & 128u) != 0u;          // 許可が切れていれば、待っているものがあることだけ覚える
    let deep = slp == 1u && ((dr(0x53u) >> 1u) & 7u) > 1u;
    {
        let e = dr(0x3cu) & dr(0x3du) & 3u; let p = dr(0x3bu) & dr(0x68u) & 7u;
        let isc = dr(0x69u); let lv = ~mget(31u) >> 18u;                       // INT0 / 1 の「Low の間ずっと」
        let el = (e | (lv & 1u & u32((isc & 3u) == 0u)) | (lv & 2u & (u32((isc & 12u) == 0u) << 1u))) & dr(0x3du) & 3u;
        if (el != 0u) { let n = firstTrailingBit(el); if (on) { dw(0x3cu, dr(0x3cu) & ~(1u << n)); } vec = 1u + n; }
        else if (p != 0u) { let n = firstTrailingBit(p); if (on) { dw(0x3bu, dr(0x3bu) & ~(1u << n)); } vec = 3u + n; }
        else if (!deep) {
            // タイマー 2、1、0 の順。それぞれ比較 A、比較 B、一周
            let f0 = dr(0x35u) & dr(0x6eu) & 7u; let f1 = dr(0x36u) & dr(0x6fu) & 7u; let f2 = dr(0x37u) & dr(0x70u) & 7u;
            let done = (f0 | f1 | f2) != 0u;
            if (done) {
                let n = select(select(0u, 1u, f1 != 0u), 2u, f2 != 0u); let f = select(select(f0, f1, f1 != 0u), f2, f2 != 0u);
                let b = select(select(0u, 2u, (f & 4u) != 0u), 1u, (f & 2u) != 0u);
                if (on) { dw(0x35u + n, dr(0x35u + n) & ~(1u << b)); }
                vec = array<u32, 3>(14u, 11u, 7u)[n] + select(b - 1u, 2u, b == 0u);
            }
            if (!done) {
                let ua = dr(0xc0u); let ub = dr(0xc1u);
                if ((dr(0x4cu) & dr(0x4du) & 128u) != 0u) { if (on) { dw(0x4du, dr(0x4du) & 0x7fu); } vec = 17u; }
                else if ((ua & ub & 128u) != 0u) { vec = 18u; }
                else if ((ua & ub & 32u) != 0u) { vec = 19u; }
                else if ((ua & ub & 64u) != 0u) { if (on) { dw(0xc0u, ua & ~64u); } vec = 20u; }
                else if ((dr(0x7au) & 0x18u) == 0x18u) { if (on) { dw(0x7au, dr(0x7au) & ~16u); } vec = 21u; }
                else if ((dr(0x3fu) & 10u) == 8u) { vec = 22u; }
                else if ((dr(0xbcu) & 0x81u) == 0x81u) { vec = 24u; }
            }
        }
        mset(54u, u32(vec != 0u));
        if (on && vec != 0u) { irq(vec); chk = 1u; }        // もう 1 つ待っているかもしれないので、もう一度見る
        // 受け付けたあとは I が 0 なので、次に面倒を見るのは、許可が戻ったとき（RETI、SEI が印を立てる）
    }
    sched();
}

// ---- 命令 1 個（w = 解読した語）
fn exec(w: u32) {
    let a = (w >> 16u) & 63u; let b = w & 65535u; let n = pc + 1u + (w >> 31u);
    pc = n; acc = 0u;
    switch ((w >> 22u) & 127u) {
${INS.map(([name, c, code], i) => `        case ${i}u: { cyc += ${c}u; ${regs(code).replace(/\$a/g, 'a').replace(/\$b/g, 'b').replace(/\$n/g, 'n')} }        // ${name}`).join('\n')}
        default: {}
    }
    pc &= 16383u;
}
fn post() { if (acc != 0u) { access(); pc &= 16383u; } }      // 命令が頼んだ読み書き。exec のあとに必ず呼ぶ
// 47 = 高速版の目標の時刻（sim/mcu.js）。消すと、CPU が止まったり飛んだりする
fn boot() {                                 // リセット: 周辺を始めの値にする（SRAM とレジスタはそのまま）
    for (var i = 8u; i < 64u; i++) { if (i != 30u && i != 41u && i != 42u && i != 47u) { mset(i, 0u); } }
    for (var i = 0x20u; i < 0x100u; i++) { dw(i, 0u); }
    pc = 0u; S = 0u; sp = 0x8ffu; slp = 0u; hold = 0u; chk = 1u; nxt = cyc;
    for (var i = 0u; i < 3u; i++) { mset(10u + 4u * i, cyc); }
    dw(0xc0u, 0x20u); dw(0xc2u, 6u); dw(0xb9u, 0xf8u); dw(0xbbu, 255u); dw(0xb8u, 0u);
}
fn load() { pc = mget(0u); S = mget(1u); sp = mget(2u); cyc = mget(3u); nxt = mget(6u); let f = mget(4u); chk = mget(7u); slp = (f >> 1u) & 1u; hold = (f >> 2u) & 1u; }
fn save() { mset(0u, pc); mset(1u, S); mset(2u, sp); mset(3u, cyc); mset(6u, nxt); mset(4u, 1u | (slp << 1u) | (hold << 2u)); mset(7u, chk); }
`);

    // ---------------------------------------------------------------- 翻訳: プログラムの流れ（トレース）を、まとめて 1 つの WGSL の塊にする（高速版だけ）
    // 1 命令ずつの解読と分岐、レジスタの読み書きが消える。塊は、頭の番地から、無条件の飛び先・呼び出し先・戻り先まで続けてたどり、条件分岐は「外れたら途中で出る」にする。
    // 塊に入れないもの（タイマーや足に触る I/O）は、その手前までを片付けて access() に頼んで終わる。アドレスが SRAM の外なら、itp を立てて、その命令だけ解釈実行に任せる。
    // 塊に入るのは「塊の最長のクロック数」だけ先まで割り込みも区切りも無いときだけなので、結果は解釈実行と 1 クロックも違わない
    const FLAGW = { ADD: 63, ADC: 63, SUB: 63, SBC: 63, CP: 63, CPC: 63, SUBI: 63, SBCI: 63, CPI: 63, NEG: 63, AND: 30, EOR: 30, OR: 30, ANDI: 30, ORI: 30, INC: 30, DEC: 30, COM: 31, ASR: 31, LSR: 31, ROR: 31, ADIW: 31, SBIW: 31,
        MUL: 3, MULS: 3, MULSU: 3, FMUL: 3, FMULS: 3, FMULSU: 3 }, FLAGR = { ADC: 1, SBC: 3, CPC: 3, SBCI: 3, ROR: 1 };
    const PLAINREAD = (a) => !(a === 0x5f || a === 0x5d || a === 0x5e || a === 0x23 || a === 0x26 || a === 0x29 || (a >= 0x35 && a <= 0x37) || a === 0x46 || a === 0xb2 || (a >= 0x84 && a <= 0x87) || a === 0xc6);
    const QUICK = { 0x46: 0, 0xb2: 2, 0x35: 0, 0x36: 1, 0x37: 2 };       // 近道の使えるタイマーの読み
    // word(番地) → 機械語。heads = 塊の頭にする番地（先にあるものほど優先）。cap = 塊に入れる命令の合計の上限
    // 返り値: { code = switch の case の並び、table = 番地 → 塊の番号 | 最長のクロック数 << 16、traces, instrs, left = 上限で入らなかった頭の数 }
    function translate(word, heads, { cap = 3000, len = 48 } = {}) {
        const table = new Uint32Array(16384), queue = [...new Set(heads)], known = new Set(queue), cases = []; let total = 0, at = 0;
        const want = (p) => { if (!known.has(p)) { known.add(p); queue.push(p); } };
        for (; at < queue.length && total < cap; at++) {
            const p0 = queue[at], items = [], calls = [], visited = new Set();
            // 1. たどる
            let pc = p0, end = null;
            while (!end) {
                if (items.length >= len || (visited.has(pc) && !calls.length && pc === p0) || visited.has(pc)) { end = { to: pc }; break; }
                visited.add(pc);
                const d = decode(pc, word(pc), word((pc + 1) & 16383)), n = (pc + d.len) & 16383, it = { ...d, pc, next: n, c: INS[ID[d.n]][1] };
                if (d.n === 'ILL' || d.n === 'SLEEP') { end = { interp: pc }; break; }
                items.push(it);
                if (d.n === 'RJMP' || d.n === 'JMP') pc = d.b;
                else if (d.n === 'RCALL' || d.n === 'CALL') { calls.push(n); want(n); pc = d.b; }
                else if (d.n === 'ICALL' || d.n === 'IJMP') { if (d.n === 'ICALL') want(n); end = {}; }
                else if (d.n === 'RET') { it.ret = calls.pop(); if (it.ret === undefined) end = {}; else { pc = it.ret; visited.delete(pc); } }
                else if (d.n === 'RETI') end = {};
                else if (/^BRB/.test(d.n)) { it.take = d.b <= pc && d.b !== p0 ? true : d.b === p0; want(it.take ? n : d.b); pc = it.take ? d.b : n; }
                else if (/^(CPSE|SBRC|SBRS)$/.test(d.n)) { want((n + (d.b >> 8)) & 16383); pc = n; }
                else if (/^SBI[CS]$/.test(d.n)) { it.skipTo = (n + (d.b >> 8)) & 16383; if (PLAINREAD(d.a)) { want(it.skipTo); pc = n; } else if (d.a in QUICK) { want(n); want(it.skipTo); pc = n; } else { want(n); want(it.skipTo); end = {}; } }
                else if (/^(SBI|CBI)$/.test(d.n)) { want(n); end = {}; }
                else if (d.n === 'OUT' || (d.n === 'STS' && d.b < 0x100)) { if (d.b === 0x5f || d.b === 0x5d || d.b === 0x5e) { if (d.b === 0x5f) want(n); pc = n; } else { want(n); end = {}; } }
                else if ((d.n === 'IN' || d.n === 'LDS') && d.b < 0x100 && (d.b < 32 || !(PLAINREAD(d.b) || (d.b >= 0x5d && d.b <= 0x5f)))) { want(n); if (d.b in QUICK) pc = n; else end = {}; }
                else { if (d.n === 'BSET' && d.a === 7) want(n); pc = n; }
            }
            if (end.to !== undefined) want(end.to);
            if (!items.length) continue;
            // 2. どの命令のフラグが要るか（後ろから）
            let live = 255;
            for (let k = items.length - 1; k >= 0; k--) {
                const it = items[k], w = FLAGW[it.n] ?? 0;
                it.flags = (w & live) !== 0;
                if (/^(BR|LD$|ST$|PUSH|POP|RCALL|CALL|RET|CPSE|SBR|SBI|OUT|STS|IN|BSET|BCLR|BST|BLD)/.test(it.n)) live = 255;       // 途中で出るかもしれない所、SREG に触る所
                else live = (live & ~w) | (FLAGR[it.n] ?? 0);
            }
            // 3. 書き出す
            const used = new Map(), dirty = new Set(), out = []; let cyc = 0, cnt = 0, stack = false;
            const rd = (k) => { if (!used.has(k)) used.set(k, true); return `r${k}`; }, wr = (k) => { if (!used.has(k)) used.set(k, false); dirty.add(k); return `r${k}`; };
            const leave = (to, { c = 0, n = 0, extra = '' } = {}) => `${[...dirty].map(k => `dw(${k}u, r${k});`).join(' ')} cyc += ${cyc + c}u; cnt += ${cnt + n}u; pc = ${to}; ${extra}`;
            const interp = (it) => leave(`${it.pc}u`, { extra: 'itp = 1u; ' });
            const text = (it) => {
                let t = INS[ID[it.n]][2].replace(/\$a/g, `${it.a}u`).replace(/\$b/g, `${it.b}u`);
                if (FLAGW[it.n] && !it.flags) t = t.replace(/S = f\w+\(.*?\)( \| 1u)?; ?(?=R\[|$)/, '');
                const idx = (x, y) => +x + (y ? +y : 0), re = /R\[(\d+)u(?: \+ (\d+)u)?\]( = )?/g;
                // 読む所を先に登録してから、書く所を登録する
                for (const m of t.matchAll(re)) if (!m[3]) rd(idx(m[1], m[2]));
                return t.replace(re, (_, x, y, w) => (w ? `${wr(idx(x, y))} = ` : rd(idx(x, y))));
            };
            const guard = (it) => { if (stack) return ''; stack = true; return `if (sp < 0x140u || sp > 0x8c0u + 0x3fu) { ${interp(it)}break; } `; };
            for (const it of items) {
                const { n, a, b } = it; let o = '';
                const done = () => { cyc += it.c; cnt++; };
                if (/^BRB/.test(n)) {
                    const set = `((S >> ${a}u) & 1u) == ${n === 'BRBS' ? 1 : 0}u`, neg = `((S >> ${a}u) & 1u) == ${n === 'BRBS' ? 0 : 1}u`;
                    if (it.take) { o = `if (${neg}) { ${leave(`${it.next}u`, { c: 1, n: 1 })}break; }`; it.c = 2; } else o = `if (${set}) { ${leave(`${b}u`, { c: 2, n: 1 })}break; }`;
                    done();
                } else if (/^(CPSE|SBRC|SBRS)$/.test(n) || (/^SBI[CS]$/.test(n) && PLAINREAD(a))) {
                    const k = b >> 8, cond = n === 'CPSE' ? `${rd(a)} == ${rd(b & 31)}` : `((${/^SBI/.test(n) ? `dr(${a}u)` : rd(a)} >> ${b & 7}u) & 1u) == ${/S$/.test(n) ? 1 : 0}u`;
                    o = `if (${cond}) { ${leave(`${(it.next + k) & 16383}u`, { c: 1 + k, n: 1 })}break; }`; done();
                } else if (/^SBI[CS]$/.test(n)) {
                    const slow = leave(`${it.next}u`, { c: 1, n: 1, extra: `acc = ${n === 'SBIC' ? 3 : 4}u; ad = ${a}u; vv = ${b}u; ` }), k = b >> 8;
                    if (a in QUICK) { o = `cyc += ${cyc + 1}u; let k = tq(${QUICK[a]}u); cyc -= ${cyc + 1}u; if (!k) { ${slow}break; } if (((dr(${a}u) >> ${b & 7}u) & 1u) == ${n === 'SBIS' ? 1 : 0}u) { ${leave(`${(it.next + k) & 16383}u`, { c: 1 + k, n: 1 })}break; }`; done(); }
                    else { o = slow; done(); it.end = true; }
                }
                else if (n === 'SBI' || n === 'CBI') { done(); o = leave(`${it.next}u`, { extra: `acc = ${n === 'SBI' ? 5 : 6}u; ad = ${a}u; vv = ${b}u; ` }); it.end = true; }
                else if (n === 'RJMP' || n === 'JMP') done();
                else if (n === 'RCALL' || n === 'CALL' || n === 'ICALL') {
                    o = `${guard(it)}push(${it.next & 255}u); push(${it.next >> 8}u);`; done();
                    if (n === 'ICALL') { const t = `(${rd(30)} | (${rd(31)} << 8u)) & 16383u`; o += leave(t); it.end = true; }
                } else if (n === 'IJMP') { done(); o = leave(`(${rd(30)} | (${rd(31)} << 8u)) & 16383u`); it.end = true; }
                else if (n === 'RET' || n === 'RETI') {
                    const g = guard(it); done();
                    o = `${g}let h = pop(); let l = pop(); let t = ((h << 8u) | l) & 16383u; `;
                    if (it.ret !== undefined) o += `if (t != ${it.ret}u) { ${leave('t')}break; }`; else { o += leave('t', { extra: n === 'RETI' ? 'ion(); S |= 128u; ' : '' }); it.end = true; }
                } else if (n === 'PUSH') { o = `${guard(it)}push(${rd(a)});`; done(); }
                else if (n === 'POP') { const g = guard(it); o = `${g}${wr(a)} = pop();`; done(); }
                else if (n === 'LD' || n === 'ST') {
                    const p = b & 31, q = (b >> 8) & 63, pre = b & 32768, post = b & 16384;
                    let g = `var q = ${rd(p)} | (${rd(p + 1)} << 8u); ${pre ? 'q = (q - 1u) & 65535u; ' : ''}let e = (q + ${q}u) & 65535u; if (e < 256u || e >= 0x900u) { ${interp(it)}break; } `;
                    if (n === 'LD') g += 'let v = dr(e); '; else g += `dw(e, ${rd(a)}); `;
                    if (post) g += 'q = (q + 1u) & 65535u; ';
                    if (pre || post) g += `${wr(p)} = q & 255u; ${wr(p + 1)} = q >> 8u; `;
                    if (n === 'LD') g += `${wr(a)} = v;`;
                    o = g; done();
                } else if ((n === 'LDS' || n === 'STS') && b >= 0x100) { o = b >= 0x900 ? (n === 'LDS' ? `${wr(a)} = 0u;` : '') : n === 'LDS' ? `${wr(a)} = dr(${b}u);` : `dw(${b}u, ${rd(a)});`; done(); }
                else if (n === 'IN' || n === 'LDS') {
                    if (b === 0x5f) { o = `${wr(a)} = S;`; done(); } else if (b === 0x5d) { o = `${wr(a)} = sp & 255u;`; done(); } else if (b === 0x5e) { o = `${wr(a)} = sp >> 8u;`; done(); }
                    else if (b >= 32 && PLAINREAD(b)) { o = `${wr(a)} = dr(${b}u);`; done(); }
                    else {
                        const slow = leave(`${it.next}u`, { c: it.c, n: 1, extra: `acc = 1u; ad = ${b}u; vv = ${a}u; ` });
                        if (b in QUICK) { const at = cyc + it.c; o = `cyc += ${at}u; let k = tq(${QUICK[b]}u); cyc -= ${at}u; if (!k) { ${slow}break; } ${wr(a)} = ${b === 0x46 ? 'mget(8u)' : b === 0xb2 ? 'mget(16u)' : `dr(${b}u)`};`; done(); }
                        else { o = slow; done(); it.end = true; }
                    }
                } else if (n === 'OUT' || n === 'STS') {
                    const v = rd(a);
                    if (b === 0x5f) { o = `if ((${v} & 128u) != 0u && (S & 128u) == 0u && mget(54u) != 0u) { ${leave(`${it.next}u`, { c: it.c, n: 1, extra: `S = ${v}; hold = 1u; chk = 1u; ` })}break; } S = ${v};`; done(); }
                    else if (b === 0x5d) { o = `sp = (sp & 0xff00u) | ${v};`; stack = false; done(); } else if (b === 0x5e) { o = `sp = (sp & 0xffu) | (${v} << 8u);`; stack = false; done(); }
                    else { done(); o = leave(`${it.next}u`, { extra: `acc = 2u; ad = ${b}u; vv = ${v}; ` }); it.end = true; }
                } else if (n === 'BSET' && a === 7) { o = `if ((S & 128u) == 0u && mget(54u) != 0u) { ${leave(`${it.next}u`, { c: 1, n: 1, extra: 'S |= 128u; hold = 1u; chk = 1u; ' })}break; } S |= 128u;`; done(); }
                else { o = text(it); done(); }
                out.push(`{ ${o} }`);
            }
            const last = items[items.length - 1];
            if (!last.end) out.push(end.interp !== undefined ? leave(`${end.interp}u`, { extra: 'itp = 1u; ' }) : leave(`${end.to}u`));
            total += items.length;
            cases.push(`case ${cases.length + 1}u: {        // ${(2 * p0).toString(16)}h から ${items.length} 命令\n${[...used].map(([k, load]) => `var r${k}${load ? ` = dr(${k}u)` : ': u32'};`).join(' ')}\n${out.join('\n')}\n}`);
            table[p0] = cases.length | (Math.min(65535, cyc + 4) << 16);
        }
        return { code: cases.join('\n'), table, traces: cases.length, instrs: total, left: queue.length - at };
    }

    // ---- 精密版（sim/engine.js の種類 14）: 命令 1 個を実行し、かかったクロックのぶん（16 MHz で 62.5 ns ずつ）待つ。足はその都度動かす
    const wgslTick = () => wgsl({ live: true, mget: (i) => `icState[BX + ${i}]`, mset: (i, v) => `icState[BX + ${i}] = ${v};`, sget: (i) => `icState[BX + ${i}]`, sset: (i, v) => `icState[BX + ${i}] = ${v};`,
        table: (i) => `icDef[LUTAT + ${i}]`, adc: (ch) => `adcVal(${ch})` }) + prefix(/* wgsl */ `
fn icAvr(X: u32, lutStart: u32, inb: u32, first: bool, dt: f32) -> vec2<u32> {
    BX = X; LUTAT = lutStart;
    let fresh = mget(4u) == 0u;
    mset(41u, inb);
    if (fresh || (inb & 0x4000u) == 0u) {                    // 電源投入、または /RESET が Low
        cyc = mget(3u); boot(); save(); mset(30u, bitcast<u32>(62.5)); mset(36u, 0u); mset(37u, 0u); mset(38u, 0u);
        return vec2<u32>(0u, 0u);
    }
    var wait = bitcast<f32>(mget(30u)) - dt;
    if (wait <= 0.0) {
        load();
        let c0 = cyc;
        pins();
        service();
        if (slp == 1u) { cyc += 1u; }
        else { let n = mget(5u); sset(${LOG}u + (n & 63u), pc); mset(5u, n + 1u); exec(icDef[LUTAT + pc]); post(); }
        tsyncM(tmask()); pins();
        save();
        wait += 62.5 * f32(cyc - c0);
    }
    mset(30u, bitcast<u32>(wait));
    return vec2<u32>(mget(36u), mget(37u));
}
`);

    // ---------------------------------------------------------------- 確認用のプログラムを書く道具。op(名前, 引数…) で 1 命令。飛び先はラベルの文字列
    function asm() {
        const w = [], labels = {}, fix = [];
        const rd = (d) => d << 4, rr = (r) => (r & 15) | ((r & 16) << 5), k8 = (k) => (k & 15) | ((k & 0xf0) << 4), hi = (d) => (d - 16) << 4;
        const two = { CPC: 0x0400, SBC: 0x0800, ADD: 0x0c00, CPSE: 0x1000, CP: 0x1400, SUB: 0x1800, ADC: 0x1c00, AND: 0x2000, EOR: 0x2400, OR: 0x2800, MOV: 0x2c00, MUL: 0x9c00 };
        const imm = { CPI: 0x3000, SBCI: 0x4000, SUBI: 0x5000, ORI: 0x6000, ANDI: 0x7000, LDI: 0xe000 };
        const one = { COM: 0, NEG: 1, SWAP: 2, INC: 3, ASR: 5, LSR: 6, ROR: 7, DEC: 10 };
        const bare = { NOP: 0, RET: 0x9508, RETI: 0x9518, IJMP: 0x9409, ICALL: 0x9509, SLEEP: 0x9588, SEI: 0x9478, CLI: 0x94f8 };
        const br = { BREQ: 0xf001, BRNE: 0xf401, BRCS: 0xf000, BRCC: 0xf400, BRMI: 0xf002, BRPL: 0xf402, BRLT: 0xf004, BRGE: 0xf404 };
        const bit = { SBI: 0x9a00, CBI: 0x9800, SBIC: 0x9900, SBIS: 0x9b00 }, rbit = { SBRC: 0xfc00, SBRS: 0xfe00, BST: 0xfa00, BLD: 0xf800 };
        const ld = { X: 0x900c, 'X+': 0x900d, '-X': 0x900e, 'Y+': 0x9009, '-Y': 0x900a, 'Z+': 0x9001, '-Z': 0x9002, Y: 0x8008, Z: 0x8000 };
        const a = {
            at(l) { labels[l] = w.length; return a; },
            word(...v) { w.push(...v); return a; },
            str(s) { const b = [...s].map(c => c.charCodeAt(0)); b.push(0); if (b.length & 1) b.push(0); for (let i = 0; i < b.length; i += 2) w.push(b[i] | (b[i + 1] << 8)); return a; },
            op(n, x, y) {
                if (n in bare) w.push(bare[n]);
                else if (n in two) w.push(two[n] | rd(x) | rr(y));
                else if (n in imm) { if (typeof y === 'string') { fix.push([w.length, n === 'LDI' ? y.slice(0, 3) : 'lo:', y.slice(3)]); y = 0; } w.push(imm[n] | hi(x) | k8(y)); }      // 'lo:名前' / 'hi:名前' = ラベルのバイト番地
                else if (n in one) w.push(0x9400 | rd(x) | one[n]);
                else if (n in br) { fix.push([w.length, 'br', x]); w.push(br[n]); }
                else if (n in bit) w.push(bit[n] | (x << 3) | y);
                else if (n in rbit) w.push(rbit[n] | rd(x) | y);
                else if (n === 'MOVW') w.push(0x0100 | (x << 3) | (y >> 1));
                else if (n === 'ADIW' || n === 'SBIW') w.push((n === 'ADIW' ? 0x9600 : 0x9700) | (((x - 24) >> 1) << 4) | (y & 15) | ((y & 48) << 2));
                else if (n === 'IN') w.push(0xb000 | rd(x) | (y & 15) | ((y & 48) << 5));
                else if (n === 'OUT') w.push(0xb800 | rd(y) | (x & 15) | ((x & 48) << 5));
                else if (n === 'LDS') w.push(0x9000 | rd(x), y);
                else if (n === 'STS') w.push(0x9200 | rd(y), x);
                else if (n === 'LD') w.push(ld[y] | rd(x));
                else if (n === 'ST') w.push(ld[x] | 0x200 | rd(y));
                else if (n === 'PUSH') w.push(0x920f | rd(x));
                else if (n === 'POP') w.push(0x900f | rd(x));
                else if (n === 'LPM') w.push((y === 'Z+' ? 0x9005 : 0x9004) | rd(x));
                else if (n === 'RJMP' || n === 'RCALL') { fix.push([w.length, 'rel', x]); w.push(n === 'RJMP' ? 0xc000 : 0xd000); }
                else if (n === 'JMP' || n === 'CALL') { w.push(n === 'JMP' ? 0x940c : 0x940e); fix.push([w.length, 'abs', x]); w.push(0); }
                else throw new Error(`asm: ${n} は知らない命令です`);
                return a;
            },
            label: (l) => labels[l],
            bytes() {
                for (const [at, kind, l] of fix) {
                    if (!(l in labels)) throw new Error(`asm: ラベル ${l} がありません`);
                    const t = labels[l], d = t - at - 1;
                    if (kind === 'br') { if (d < -64 || d > 63) throw new Error(`asm: ${l} が遠すぎます`); w[at] |= (d & 127) << 3; }
                    else if (kind === 'rel') { if (d < -2048 || d > 2047) throw new Error(`asm: ${l} が遠すぎます`); w[at] |= d & 0xfff; }
                    else if (kind === 'abs') w[at] = t;
                    else w[at] |= k8(kind === 'lo:' ? (2 * t) & 255 : (2 * t) >> 8);
                }
                fix.length = 0;
                return Uint8Array.from(w.flatMap(x => [x & 255, x >> 8]));
            },
        };
        return a;
    }

    // ---- 書き込んでおくプログラム。作りは Arduino のスケッチと同じ: Timer0 を 64 分周の高速 PWM で回し、一周（1024 µs）の割り込みで millis と一周の数を数える。
    // delay は、micros を何度も読んで 1000 µs ずつ数える。Arduino のコンパイラで作ったものではない（中の命令の並びは同じではない）
    //   RAM: 100h〜103h = 一周の数、104h〜107h = millis、108h = 端数
    function sketch(main) {
        const a = asm();
        for (let v = 0; v < 26; v++) a.op('JMP', v === 0 ? 'start' : v === 16 ? 'ovf0' : 'bad');
        a.at('bad').op('JMP', 'start');
        a.at('ovf0');                                                               // wiring.c の TIMER0_OVF と同じ計算: millis += 1、端数 += 3、125 を超えたらもう 1 足す
        for (const r of [1, 0]) a.op('PUSH', r); a.op('IN', 0, 0x3f).op('PUSH', 0).op('EOR', 1, 1);
        for (const r of [18, 19, 24, 25, 26, 27]) a.op('PUSH', r);
        a.op('LDS', 24, 0x104).op('LDS', 25, 0x105).op('LDS', 26, 0x106).op('LDS', 27, 0x107).op('LDS', 18, 0x108);
        a.op('LDI', 19, 3).op('ADD', 19, 18).op('CPI', 19, 125).op('BRCS', 'ov1').op('LDI', 19, 0x86).op('ADD', 19, 18).op('ADIW', 24, 2).op('RJMP', 'ov2');
        a.at('ov1').op('ADIW', 24, 1).at('ov2').op('ADC', 26, 1).op('ADC', 27, 1);
        a.op('STS', 0x108, 19).op('STS', 0x104, 24).op('STS', 0x105, 25).op('STS', 0x106, 26).op('STS', 0x107, 27);
        a.op('LDS', 24, 0x100).op('LDS', 25, 0x101).op('LDS', 26, 0x102).op('LDS', 27, 0x103).op('ADIW', 24, 1).op('ADC', 26, 1).op('ADC', 27, 1);
        a.op('STS', 0x100, 24).op('STS', 0x101, 25).op('STS', 0x102, 26).op('STS', 0x103, 27);
        for (const r of [27, 26, 25, 24, 19, 18]) a.op('POP', r); a.op('POP', 0).op('OUT', 0x3f, 0).op('POP', 0).op('POP', 1).op('RETI');
        a.at('micros');                                                             // R22〜R25 = ((一周の数 << 8) + TCNT0) × 4
        a.op('IN', 18, 0x3f).op('CLI').op('LDS', 22, 0x100).op('LDS', 23, 0x101).op('LDS', 24, 0x102).op('LDS', 25, 0x103).op('IN', 19, 0x26);
        a.op('SBIS', 0x15, 0).op('RJMP', 'mi1').op('CPI', 19, 255).op('BREQ', 'mi1').op('ADD', 22, 17).op('ADC', 23, 1).op('ADC', 24, 1).op('ADC', 25, 1);
        a.at('mi1').op('OUT', 0x3f, 18).op('MOV', 25, 24).op('MOV', 24, 23).op('MOV', 23, 22).op('MOV', 22, 19);
        for (let i = 0; i < 2; i++) a.op('ADD', 22, 22).op('ADC', 23, 23).op('ADC', 24, 24).op('ADC', 25, 25);
        a.op('RET');
        a.at('delay');                                                              // R24:R25 = ミリ秒
        a.op('MOVW', 28, 24).op('RCALL', 'micros').op('MOVW', 12, 22).op('MOVW', 14, 24);
        a.at('de1').op('RCALL', 'micros').op('SUB', 22, 12).op('SBC', 23, 13).op('SBC', 24, 14).op('SBC', 25, 15);
        a.op('CPI', 22, 0xe8).op('SBCI', 23, 3).op('SBCI', 24, 0).op('SBCI', 25, 0).op('BRCS', 'de1');
        a.op('LDI', 18, 0xe8).op('ADD', 12, 18).op('LDI', 18, 3).op('ADC', 13, 18).op('ADC', 14, 1).op('ADC', 15, 1).op('SBIW', 28, 1).op('BRNE', 'de1').op('RET');
        a.at('putc').op('LDS', 18, 0xc0).op('SBRS', 18, 5).op('RJMP', 'putc').op('STS', 0xc6, 24).op('RET');        // R24 を送る
        a.at('puts').op('LPM', 24, 'Z+').op('AND', 24, 24).op('BREQ', 'pe').op('RCALL', 'putc').op('RJMP', 'puts').at('pe').op('RET');
        a.at('num').op('LDI', 20, 0).at('n1').op('LDI', 19, 0).at('n2').op('CPI', 24, 10).op('LDI', 18, 0).op('CPC', 25, 18).op('BRCS', 'n3').op('SBIW', 24, 10).op('ADIW', 26, 1).op('RJMP', 'n2');      // R24:R25 を 10 進で送る
        a.at('n3').op('SUBI', 24, 0xd0).op('PUSH', 24).op('INC', 20).op('MOVW', 24, 26).op('LDI', 26, 0).op('LDI', 27, 0).op('MOV', 18, 24).op('OR', 18, 25).op('BRNE', 'n1');
        a.at('n4').op('POP', 24).op('RCALL', 'putc').op('DEC', 20).op('BRNE', 'n4').op('RET');
        a.at('start').op('EOR', 1, 1).op('OUT', 0x3f, 1).op('LDI', 28, 0xff).op('LDI', 29, 8).op('OUT', 0x3e, 29).op('OUT', 0x3d, 28).op('LDI', 17, 1).op('LDI', 26, 0).op('LDI', 27, 1);
        a.at('clr').op('ST', 'X+', 1).op('CPI', 26, 0x20).op('BRNE', 'clr').op('LDI', 26, 0).op('LDI', 27, 0);
        a.op('LDI', 24, 3).op('OUT', 0x24, 24).op('LDI', 24, 3).op('OUT', 0x25, 24).op('LDI', 24, 1).op('STS', 0x6e, 24).op('LDI', 24, 0x87).op('STS', 0x7a, 24).op('SEI');       // Timer0 高速 PWM・64 分周・一周の割り込み、ADC 128 分周
        main(a);
        return a.bytes();
    }
    const serial = (a) => a.op('LDI', 24, 2).op('STS', 0xc0, 24).op('LDI', 24, 0).op('STS', 0xc5, 24).op('LDI', 24, 207).op('STS', 0xc4, 24).op('LDI', 24, 0x18).op('STS', 0xc1, 24);       // 9600 bps（U2X）、送信と受信
    const wait = (a, ms) => a.op('LDI', 24, ms & 255).op('LDI', 25, ms >> 8).op('RCALL', 'delay');
    const print = (a, l) => a.op('LDI', 30, `lo:${l}`).op('LDI', 31, `hi:${l}`).op('RCALL', 'puts');
    const SKETCHES = {
        Blink: { title: 'Blink（13 番の LED を 1 秒ごと）', make: () => sketch((a) => { a.op('SBI', 4, 5).at('loop').op('SBI', 5, 5); wait(a, 1000).op('CBI', 5, 5); wait(a, 1000).op('RJMP', 'loop'); }) },
        Serial: { title: 'シリアル（1 秒ごとに数え、打った文字を返す）', make: () => sketch((a) => {
            serial(a).op('SBI', 4, 5); print(a, 'hello').op('LDI', 16, 0);
            a.at('loop').op('SBI', 3, 5); print(a, 'cnt').op('MOV', 24, 16).op('LDI', 25, 0).op('RCALL', 'num').op('INC', 16); print(a, 'nl').op('LDI', 21, 100);
            a.at('w1'); wait(a, 10).op('LDS', 18, 0xc0).op('SBRS', 18, 7).op('RJMP', 'w2').op('LDS', 24, 0xc6).op('RCALL', 'putc');
            a.at('w2').op('DEC', 21).op('BRNE', 'w1').op('RJMP', 'loop').at('hello').str('Hello from ATmega328P\r\n').at('cnt').str('count = ').at('nl').str('\r\n'); }) },
        Analog: { title: 'アナログ入力（A0〜A5 の値を送る）', make: () => sketch((a) => {
            serial(a).at('loop').op('LDI', 16, 0).at('ch').op('MOV', 24, 16).op('ORI', 24, 0x40).op('STS', 0x7c, 24).op('LDS', 24, 0x7a).op('ORI', 24, 0x40).op('STS', 0x7a, 24);
            a.at('cv').op('LDS', 24, 0x7a).op('SBRC', 24, 6).op('RJMP', 'cv').op('LDS', 24, 0x78).op('LDS', 25, 0x79).op('RCALL', 'num').op('LDI', 24, 32).op('RCALL', 'putc').op('INC', 16).op('CPI', 16, 6).op('BRNE', 'ch');
            print(a, 'nl'); wait(a, 500).op('RJMP', 'loop').at('nl').str('\r\n'); }) },
    };
    // 外付けの LED 4 個（D11、D10、D9、D6）に、明るさの波を流す。analogWrite と同じ PWM（D6 = Timer0 976 Hz、D9 / D10 = Timer1、D11 = Timer2 490 Hz）
    // 明るさの表は 64 段（1 周 = 64 × 20 ms = 1.28 秒）。隣の LED は 16 段（1/4 周）遅れ。4 個で 1 周ぶんなので、いつもどれかが明るい
    SKETCHES.Wave = { title: 'ウェーブ（D11・D10・D9・D6 の LED）', make: () => sketch((a) => {
        const set = (at, v) => a.op('LDI', 24, v).op('STS', at, 24);
        set(0x24, 0x0e); set(0x2a, 0x40); set(0x44, 0x83); set(0x80, 0xa1); set(0x81, 3); set(0xb0, 0x81); set(0xb1, 4); a.op('STS', 0x89, 1).op('STS', 0x8b, 1).op('LDI', 16, 0).at('loop');
        [0xb3, 0x8a, 0x88, 0x47].forEach((ocr, k) => a.op('MOV', 30, 16).op('SUBI', 30, 16 * k).op('ANDI', 30, 63).op('LDI', 31, 0).op('LDI', 24, 'lo:tab').op('LDI', 25, 'hi:tab').op('ADD', 30, 24).op('ADC', 31, 25).op('LPM', 24, 'Z').op('STS', ocr, 24));
        a.op('INC', 16); wait(a, 20).op('RJMP', 'loop').at('tab');
        const v = (i) => Math.round(255 * ((1 - Math.cos(2 * Math.PI * i / 64)) / 2) ** 2);
        for (let i = 0; i < 64; i += 2) a.word(v(i) | (v(i + 1) << 8)); }) };
    for (const s of Object.values(SKETCHES)) { let b; Object.defineProperty(s, 'hex', { get: () => (b ??= s.make()) }); }

    // 状態からレジスタを読む（画面と確認の式用）
    const readRegs = (st, X) => ({ pc: st[X], sreg: st[X + 1], sp: st[X + 2], cyc: st[X + 3], sleep: !!(st[X + 4] & 2), count: st[X + 5], bad: st[X + 46], r: Array.from(st.subarray(X + 64, X + 96)),
        out: st[X + 36], oe: st[X + 37], pull: st[X + 38], io: (a) => st[X + 64 + a], ram: (a) => st[X + 64 + a], log: Array.from({ length: Math.min(64, st[X + 5]) }, (_, i) => st[X + LOG + ((st[X + 5] - Math.min(64, st[X + 5]) + i) & 63)]) });

    global.SimAvr = { WORDS, MEM, FT, EEP, LOG, W, CLOCK, PINMASK, INS, ID, decode, flash, parseHex, disasm, asm, wgsl, wgslTick, prefix, SKETCHES, translate, regs: readRegs };
})(typeof window !== 'undefined' ? window : globalThis);
