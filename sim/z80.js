// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// Z80 の命令の定義。ここに 1 回だけ書き、2 つのエンジン用の WGSL を組み立てる:
//   - 高速版（sim/proc.js、手続き単位）: 命令ごとに、バスサイクルを順に呼ぶまっすぐなコード（procCases）
//   - 精密版（sim/engine.js、刻み）: マシンサイクルが終わるたびに次のサイクルを決める段の機械（tickCases）
// 命令は「段」の並びで書く。段 = バスサイクル 1 回（読み / 書き / I/O / 空き）と、その後に動かすコード（WGSL の断片）。
//   RD(番地, コード)  メモリ読み（3T）。読んだ値は DIN        WR(番地, 値, コード)  メモリ書き（3T）
//   IN(番地, コード)  I/O 読み（4T）                           OUT(番地, 値, コード) I/O 書き（4T）
//   IDLE(T, コード)   バスを使わない T ステート                  C(コード)             コードだけ
//   IF(条件, 段の並び, 条件が偽のときの段の並び)                 M1F / DISP(ページ)    前置バイトの次の命令コードを読んで、そのページの命令へ移る
// 最初の M1（4T）と PC の +1 はエンジンがやる。T ステートの数は実物の Z80 に合わせてある（M1 が 5T / 6T の命令は IDLE で足す）。
// コードの断片から使えるもの（wgslCore に定義）: PC SP IX IY WZ TT（作業用）RI（I | R の最上位ビット << 8）RR（R の下 7 ビットの数え）
//   IFF（bit 0 IFF1、1 IFF2、2〜3 IM、4 EI の直後）IDX（0 = HL、1 = IX、2 = IY）OP（命令コード）DIN HALT、y z p q（OP を分けたもの）、
//   R8 / W8（8 ビットのレジスタ。番号は B C D E H L F A = 0〜7）、R8X / W8X（IX / IY の上下を見る版）、BC DE HL HX（= HL / IX / IY）RP RP2 と w〜、
//   A F wA wF wAF、alu inc8 dec8 rot accop add16 adc16 sbc16 bitf szp CC sx
// 未定義の命令コード（ED の空き）は NOP として動く。NMI、/WAIT、/BUSREQ は見ていない
(function (global) {
    'use strict';
    const RD = (a, then = '') => ({ k: 'bus', ty: 1, a, d: '0u', then });
    const WR = (a, d, then = '') => ({ k: 'bus', ty: 2, a, d, then });
    const IN = (a, then = '') => ({ k: 'bus', ty: 3, a, d: '0u', then });
    const OUT = (a, d, then = '') => ({ k: 'bus', ty: 4, a, d, then });
    const INTA = (then = '') => ({ k: 'bus', ty: 5, a: 'PC', d: '0u', then });
    const IDLE = (n, then = '') => ({ k: 'idle', n, then });
    const C = (c) => ({ k: 'code', c });
    const IF = (cond, steps, other = null) => ({ k: 'if', cond, steps, other });
    const DISP = (page) => ({ k: 'disp', page });
    const INC_PC = 'PC = (PC + 1u) & 0xffffu;';
    const IMM8 = (then = '') => RD('PC', `${INC_PC} ${then}`);
    const IMM16 = (then = '') => [IMM8('WZ = DIN;'), IMM8(`WZ = WZ | (DIN << 8u); ${then}`)];
    const PUSH = (expr) => [C('SP = (SP - 1u) & 0xffffu;'), WR('SP', `(${expr}) >> 8u`, 'SP = (SP - 1u) & 0xffffu;'), WR('SP', `(${expr}) & 0xffu`)];
    const POP = (then) => [RD('SP', 'TT = DIN; SP = (SP + 1u) & 0xffffu;'), RD('SP', `TT = TT | (DIN << 8u); SP = (SP + 1u) & 0xffffu; ${then}`)];
    // (HL) / (IX+d) / (IY+d) の番地を WZ に入れる
    const EA = IF('IDX != 0u', [IMM8('WZ = (HX() + sx(DIN)) & 0xffffu;'), IDLE(5)], [C('WZ = HL();')]);
    const REL = 'PC = (PC + sx(DIN)) & 0xffffu;';
    const M1F = { k: 'bus', ty: 0, a: 'PC', d: '0u', then: `${INC_PC} RR += 1u;` };

    // ---------------------------------------------------------------- 命令の種類（番号は表に入る）
    const DEF = {
        NOP: [],
        EX_AF: [C('{ let t = rhi & 0xffff0000u; rhi = (rhi & 0xffffu) | (ahi & 0xffff0000u); ahi = (ahi & 0xffffu) | t; }')],
        DJNZ: [IDLE(1), IMM8('W8(0u, R8(0u) + 0xffu);'), IF('R8(0u) != 0u', [IDLE(5, REL)])],
        JR: [IMM8(), IDLE(5, REL)],
        JR_CC: [IMM8(), IF('CC(y & 3u)', [IDLE(5, REL)])],
        LD_RP_NN: [...IMM16('wRP(p, WZ);')],
        ADD_HL_RP: [IDLE(7, 'wHX(add16(HX(), RP(p)));')],
        LD_iRP_A: [WR('RP(p)', 'A()')],
        LD_A_iRP: [RD('RP(p)', 'wA(DIN);')],
        LD_iNN_HL: [...IMM16(), WR('WZ', 'HX() & 0xffu'), WR('(WZ + 1u) & 0xffffu', 'HX() >> 8u')],
        LD_HL_iNN: [...IMM16(), RD('WZ', 'TT = DIN;'), RD('(WZ + 1u) & 0xffffu', 'wHX(TT | (DIN << 8u));')],
        LD_iNN_A: [...IMM16(), WR('WZ', 'A()')],
        LD_A_iNN: [...IMM16(), RD('WZ', 'wA(DIN);')],
        INC_RP: [IDLE(2, 'wRP(p, RP(p) + 1u);')],
        DEC_RP: [IDLE(2, 'wRP(p, RP(p) + 0xffffu);')],
        INC_R: [C('W8X(y, inc8(R8X(y)));')],
        DEC_R: [C('W8X(y, dec8(R8X(y)));')],
        INC_iHL: [EA, RD('WZ', 'TT = inc8(DIN);'), IDLE(1), WR('WZ', 'TT')],
        DEC_iHL: [EA, RD('WZ', 'TT = dec8(DIN);'), IDLE(1), WR('WZ', 'TT')],
        LD_R_N: [IMM8('W8X(y, DIN);')],
        LD_iHL_N: [IF('IDX != 0u', [IMM8('WZ = (HX() + sx(DIN)) & 0xffffu;'), IMM8('TT = DIN;'), IDLE(2)], [IMM8('TT = DIN; WZ = HL();')]), WR('WZ', 'TT')],
        ACC: [C('accop(y);')],
        LD_R_R: [C('W8X(y, R8X(z));')],
        LD_R_iHL: [EA, RD('WZ', 'W8(y, DIN);')],
        LD_iHL_R: [EA, WR('WZ', 'R8(z)')],
        HALT: [C('HALT = 1u; PC = (PC + 0xffffu) & 0xffffu;')],
        ALU_R: [C('alu(y, R8X(z));')],
        ALU_iHL: [EA, RD('WZ', 'alu(y, DIN);')],
        ALU_N: [IMM8('alu(y, DIN);')],
        RET_CC: [IDLE(1), IF('CC(y)', [...POP('PC = TT;')])],
        POP_RP2: [...POP('wRP2(p, TT);')],
        RET: [...POP('PC = TT;')],
        EXX: [C('{ let t = rlo; rlo = alo; alo = t; let u = rhi & 0xffffu; rhi = (rhi & 0xffff0000u) | (ahi & 0xffffu); ahi = (ahi & 0xffff0000u) | u; }')],
        JP_HL: [C('PC = HX();')],
        LD_SP_HL: [IDLE(2, 'SP = HX();')],
        JP_CC: [...IMM16('if (CC(y)) { PC = WZ; }')],
        JP: [...IMM16('PC = WZ;')],
        OUT_N_A: [IMM8('WZ = (A() << 8u) | DIN;'), OUT('WZ', 'A()')],
        IN_A_N: [IMM8('WZ = (A() << 8u) | DIN;'), IN('WZ', 'wA(DIN);')],
        EX_iSP_HL: [RD('SP', 'TT = DIN;'), RD('(SP + 1u) & 0xffffu', 'TT = TT | (DIN << 8u);'), IDLE(1), WR('(SP + 1u) & 0xffffu', 'HX() >> 8u'), WR('SP', 'HX() & 0xffu'), IDLE(2, 'wHX(TT);')],
        EX_DE_HL: [C('{ let t = DE(); wDE(HL()); wHL(t); }')],
        DI: [C('IFF = IFF & 0xcu;')],
        EI: [C('IFF = (IFF & 0xcu) | 0x13u;')],
        CALL_CC: [...IMM16(), IF('CC(y)', [IDLE(1), ...PUSH('PC'), C('PC = WZ;')])],
        PUSH_RP2: [IDLE(1), ...PUSH('RP2(p)')],
        CALL: [...IMM16(), IDLE(1), ...PUSH('PC'), C('PC = WZ;')],
        RST: [IDLE(1), ...PUSH('PC'), C('PC = y * 8u;')],
        // 前置バイト。CB は、IX / IY のときは「変位 → 命令コード」の順に読む（命令コードは M1 ではなく、ふつうの読み出し 5T）
        PFX_CB: [IF('IDX != 0u', [IMM8('WZ = (HX() + sx(DIN)) & 0xffffu;'), IMM8(), IDLE(2), DISP(3)], [M1F, DISP(1)])],
        PFX_ED: [C('IDX = 0u;'), M1F, DISP(2)],
        PFX_DD: [C('IDX = 1u;'), M1F, DISP(0)],
        PFX_FD: [C('IDX = 2u;'), M1F, DISP(0)],
        // ---- CB
        CB_ROT_R: [C('W8(z, rot(y, R8(z)));')],
        CB_ROT_iHL: [RD('HL()', 'TT = rot(y, DIN);'), IDLE(1), WR('HL()', 'TT')],
        CB_BIT_R: [C('bitf(y, R8(z));')],
        CB_BIT_iHL: [RD('HL()', 'bitf(y, DIN);'), IDLE(1)],
        CB_RS_R: [C('W8(z, select(R8(z) & ~(1u << y), R8(z) | (1u << y), (OP & 0x40u) != 0u));')],
        CB_RS_iHL: [RD('HL()', 'TT = select(DIN & ~(1u << y), DIN | (1u << y), (OP & 0x40u) != 0u);'), IDLE(1), WR('HL()', 'TT')],
        // ---- DD CB d op / FD CB d op（番地は WZ。z が 6 でなければ、結果をレジスタにも入れる）
        XCB_ROT: [RD('WZ', 'TT = rot(y, DIN); if (z != 6u) { W8(z, TT); }'), IDLE(1), WR('WZ', 'TT')],
        XCB_BIT: [RD('WZ', 'bitf(y, DIN);'), IDLE(1)],
        XCB_RS: [RD('WZ', 'TT = select(DIN & ~(1u << y), DIN | (1u << y), (OP & 0x40u) != 0u); if (z != 6u) { W8(z, TT); }'), IDLE(1), WR('WZ', 'TT')],
        // ---- ED
        IN_R_C: [IN('BC()', 'if (y != 6u) { W8(y, DIN); } wF((F() & 1u) | szp(DIN));')],
        OUT_C_R: [OUT('BC()', 'select(R8(y), 0u, y == 6u)')],
        SBC_HL_RP: [IDLE(7, 'wHL(sbc16(HL(), RP(p)));')],
        ADC_HL_RP: [IDLE(7, 'wHL(adc16(HL(), RP(p)));')],
        LD_iNN_RP: [...IMM16(), WR('WZ', 'RP(p) & 0xffu'), WR('(WZ + 1u) & 0xffffu', 'RP(p) >> 8u')],
        LD_RP_iNN: [...IMM16(), RD('WZ', 'TT = DIN;'), RD('(WZ + 1u) & 0xffffu', 'wRP(p, TT | (DIN << 8u));')],
        NEG: [C('{ let a = A(); wA(0u); alu(2u, a); }')],
        RETN: [...POP('PC = TT; IFF = (IFF & 0xeu) | ((IFF >> 1u) & 1u);')],
        IM: [C('IFF = (IFF & 0x13u) | (((0x2100u >> ((y & 3u) * 4u)) & 3u) << 2u);')],
        LD_I_A: [IDLE(1, 'RI = (RI & 0xff00u) | A();')],
        LD_R_A: [IDLE(1, 'RR = A() & 0x7fu; RI = (RI & 0xffu) | ((A() & 0x80u) << 8u);')],
        LD_A_I: [IDLE(1, '{ let v = RI & 0xffu; wAF(v, (F() & 1u) | (v & 0xa8u) | select(0u, 0x40u, v == 0u) | ((IFF << 1u) & 4u)); }')],
        LD_A_R: [IDLE(1, '{ let v = (RR & 0x7fu) | ((RI >> 8u) & 0x80u); wAF(v, (F() & 1u) | (v & 0xa8u) | select(0u, 0x40u, v == 0u) | ((IFF << 1u) & 4u)); }')],
        RRD: [RD('HL()', '{ let a = A(); TT = ((a & 0xfu) << 4u) | (DIN >> 4u); let r = (a & 0xf0u) | (DIN & 0xfu); wAF(r, (F() & 1u) | szp(r)); }'), IDLE(4), WR('HL()', 'TT')],
        RLD: [RD('HL()', '{ let a = A(); TT = ((DIN << 4u) | (a & 0xfu)) & 0xffu; let r = (a & 0xf0u) | (DIN >> 4u); wAF(r, (F() & 1u) | szp(r)); }'), IDLE(4), WR('HL()', 'TT')],
        // ブロック命令。OP の bit 3 = 逆向き、bit 4 = 繰り返し
        BLK_LD: [RD('HL()', 'TT = DIN;'), WR('DE()', 'TT', `{ let d = select(1u, 0xffffu, (OP & 8u) != 0u); wHL(HL() + d); wDE(DE() + d); wBC(BC() + 0xffffu); let n = TT + A();
                wF((F() & 0xc1u) | select(0u, 4u, BC() != 0u) | (n & 8u) | ((n << 4u) & 0x20u)); }`), IDLE(2),
            IF('(OP & 0x10u) != 0u && BC() != 0u', [IDLE(5, 'PC = (PC + 0xfffeu) & 0xffffu;')])],
        BLK_CP: [RD('HL()', `{ let a = A(); let r = (a - DIN) & 0xffu; let hf = (a ^ DIN ^ r) & 0x10u; let d = select(1u, 0xffffu, (OP & 8u) != 0u); wHL(HL() + d); wBC(BC() + 0xffffu);
                let n = r - (hf >> 4u); wF((F() & 1u) | 2u | (r & 0x80u) | select(0u, 0x40u, r == 0u) | hf | select(0u, 4u, BC() != 0u) | (n & 8u) | ((n << 4u) & 0x20u)); }`), IDLE(5),
            IF('(OP & 0x10u) != 0u && BC() != 0u && (F() & 0x40u) == 0u', [IDLE(5, 'PC = (PC + 0xfffeu) & 0xffffu;')])],
        BLK_IN: [IDLE(1), IN('BC()', 'TT = DIN;'), WR('HL()', 'TT', `{ let d = select(1u, 0xffffu, (OP & 8u) != 0u); wHL(HL() + d); let b = (R8(0u) + 0xffu) & 0xffu; W8(0u, b);
                wF((F() & 1u) | 2u | (b & 0xa8u) | select(0u, 0x40u, b == 0u)); }`),
            IF('(OP & 0x10u) != 0u && R8(0u) != 0u', [IDLE(5, 'PC = (PC + 0xfffeu) & 0xffffu;')])],
        BLK_OUT: [IDLE(1), RD('HL()', `{ TT = DIN; let d = select(1u, 0xffffu, (OP & 8u) != 0u); wHL(HL() + d); let b = (R8(0u) + 0xffu) & 0xffu; W8(0u, b);
                wF((F() & 1u) | 2u | (b & 0xa8u) | select(0u, 0x40u, b == 0u)); }`), OUT('BC()', 'TT'),
            IF('(OP & 0x10u) != 0u && R8(0u) != 0u', [IDLE(5, 'PC = (PC + 0xfffeu) & 0xffffu;')])],
        // ---- 割り込みの受け付け（エンジンが、命令の終わりに /INT が Low で IFF1 が立っていれば、この種類を実行する）
        //   IM 0 / IM 1: 0038h へ（IM 0 は、バスに RST が載っているものとして扱う。浮いていれば FFh = RST 38h）。IM 2: (I << 8 | バスの値) の番地から飛び先を読む
        INT: [C('IFF = IFF & 0xcu; if (HALT != 0u) { HALT = 0u; PC = (PC + 1u) & 0xffffu; }'), INTA('TT = DIN; RR += 1u;'), ...PUSH('PC'),
            IF('((IFF >> 2u) & 3u) == 2u', [C('WZ = ((RI & 0xffu) << 8u) | TT;'), RD('WZ', 'TT = DIN;'), RD('(WZ + 1u) & 0xffffu', 'PC = TT | (DIN << 8u);')],
                [C('PC = select(0x38u, TT & 0x38u, ((IFF >> 2u) & 3u) == 0u);')])],
    };
    const NAMES = Object.keys(DEF);
    const CLS = Object.fromEntries(NAMES.map((n, i) => [n, i]));

    // ---------------------------------------------------------------- 命令コード → 種類（4 ページ × 256: 0 = 前置なし、1 = CB、2 = ED、3 = DD CB / FD CB）
    function table() {
        const t = new Uint32Array(1024 + NAMES.length);
        for (let op = 0; op < 256; op++) {
            const x = op >> 6, y = (op >> 3) & 7, z = op & 7, p = y >> 1, q = y & 1;
            let c = 'NOP';
            if (x === 0) {
                if (z === 0) c = ['NOP', 'EX_AF', 'DJNZ', 'JR', 'JR_CC', 'JR_CC', 'JR_CC', 'JR_CC'][y];
                else if (z === 1) c = q ? 'ADD_HL_RP' : 'LD_RP_NN';
                else if (z === 2) c = ['LD_iRP_A', 'LD_A_iRP', 'LD_iRP_A', 'LD_A_iRP', 'LD_iNN_HL', 'LD_HL_iNN', 'LD_iNN_A', 'LD_A_iNN'][y];
                else if (z === 3) c = q ? 'DEC_RP' : 'INC_RP';
                else if (z === 4) c = y === 6 ? 'INC_iHL' : 'INC_R';
                else if (z === 5) c = y === 6 ? 'DEC_iHL' : 'DEC_R';
                else if (z === 6) c = y === 6 ? 'LD_iHL_N' : 'LD_R_N';
                else c = 'ACC';
            } else if (x === 1) c = op === 0x76 ? 'HALT' : z === 6 ? 'LD_R_iHL' : y === 6 ? 'LD_iHL_R' : 'LD_R_R';
            else if (x === 2) c = z === 6 ? 'ALU_iHL' : 'ALU_R';
            else {
                if (z === 0) c = 'RET_CC';
                else if (z === 1) c = q ? ['RET', 'EXX', 'JP_HL', 'LD_SP_HL'][p] : 'POP_RP2';
                else if (z === 2) c = 'JP_CC';
                else if (z === 3) c = ['JP', 'PFX_CB', 'OUT_N_A', 'IN_A_N', 'EX_iSP_HL', 'EX_DE_HL', 'DI', 'EI'][y];
                else if (z === 4) c = 'CALL_CC';
                else if (z === 5) c = q ? ['CALL', 'PFX_DD', 'PFX_ED', 'PFX_FD'][p] : 'PUSH_RP2';
                else if (z === 6) c = 'ALU_N';
                else c = 'RST';
            }
            t[op] = CLS[c];
            t[256 + op] = CLS[x === 0 ? (z === 6 ? 'CB_ROT_iHL' : 'CB_ROT_R') : x === 1 ? (z === 6 ? 'CB_BIT_iHL' : 'CB_BIT_R') : (z === 6 ? 'CB_RS_iHL' : 'CB_RS_R')];
            t[768 + op] = CLS[x === 0 ? 'XCB_ROT' : x === 1 ? 'XCB_BIT' : 'XCB_RS'];
            let e = 'NOP';
            if (x === 1) {
                if (z === 0) e = 'IN_R_C';
                else if (z === 1) e = 'OUT_C_R';
                else if (z === 2) e = q ? 'ADC_HL_RP' : 'SBC_HL_RP';
                else if (z === 3) e = q ? 'LD_RP_iNN' : 'LD_iNN_RP';
                else if (z === 4) e = 'NEG';
                else if (z === 5) e = 'RETN';
                else if (z === 6) e = 'IM';
                else e = ['LD_I_A', 'LD_R_A', 'LD_A_I', 'LD_A_R', 'RRD', 'RLD', 'NOP', 'NOP'][y];
            } else if (x === 2 && z <= 3 && y >= 4) e = ['BLK_LD', 'BLK_CP', 'BLK_IN', 'BLK_OUT'][z];
            t[512 + op] = CLS[e];
        }
        TICK.entry.forEach((e, c) => { t[1024 + c] = e; });       // 精密版（段の機械）での、種類ごとの始まりの番号
        return t;
    }

    // ---------------------------------------------------------------- 共通の WGSL（レジスタと演算）
    const wgslCore = /* wgsl */ `
// ---- Z80 のレジスタと演算（sim/z80.js が組み立てた）
var<private> rlo: u32;          // B | C << 8 | D << 16 | E << 24
var<private> rhi: u32;          // H | L << 8 | F << 16 | A << 24
var<private> alo: u32;          // 裏レジスタ（同じ並び）
var<private> ahi: u32;
var<private> PC: u32; var<private> SP: u32; var<private> IX: u32; var<private> IY: u32;
var<private> WZ: u32; var<private> TT: u32; var<private> RI: u32; var<private> RR: u32;
var<private> IFF: u32; var<private> IDX: u32; var<private> OP: u32; var<private> DIN: u32; var<private> HALT: u32;
fn R8(r: u32) -> u32 { return (select(rlo, rhi, r >= 4u) >> ((r & 3u) * 8u)) & 0xffu; }
// レジスタの読み書きは、分岐を使わずに select で書く（GPU では、本物の分岐が 1 段 約 15 ns かかる。演算は 1 個 約 1 ns）
fn W8(r: u32, v: u32) {
    let s = (r & 3u) * 8u; let m = ~(0xffu << s); let x = (v & 0xffu) << s; let hi = r >= 4u;
    rhi = select(rhi, (rhi & m) | x, hi); rlo = select((rlo & m) | x, rlo, hi);
}
fn A() -> u32 { return rhi >> 24u; }
fn F() -> u32 { return (rhi >> 16u) & 0xffu; }
fn wA(v: u32) { rhi = (rhi & 0x00ffffffu) | ((v & 0xffu) << 24u); }
fn wF(v: u32) { rhi = (rhi & 0xff00ffffu) | ((v & 0xffu) << 16u); }
fn wAF(a: u32, f: u32) { rhi = (rhi & 0xffffu) | ((f & 0xffu) << 16u) | ((a & 0xffu) << 24u); }
fn BC() -> u32 { return ((rlo & 0xffu) << 8u) | ((rlo >> 8u) & 0xffu); }
fn DE() -> u32 { return ((rlo >> 8u) & 0xff00u) | (rlo >> 24u); }
fn HL() -> u32 { return ((rhi & 0xffu) << 8u) | ((rhi >> 8u) & 0xffu); }
fn wBC(v: u32) { rlo = (rlo & 0xffff0000u) | ((v >> 8u) & 0xffu) | ((v & 0xffu) << 8u); }
fn wDE(v: u32) { rlo = (rlo & 0xffffu) | ((v & 0xff00u) << 8u) | ((v & 0xffu) << 24u); }
fn wHL(v: u32) { rhi = (rhi & 0xffff0000u) | ((v >> 8u) & 0xffu) | ((v & 0xffu) << 8u); }
fn HX() -> u32 { return select(select(IY, IX, IDX == 1u), HL(), IDX == 0u); }
fn wHX(v: u32) {
    let x = v & 0xffffu;
    rhi = select(rhi, (rhi & 0xffff0000u) | (x >> 8u) | ((x & 0xffu) << 8u), IDX == 0u);
    IX = select(IX, x, IDX == 1u); IY = select(IY, x, IDX == 2u);
}
fn R8X(r: u32) -> u32 {
    let x = select(IY, IX, IDX == 1u);
    return select(R8(r), select(x & 0xffu, x >> 8u, r == 4u), (IDX != 0u) & ((r & 6u) == 4u));
}
fn W8X(r: u32, v: u32) {
    let ix = (IDX != 0u) & ((r & 6u) == 4u);
    let x0 = select(IY, IX, IDX == 1u);
    let x = select((x0 & 0xff00u) | (v & 0xffu), (x0 & 0xffu) | ((v & 0xffu) << 8u), r == 4u);
    IX = select(IX, x, ix & (IDX == 1u)); IY = select(IY, x, ix & (IDX == 2u));
    let s = (r & 3u) * 8u; let m = ~(0xffu << s); let y = (v & 0xffu) << s; let hi = r >= 4u;
    rhi = select(rhi, (rhi & m) | y, hi & !ix); rlo = select((rlo & m) | y, rlo, hi);
}
fn RP(p: u32) -> u32 { return select(select(select(SP, HX(), p == 2u), DE(), p == 1u), BC(), p == 0u); }
// 16 ビットのレジスタへ書く。af = true なら p == 3 は AF（PUSH / POP）、false なら SP
fn wRPx(p: u32, v: u32, af: bool) {
    let x = v & 0xffffu;
    let sw = (x >> 8u) | ((x & 0xffu) << 8u);               // 上位が下の桁（B | C << 8 の並び）
    rlo = select(select(rlo, (rlo & 0xffffu) | (sw << 16u), p == 1u), (rlo & 0xffff0000u) | sw, p == 0u);
    let h = p == 2u;
    rhi = select(rhi, (rhi & 0xffff0000u) | sw, h & (IDX == 0u));
    rhi = select(rhi, (rhi & 0xffffu) | ((x & 0xffu) << 16u) | ((x >> 8u) << 24u), (p == 3u) & af);
    IX = select(IX, x, h & (IDX == 1u)); IY = select(IY, x, h & (IDX == 2u));
    SP = select(SP, x, (p == 3u) & !af);
}
fn wRP(p: u32, v: u32) { wRPx(p, v, false); }
fn RP2(p: u32) -> u32 { return select(RP(p), (A() << 8u) | F(), p == 3u); }
fn wRP2(p: u32, v: u32) { wRPx(p, v, true); }
fn sx(d: u32) -> u32 { return (d & 0xffu) | select(0u, 0xff00u, (d & 0x80u) != 0u); }
fn szp(v: u32) -> u32 { return (v & 0xa8u) | select(0u, 0x40u, (v & 0xffu) == 0u) | select(4u, 0u, (countOneBits(v & 0xffu) & 1u) == 1u); }
// 条件 c: 0 NZ、1 Z、2 NC、3 C、4 PO、5 PE、6 P、7 M
fn CC(c: u32) -> bool { let sh = (0x7206u >> ((c >> 1u) * 4u)) & 0xfu; return ((F() >> sh) & 1u) == (c & 1u); }
// A と b の演算。op: 0 ADD、1 ADC、2 SUB、3 SBC、4 AND、5 XOR、6 OR、7 CP
fn alu(op: u32, b0: u32) {
    let a = A(); let b = b0 & 0xffu; let c = F() & 1u;
    var r = 0u; var f = 0u;
    switch op {
        case 0u, 1u {
            r = a + b + select(0u, c, op == 1u);
            f = ((a ^ b ^ r) & 0x10u) | ((((a ^ r) & (b ^ r)) >> 5u) & 4u) | (r >> 8u);
            r &= 0xffu;
            f |= (r & 0xa8u) | select(0u, 0x40u, r == 0u);
        }
        case 2u, 3u, 7u {
            r = (a - b - select(0u, c, op == 3u)) & 0x1ffu;
            f = 2u | ((a ^ b ^ r) & 0x10u) | ((((a ^ b) & (a ^ r)) >> 5u) & 4u) | (r >> 8u);
            r &= 0xffu;
            f |= (r & 0x80u) | select(0u, 0x40u, r == 0u) | (select(r, b, op == 7u) & 0x28u);
        }
        case 4u { r = a & b; f = szp(r) | 0x10u; }
        case 5u { r = a ^ b; f = szp(r); }
        default { r = a | b; f = szp(r); }
    }
    if (op == 7u) { wF(f); } else { wAF(r, f); }
}
fn inc8(v: u32) -> u32 {
    let r = (v + 1u) & 0xffu;
    wF((F() & 1u) | (r & 0xa8u) | select(0u, 0x40u, r == 0u) | select(0u, 0x10u, (r & 0xfu) == 0u) | select(0u, 4u, r == 0x80u));
    return r;
}
fn dec8(v: u32) -> u32 {
    let r = (v + 0xffu) & 0xffu;
    wF((F() & 1u) | 2u | (r & 0xa8u) | select(0u, 0x40u, r == 0u) | select(0u, 0x10u, (r & 0xfu) == 0xfu) | select(0u, 4u, r == 0x7fu));
    return r;
}
// 回転とシフト。op: 0 RLC、1 RRC、2 RL、3 RR、4 SLA、5 SRA、6 SLL、7 SRL
fn rot(op: u32, v0: u32) -> u32 {
    let v = v0 & 0xffu; let c = F() & 1u;
    var r = 0u; var co = 0u;
    switch op {
        case 0u { co = v >> 7u; r = (v << 1u) | co; }
        case 1u { co = v & 1u; r = (v >> 1u) | (co << 7u); }
        case 2u { co = v >> 7u; r = (v << 1u) | c; }
        case 3u { co = v & 1u; r = (v >> 1u) | (c << 7u); }
        case 4u { co = v >> 7u; r = v << 1u; }
        case 5u { co = v & 1u; r = (v >> 1u) | (v & 0x80u); }
        case 6u { co = v >> 7u; r = (v << 1u) | 1u; }
        default { co = v & 1u; r = v >> 1u; }
    }
    r &= 0xffu;
    wF(szp(r) | co);
    return r;
}
// A だけの命令。y: 0 RLCA、1 RRCA、2 RLA、3 RRA、4 DAA、5 CPL、6 SCF、7 CCF
fn accop(y: u32) {
    let a = A(); let f = F(); let c = f & 1u;
    switch y {
        case 0u { let co = a >> 7u; let r = ((a << 1u) | co) & 0xffu; wAF(r, (f & 0xc4u) | (r & 0x28u) | co); }
        case 1u { let co = a & 1u; let r = (a >> 1u) | (co << 7u); wAF(r, (f & 0xc4u) | (r & 0x28u) | co); }
        case 2u { let co = a >> 7u; let r = ((a << 1u) | c) & 0xffu; wAF(r, (f & 0xc4u) | (r & 0x28u) | co); }
        case 3u { let co = a & 1u; let r = (a >> 1u) | (c << 7u); wAF(r, (f & 0xc4u) | (r & 0x28u) | co); }
        case 4u {
            var adj = 0u; var cy = c;
            if ((f & 0x10u) != 0u || (a & 0xfu) > 9u) { adj = 6u; }
            if (c != 0u || a > 0x99u) { adj |= 0x60u; cy = 1u; }
            let sub = (f & 2u) != 0u;
            let r = select(a + adj, a - adj, sub) & 0xffu;
            let hf = select((a & 0xfu) > 9u, (f & 0x10u) != 0u && (a & 0xfu) < 6u, sub);
            wAF(r, szp(r) | select(0u, 0x10u, hf) | (f & 2u) | cy);
        }
        case 5u { let r = a ^ 0xffu; wAF(r, (f & 0xc5u) | 0x12u | (r & 0x28u)); }
        case 6u { wF((f & 0xc4u) | 1u | (a & 0x28u)); }
        default { wF((f & 0xc4u) | (c << 4u) | (c ^ 1u) | (a & 0x28u)); }
    }
}
fn add16(a: u32, b: u32) -> u32 {
    let r = a + b;
    wF((F() & 0xc4u) | (((a ^ b ^ r) >> 8u) & 0x10u) | (r >> 16u) | ((r >> 8u) & 0x28u));
    return r & 0xffffu;
}
fn adc16(a: u32, b: u32) -> u32 {
    let r = a + b + (F() & 1u);
    wF((((a ^ b ^ r) >> 8u) & 0x10u) | (r >> 16u) | ((r >> 8u) & 0xa8u) | select(0u, 0x40u, (r & 0xffffu) == 0u) | ((((a ^ r) & (b ^ r)) >> 13u) & 4u));
    return r & 0xffffu;
}
fn sbc16(a: u32, b: u32) -> u32 {
    let r = (a - b - (F() & 1u)) & 0x1ffffu;
    wF(2u | (((a ^ b ^ r) >> 8u) & 0x10u) | (r >> 16u) | ((r >> 8u) & 0xa8u) | select(0u, 0x40u, (r & 0xffffu) == 0u) | ((((a ^ b) & (a ^ r)) >> 13u) & 4u));
    return r & 0xffffu;
}
fn bitf(y: u32, v: u32) {
    let b = v & (1u << y);
    wF((F() & 1u) | 0x10u | select(0x44u, 0u, b != 0u) | (b & 0x80u) | (v & 0x28u));
}
`;

    // ---------------------------------------------------------------- 高速版: まっすぐなコード
    // 使う側が用意するもの: fn bus0 〜 bus5(addr, dout) -> u32（サイクルの種類ごと。返り値 = 取り込んだ値）、fn idle(t)、fn pageCls(page) -> u32（今の OP の命令の種類）、変数 cls / again
    function emitProc(steps, lut, ind) {
        let s = '';
        for (const st of steps) {
            if (st.k === 'code') s += `${ind}${st.c}\n`;
            else if (st.k === 'idle') s += `${ind}idle(${st.n}u);${st.then ? ` { ${st.then} }` : ''}\n`;
            else if (st.k === 'bus') s += `${ind}${st.ty === 2 || st.ty === 4 ? '' : 'DIN = '}bus${st.ty}(${st.a}, ${st.d});${st.then ? ` { ${st.then} }` : ''}\n`;
            else if (st.k === 'if') s += `${ind}if (${st.cond}) {\n${emitProc(st.steps, lut, ind + '    ')}${ind}}${st.other ? ` else {\n${emitProc(st.other, lut, ind + '    ')}${ind}}` : ''}\n`;
            else if (st.k === 'disp') s += `${ind}OP = DIN; cls = pageCls(${st.page}u); again = true;\n`;
        }
        return s;
    }
    const procCases = (lut, skip = []) => NAMES.filter(n => !skip.includes(n) && DEF[n].length).map(n => `            case ${CLS[n]}u {      // ${n}\n${emitProc(DEF[n], lut, '                ')}            }\n`).join('');
    // 命令の種類を、よく使う順に並べ替えた番号（順位）で分けていく if の木。GPU では本物の分岐が 1 段 約 15 ns かかるので、よく使う種類を浅い所に置く。
    // HOT = 種類ごとの重み（tizix のカーネル ROM に現れる回数、千分率。C コンパイラの出すコードなので IX を使う命令が多い）。HOT_MIN = 重みの下限:
    // 1 つのプログラムに合わせすぎないよう、めったに出ない種類も 8 段までに収める（下限なしだと 12 段。tizix での平均は 4.4 段 → 4.6 段）。全部を同じ重みにすると、どれも 6〜7 段。
    // 使う側は、命令の表を順位（procRank）に直して持つこと。変数 cls の値で分ける
    const HOT = { PFX_DD: 253, LD_R_iHL: 180, LD_R_R: 94, LD_iHL_R: 75, PUSH_RP2: 74, POP_RP2: 74, LD_RP_NN: 58, ALU_R: 51, JR_CC: 49, INC_RP: 43, ADD_HL_RP: 37, ALU_N: 37, CALL: 35, LD_R_N: 31,
        ALU_iHL: 27, LD_iHL_N: 17, JR: 13, PFX_ED: 11, RET: 10, PFX_CB: 10, EX_DE_HL: 8, JP: 7, JP_CC: 7, BLK_LD: 6, LD_SP_HL: 6, LD_A_iNN: 5, LD_A_iRP: 4, INC_R: 8, DEC_RP: 8, LD_iRP_A: 4,
        CB_ROT_R: 4, ACC: 4, NOP: 3, INC_iHL: 3, DEC_R: 8, DJNZ: 6, OUT_N_A: 2, EI: 2, CB_BIT_R: 2, XCB_ROT: 2, HALT: 2, RET_CC: 3, IN_A_N: 2 };
    const HOT_MIN = 8;
    const procOrder = (skip = []) => NAMES.filter(n => !skip.includes(n)).map((n, k) => ({ n, k, w: Math.max(HOT[n] ?? 0, HOT_MIN) })).sort((a, b) => b.w - a.w || a.k - b.k);
    // 命令の種類の番号 → 順位（skip した種類は、どの順位でもない値）
    const procRank = (skip = []) => { const o = procOrder(skip), r = new Uint32Array(NAMES.length).fill(o.length); o.forEach((x, k) => { r[CLS[x.n]] = k; }); return r; };
    const procTree = (lut, skip = [], ind = '            ') => {
        const list = procOrder(skip);
        const go = (lo, hi, ind) => {       // 順位 lo 〜 hi − 1
            if (hi - lo === 1) return `${ind}{      // ${list[lo].n}\n${emitProc(DEF[list[lo].n], lut, ind + '    ')}${ind}}\n`;
            // 重みの合計が半分ずつに近くなる所で分ける
            let tot = 0; for (let k = lo; k < hi; k++) tot += list[k].w;
            let acc = 0, h = lo + 1, best = Infinity;
            for (let k = lo; k < hi - 1; k++) { acc += list[k].w; const d = Math.abs(2 * acc - tot); if (d < best) { best = d; h = k + 1; } }
            return `${ind}if (cls < ${h}u) {\n${go(lo, h, ind + '    ')}${ind}} else {\n${go(h, hi, ind + '    ')}${ind}}\n`;
        };
        return go(0, list.length, ind);
    };

    // ---------------------------------------------------------------- 精密版: 段の機械
    // 段の並びを、番号のついた操作の列に直す。step = 次に実行する操作の番号（バスサイクルを出したら、その次の番号を覚えて戻る）
    // 使う側が用意するもの: 変数 step / cls / done / redo、次のサイクルを入れる変数 NXC（種類）NXA（番地）NXD（出すデータ）NXI（空きの T ステート数）
    //   NXC の番号は精密版のマシンサイクル: 0 M1、1 メモリ読み、2 メモリ書き、3 I/O 読み、4 I/O 書き、5 空き、7 割り込みの受け付け
    function flatten(steps, ops = []) {
        for (const st of steps) {
            if (st.k === 'code') ops.push({ k: 'c', c: st.c });
            else if (st.k === 'idle') { ops.push({ k: 'b', req: `NXC = 5u; NXI = ${st.n}u;` }); if (st.then) ops.push({ k: 'c', c: st.then }); }
            else if (st.k === 'bus') { ops.push({ k: 'b', req: `NXC = ${st.ty === 5 ? 7 : st.ty}u; NXA = ${st.a}; NXD = (${st.d}) & 0xffu;` }); if (st.then) ops.push({ k: 'c', c: st.then }); }
            else if (st.k === 'if') {
                const j = { k: 'j', cond: st.cond, to: 0 };
                ops.push(j);
                flatten(st.steps, ops);
                if (st.other) { const g = { k: 'g', to: 0 }; ops.push(g); j.to = ops.length; flatten(st.other, ops); g.to = ops.length; }
                else j.to = ops.length;
            }
            else if (st.k === 'disp') ops.push({ k: 'd', page: st.page });
        }
        return ops;
    }
    const procInt = emitProc(DEF.INT, '0u', '            ');

    // 全部の種類の操作を 1 本の列に並べる（番号は通し）。種類ごとの始まりの番号は、表の 1024 番から先に入れる
    const TICK = (() => {
        const ops = [], entry = [];
        for (const n of NAMES) { entry.push(ops.length); flatten(DEF[n]).forEach(o => ops.push({ ...o, base: entry[entry.length - 1] })); ops.push({ k: 'e', base: entry[entry.length - 1] }); }
        return { ops, entry, end: ops.length };
    })();
    // 使う側のループ: var gi = step（命令の始めは icDef[lut + 1024 + cls]）; 止まるまで switch gi を回す。
    //   gi が「終わり」（TICK.end）に来たら命令が終わっている（使う側が、記録と割り込みの受け付けを書く）
    function tickCases(lut) {
        return TICK.ops.map((o, i) => {
            const at = (k) => `${o.base + k}u`;
            const body = o.k === 'c' ? `${o.c} gi = ${i + 1}u;`
                : o.k === 'b' ? `${o.req} step = ${i + 1}u; run = false;`
                : o.k === 'j' ? `if (${o.cond}) { gi = ${i + 1}u; } else { gi = ${at(o.to)}; }`
                : o.k === 'g' ? `gi = ${at(o.to)};`
                : o.k === 'e' ? `gi = ${TICK.end}u;`
                : `OP = DIN; cls = icDef[${lut} + ${256 * o.page}u + OP]; gi = icDef[${lut} + 1024u + cls];`;
            return `                        case ${i}u { ${body} }`;
        }).join('\n');
    }

    // ---------------------------------------------------------------- 逆アセンブル: mem(番地) → バイト。返り値 { len, bytes, text }
    function disasm(mem, pc) {
        const hex = (v, n = 2) => v.toString(16).toUpperCase().padStart(n, '0');
        let len = 0;
        const next = () => mem((pc + len++) & 0xffff) & 0xff;
        const n8 = () => `${hex(next())}h`, n16 = () => { const l = next(), h = next(); return `${hex(l | (h << 8), 4)}h`; };
        const rel = () => { const d = next(); return `${hex((pc + len + (d < 128 ? d : d - 256)) & 0xffff, 4)}h`; };
        const R = ['B', 'C', 'D', 'E', 'H', 'L', '(HL)', 'A'], RPn = ['BC', 'DE', 'HL', 'SP'], RP2n = ['BC', 'DE', 'HL', 'AF'];
        const CCn = ['NZ', 'Z', 'NC', 'C', 'PO', 'PE', 'P', 'M'], ALU = ['ADD A,', 'ADC A,', 'SUB ', 'SBC A,', 'AND ', 'XOR ', 'OR ', 'CP '];
        const ROT = ['RLC', 'RRC', 'RL', 'RR', 'SLA', 'SRA', 'SLL', 'SRL'];
        let idx = '', text;
        let op = next();
        while (op === 0xdd || op === 0xfd) { idx = op === 0xdd ? 'IX' : 'IY'; op = next(); if (len > 4) break; }
        const hl = idx || 'HL';
        let disp = null;
        const mem8 = () => { if (!idx) return '(HL)'; if (disp === null) { const d = next(); disp = `(${idx}${d < 128 ? '+' : '-'}${hex(d < 128 ? d : 256 - d)}h)`; } return disp; };
        const r8 = (r, usesMem) => (r === 6 ? mem8() : idx && !usesMem && (r === 4 || r === 5) ? idx + 'HL'[r - 4] : R[r]);
        const rp = (p) => (p === 2 ? hl : RPn[p]), rp2 = (p) => (p === 2 ? hl : RP2n[p]);
        const x = op >> 6, y = (op >> 3) & 7, z = op & 7, p = y >> 1, q = y & 1;
        if (op === 0xcb) {
            const m = idx ? mem8() : null;
            const o = next(), ox = o >> 6, oy = (o >> 3) & 7, oz = o & 7;
            const t = m ?? R[oz];
            text = ox === 0 ? `${ROT[oy]} ${t}` : `${['', 'BIT', 'RES', 'SET'][ox]} ${oy},${t}`;
            if (m && oz !== 6 && ox !== 1) text += `,${R[oz]}`;
        } else if (op === 0xed) {
            const o = next(), ox = o >> 6, oy = (o >> 3) & 7, oz = o & 7, op2 = oy >> 1, oq = oy & 1;
            text = `DB EDh,${hex(o)}h`;
            if (ox === 1) {
                if (oz === 0) text = oy === 6 ? 'IN (C)' : `IN ${R[oy]},(C)`;
                else if (oz === 1) text = oy === 6 ? 'OUT (C),0' : `OUT (C),${R[oy]}`;
                else if (oz === 2) text = `${oq ? 'ADC' : 'SBC'} HL,${RPn[op2]}`;
                else if (oz === 3) text = oq ? `LD ${RPn[op2]},(${n16()})` : `LD (${n16()}),${RPn[op2]}`;
                else if (oz === 4) text = 'NEG';
                else if (oz === 5) text = oy === 1 ? 'RETI' : 'RETN';
                else if (oz === 6) text = `IM ${[0, 0, 1, 2][oy & 3]}`;
                else text = ['LD I,A', 'LD R,A', 'LD A,I', 'LD A,R', 'RRD', 'RLD', 'NOP', 'NOP'][oy];
            } else if (ox === 2 && oz <= 3 && oy >= 4) text = [['LDI', 'CPI', 'INI', 'OUTI'], ['LDD', 'CPD', 'IND', 'OUTD'], ['LDIR', 'CPIR', 'INIR', 'OTIR'], ['LDDR', 'CPDR', 'INDR', 'OTDR']][oy - 4][oz];
        } else if (x === 0) {
            if (z === 0) text = y === 0 ? 'NOP' : y === 1 ? "EX AF,AF'" : y === 2 ? `DJNZ ${rel()}` : y === 3 ? `JR ${rel()}` : `JR ${CCn[y - 4]},${rel()}`;
            else if (z === 1) text = q ? `ADD ${hl},${rp(p)}` : `LD ${rp(p)},${n16()}`;
            else if (z === 2) text = ['LD (BC),A', 'LD A,(BC)', 'LD (DE),A', 'LD A,(DE)'][y] ?? (y === 4 ? `LD (${n16()}),${hl}` : y === 5 ? `LD ${hl},(${n16()})` : y === 6 ? `LD (${n16()}),A` : `LD A,(${n16()})`);
            else if (z === 3) text = `${q ? 'DEC' : 'INC'} ${rp(p)}`;
            else if (z === 4) text = `INC ${r8(y, false)}`;
            else if (z === 5) text = `DEC ${r8(y, false)}`;
            else if (z === 6) { const t = r8(y, false); text = `LD ${t},${n8()}`; }
            else text = ['RLCA', 'RRCA', 'RLA', 'RRA', 'DAA', 'CPL', 'SCF', 'CCF'][y];
        } else if (x === 1) {
            if (op === 0x76) text = 'HALT';
            else { const usesMem = y === 6 || z === 6; const a = r8(y, usesMem), b = r8(z, usesMem); text = `LD ${a},${b}`; }
        } else if (x === 2) text = `${ALU[y]}${r8(z, false)}`;
        else {
            if (z === 0) text = `RET ${CCn[y]}`;
            else if (z === 1) text = q ? ['RET', 'EXX', `JP (${hl})`, `LD SP,${hl}`][p] : `POP ${rp2(p)}`;
            else if (z === 2) text = `JP ${CCn[y]},${n16()}`;
            else if (z === 3) text = [null, null, null, null, `EX (SP),${hl}`, 'EX DE,HL', 'DI', 'EI'][y] ?? (y === 0 ? `JP ${n16()}` : y === 2 ? `OUT (${n8()}),A` : `IN A,(${n8()})`);
            else if (z === 4) text = `CALL ${CCn[y]},${n16()}`;
            else if (z === 5) text = q ? `CALL ${n16()}` : `PUSH ${rp2(p)}`;
            else if (z === 6) text = `${ALU[y]}${n8()}`;
            else text = `RST ${hex(y * 8)}h`;
        }
        const bytes = [];
        for (let i = 0; i < len; i++) bytes.push(mem((pc + i) & 0xffff) & 0xff);
        return { len, bytes, text };
    }

    // 状態の語の数（精密版の icState での Z80 の持ち分）と、その並び（X から）:
    //   0〜7 = B C D E H L F A、8 = PC、9 = 引き継ぎの印、10 = OP、11 = マシンサイクル、12 = 半周期の番号、13 = 段、14 = アドレス、15 = 出すデータ、16 = 読んだデータ、
    //   17 = WZ、18 = 前の刻みの CLK、19 = HALT、20 = 命令の種類、21 = 空きの T ステート数、22 = 実行し終えた命令の数、23 = 実行中の命令の番地、24〜87 = 実行の記録、
    //   88 = SP、89 = IX、90 = IY、91 / 92 = 裏レジスタ（B C D E / H L F A を 8 ビットずつ詰めたもの）、93 = RI、94 = RR、95 = IFF、96 = IDX、97 = TT
    const STATE_WORDS = 104;
    global.SimZ80 = { CLS, NAMES, DEF, table, wgslCore, procCases, procTree, procRank, procInt, tickCases, tickEnd: () => TICK.end, tickEntry: (name) => TICK.entry[CLS[name]], disasm, STATE_WORDS };
})(typeof window !== 'undefined' ? window : globalThis);
