// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 8088 の命令の定義。sim/z80.js と同じ形で、ここに 1 回だけ書き、エンジン用の WGSL を組み立てる:
//   - 精密版（sim/engine.js、刻み）: バスサイクルが終わるたびに次のサイクルを決める段の機械（tickCases）と、足を動かす関数（wgslTick の icI88）
//   - まっすぐなコード（procCases）: 命令ごとに、バスサイクルの関数を順に呼ぶ形。命令の照合（tools/check_i88_ops.js）と、高速版に載せるときに使う
// 命令は「段」の並びで書く。段 = バスサイクル 1 回と、その後に動かすコード（WGSL の断片）。
//   FETCH(コード)        CS:IP から 1 バイト読んで IP を進める        RD(番地, コード) / WR(番地, 値, コード)   メモリの読み書き（番地は 20 ビット）
//   IN(番地, コード) / OUT(番地, 値, コード)   I/O               INTA(コード)                              割り込みの受け付けのサイクル
//   IDLE(クロック数, コード)  バスを使わないクロック            C(コード)                                 コードだけ
//   IF(条件, 段の並び, 偽のときの段の並び)   WHILE(条件, 段の並び)   DISP(ページ)（読んだバイトを命令コードにして、そのページの命令へ）   REDISP(ページ)（同じ命令コードのまま、別のページの命令へ）
// 最初の命令コードの読み出しと IP の +1 はエンジンがやる。ModR/M のある命令は、まず PRE_MRM（ModR/M と変位を読んで番地を決める）を通り、ページ 1 の種類へ移る。
// 実物との違い:
//   - 先読みのキュー（4 バイト）は持たない。命令のバイトは、要るときに 1 サイクル（4 クロック）かけて読む。バスサイクルの形は実物と同じだが、命令ごとの所要クロックは近似
//   - ワードの読み書きは 2 サイクル（8088 なので実物も同じ）。アドレスの上位 4 本（A16〜A19）は、サイクルの間ずっとアドレスを出す（実物は T2 から状態 S3〜S6 に変わる）
//   - 見ている足は CLK、RESET、READY、INTR、NMI、/TEST。HOLD と最大モード（MN/MX# = Low）は無い。TF（1 命令ずつの割り込み）は無い
//   - 文書にない命令: 60h〜6Fh は 70h〜7Fh と同じ、C0h / C1h / C8h / C9h は C2h / C3h / CAh / CBh と同じ、D6h は SALC、0Fh は POP CS、シフトの /6 は SETMO（全部のビットを 1 にする）、
//     REP の付いた IDIV は商の符号が逆になる（実物の動き）
// コードの断片から使えるもの（wgslCore に定義。組み立てるとき、名前には i8_ が付く = Z80 の定義と同じシェーダーに入れてもぶつからない）:
//   AX CX DX BX SP BP SI DI（読む関数）と wAX wCX wDX wSP wSI wDI、R16 / W16（番号 0〜7 = AX CX DX BX SP BP SI DI）、R8 / W8（0〜7 = AL CL DL BL AH CH DH BH）、
//   RW / WW（幅を選ぶ）、SES SCS SSS SDS（セグメント）と SEG / WSEG（0〜3 = ES CS SS DS）、IP FL、MRM EA ESEG DISP（ModR/M と番地）、TT TU PV（作業用）、
//   LIN（セグメントとオフセット → 20 ビットの番地）、DSEG（セグメントの前置を見て決める）、alu incdec shift muldiv bcd flagop cond loopc szp sx sdelta、
//   段の機械の中では y z W REG（命令コードと ModR/M を分けたもの）
(function (global) {
    'use strict';
    const bus = (ty, a, d, then) => ({ k: 'bus', ty, a, d, then });
    const FETCH = (then = '') => bus(0, 'LIN(SCS, IP)', '0u', `IP = (IP + 1u) & 0xffffu; ${then}`);
    const RD = (a, then = '') => bus(1, a, '0u', then);
    const WR = (a, d, then = '') => bus(2, a, d, then);
    const IN = (a, then = '') => bus(3, a, '0u', then);
    const OUT = (a, d, then = '') => bus(4, a, d, then);
    const INTA = (then = '') => bus(7, '0u', '0u', then);
    const IDLE = (n, then = '') => ({ k: 'idle', n: typeof n === 'number' ? `${n}u` : n, then });
    const C = (c) => ({ k: 'code', c });
    const IF = (cond, steps, other = null) => ({ k: 'if', cond, steps: steps.flat(Infinity), other: other ? other.flat(Infinity) : null });
    const WHILE = (cond, steps) => ({ k: 'while', cond, steps: steps.flat(Infinity) });
    const DISP = (page) => ({ k: 'disp', page, keep: false });
    const REDISP = (page) => ({ k: 'disp', page, keep: true });
    const IMM16 = (then = '') => [FETCH('TU = DIN;'), FETCH(`TU = TU | (DIN << 8u); ${then}`)];
    // 幅（W）に合わせた即値を TU に読む
    const IMMW = (then = '') => [FETCH('TU = DIN;'), IF('W', [FETCH('TU = TU | (DIN << 8u);')]), ...(then ? [C(then)] : [])];
    // メモリのオペランド（ESEG:EA）を TT に読む / 値を書く。w = 幅の条件（WGSL の式）
    const wide = (w, st) => (w === 'true' ? [st] : w === 'false' ? [] : [IF(w, [st])]);
    const RDM = (w, then = '') => [RD('LIN(ESEG, EA)', 'TT = DIN;'), ...wide(w, RD('LIN(ESEG, EA + 1u)', 'TT = TT | (DIN << 8u);')), ...(then ? [C(then)] : [])];
    const WRM = (w, v) => [WR('LIN(ESEG, EA)', v), ...wide(w, WR('LIN(ESEG, EA + 1u)', `(${v}) >> 8u`))];
    // r/m のオペランド（レジスタかメモリ）
    const RDRM = (w, then = '') => IF('MRM >= 0xc0u', [C(`TT = RW(MRM & 7u, ${w}); ${then}`)], RDM(w, then));
    const WRRM = (w, v) => IF('MRM >= 0xc0u', [C(`WW(MRM & 7u, ${v}, ${w});`)], WRM(w, v));
    // スタック。PUSH は SP を先に減らしてから値を決める（PUSH SP は減らした後の値を積む = 8088 の動き）
    const PUSH = (expr) => [C(`wSP(SP() - 2u); PV = (${expr}) & 0xffffu;`), WR('LIN(SSS, SP())', 'PV'), WR('LIN(SSS, SP() + 1u)', 'PV >> 8u')];
    const POP = (then = '') => [RD('LIN(SSS, SP())', 'TT = DIN;'), RD('LIN(SSS, SP() + 1u)', `TT = TT | (DIN << 8u); wSP(SP() + 2u); ${then}`)];
    // 割り込みの手続き（番号は TU）: フラグ、CS、IP を積み、IF と TF を下ろして、表（番号 × 4）から飛び先を読む
    const INTSEQ = [...PUSH('FL | 0xf002u'), C('FL = FL & 0xfffffcffu;'), ...PUSH('SCS'), ...PUSH('IP'),
        RD('TU * 4u', 'TT = DIN;'), RD('TU * 4u + 1u', 'TT = TT | (DIN << 8u);'), RD('TU * 4u + 2u', 'PV = DIN;'), RD('TU * 4u + 3u', 'SCS = PV | (DIN << 8u); IP = TT;')];
    // 文字列の命令。REP が付いていれば CX が 0 になるまで繰り返す。zc = ZF も見る（CMPS、SCAS）。繰り返しの途中で割り込みが来ていたら、命令の頭（前置バイト）へ戻して終わる
    const STR = (body, zc) => [C('LP = 1u;'), WHILE('LP != 0u && !(REPF != 0u && CX() == 0u)', [...body,
        C(`if (REPF == 0u) { LP = 0u; } else { wCX(CX() - 1u); ${zc ? 'if (((FL >> 6u) & 1u) != (REPF & 1u)) { LP = 0u; } ' : ''}if (LP != 0u && CX() != 0u && IRQP != 0u) { IP = IPC; LP = 0u; } }`)])];
    const SRC = (then) => [RD('LIN(DSEG(3u), SI())', 'TT = DIN;'), IF('W', [RD('LIN(DSEG(3u), SI() + 1u)', 'TT = TT | (DIN << 8u);')]), ...(then ? [C(then)] : [])];
    const DSTR = (then) => [RD('LIN(SES, DI())', 'TU = DIN;'), IF('W', [RD('LIN(SES, DI() + 1u)', 'TU = TU | (DIN << 8u);')]), ...(then ? [C(then)] : [])];
    const DSTW = (v) => [WR('LIN(SES, DI())', v), IF('W', [WR('LIN(SES, DI() + 1u)', `(${v}) >> 8u`)])];
    const JREL = 'IP = (IP + TU) & 0xffffu;';

    // ---------------------------------------------------------------- 命令の種類
    const D0 = {
        NOP: [],
        // ModR/M と変位を読み、番地（EA）とセグメント（ESEG）を決めて、ページ 1 の種類へ
        PRE_MRM: [FETCH('MRM = DIN; DISP = 0u;'), IF('(MRM & 0xc0u) == 0x40u', [FETCH('DISP = sx(DIN);')]),
            IF('(MRM & 0xc0u) == 0x80u || (MRM & 0xc7u) == 6u', [FETCH('DISP = DIN;'), FETCH('DISP = DISP | (DIN << 8u);')]), C('eaCalc();'), REDISP(1)],
        // ---- 00h〜3Fh
        ALU_RM: [RDRM('W'), IF('(OP & 2u) != 0u', [C('{ let r = alu(y, RW(REG, W), TT, W); if (y != 7u) { WW(REG, r, W); } }')],
            [C('TT = alu(y, TT, RW(REG, W), W);'), IF('y != 7u', [WRRM('W', 'TT')])])],
        ALU_A_I: [...IMMW('{ let r = alu(y, RW(0u, W), TU, W); if (y != 7u) { WW(0u, r, W); } }')],
        PUSH_SEG: [...PUSH('SEG(y & 3u)')],
        POP_SEG: [...POP('WSEG(y & 3u, TT); INH = 1u;')],
        PFX_SEG: [C('SEGO = (y & 3u) + 1u;'), FETCH(), DISP(0)],
        BCD: [C('bcd(y & 3u);')],
        // ---- 40h〜7Fh
        INCDEC_R16: [C('W16(z, incdec(R16(z), (OP & 8u) != 0u, true));')],
        PUSH_R16: [...PUSH('R16(z)')],
        POP_R16: [...POP('W16(z, TT);')],
        JCC: [FETCH('TU = sx(DIN);'), IF('cond(OP & 0xfu)', [IDLE(4, JREL)])],
        // ---- 80h〜8Fh
        GRP1: [RDRM('W'), IF('OP == 0x81u', [...IMM16()], [FETCH('TU = select(DIN, sx(DIN), OP == 0x83u);')]), C('TT = alu(REG, TT, TU, W);'), IF('REG != 7u', [WRRM('W', 'TT')])],
        TEST_RM_R: [RDRM('W', '_ = alu(4u, TT, RW(REG, W), W);')],
        XCHG_RM_R: [RDRM('W'), C('TU = RW(REG, W); WW(REG, TT, W);'), WRRM('W', 'TU')],
        MOV_RM_R: [C('TT = RW(REG, W);'), WRRM('W', 'TT')],
        MOV_R_RM: [RDRM('W', 'WW(REG, TT, W);')],
        MOV_RM_S: [C('TT = SEG(REG & 3u);'), WRRM('true', 'TT')],
        LEA: [C('W16(REG, EA);')],
        MOV_S_RM: [RDRM('true', 'WSEG(REG & 3u, TT); INH = 1u;')],
        POP_RM: [...POP('TU = TT;'), WRRM('true', 'TU')],
        // ---- 90h〜9Fh
        XCHG_AX_R: [C('{ let t = R16(z); W16(z, AX()); wAX(t); }')],
        CBW: [C('wAX(sx(AX() & 0xffu));')],
        CWD: [C('wDX(select(0u, 0xffffu, (AX() & 0x8000u) != 0u));')],
        CALL_FAR: [...IMM16('TT = TU;'), ...IMM16('EA = TU;'), ...PUSH('SCS'), ...PUSH('IP'), C('IP = TT; SCS = EA;')],
        WAIT: [IF('(PINS & 0x20u) != 0u', [IDLE(1, 'IP = IPC;')])],
        PUSHF: [...PUSH('FL | 0xf002u')],
        POPF: [...POP('FL = TT & 0xfd5u;')],
        SAHF: [C('FL = (FL & 0xffffff00u) | ((AX() >> 8u) & 0xd5u);')],
        LAHF: [C('W8(4u, (FL & 0xd5u) | 2u);')],
        // ---- A0h〜AFh
        MOV_A_MOFF: [...IMM16('EA = TU; ESEG = DSEG(3u);'), ...RDM('W', 'WW(0u, TT, W);')],
        MOV_MOFF_A: [...IMM16('EA = TU; ESEG = DSEG(3u); TT = RW(0u, W);'), ...WRM('W', 'TT')],
        MOVS: STR([...SRC(''), ...DSTW('TT'), C('wSI(SI() + sdelta(W)); wDI(DI() + sdelta(W));')], false),
        CMPS: STR([...SRC(''), ...DSTR('_ = alu(7u, TT, TU, W); wSI(SI() + sdelta(W)); wDI(DI() + sdelta(W));')], true),
        TEST_A_I: [...IMMW('_ = alu(4u, RW(0u, W), TU, W);')],
        STOS: STR([C('TT = RW(0u, W);'), ...DSTW('TT'), C('wDI(DI() + sdelta(W));')], false),
        LODS: STR([...SRC('WW(0u, TT, W); wSI(SI() + sdelta(W));')], false),
        SCAS: STR([...DSTR('_ = alu(7u, RW(0u, W), TU, W); wDI(DI() + sdelta(W));')], true),
        // ---- B0h〜CFh
        MOV_R8_I: [FETCH('W8(z, DIN);')],
        MOV_R16_I: [...IMM16('W16(z, TU);')],
        RET: [...POP('IP = TT;')],
        RET_I: [...IMM16(), ...POP('IP = TT; wSP(SP() + TU);')],
        RETF: [...POP('PV = TT;'), ...POP('IP = PV; SCS = TT;')],
        RETF_I: [...IMM16('EA = TU;'), ...POP('PV = TT;'), ...POP('IP = PV; SCS = TT; wSP(SP() + EA);')],
        LXS: [...RDM('true'), RD('LIN(ESEG, EA + 2u)', 'TU = DIN;'), RD('LIN(ESEG, EA + 3u)', 'TU = TU | (DIN << 8u); W16(REG, TT); WSEG(select(0u, 3u, OP == 0xc5u), TU);')],
        MOV_RM_I: [...IMMW(), WRRM('W', 'TU')],
        INT3: [C('TU = 3u;'), ...INTSEQ],
        INT_N: [FETCH('TU = DIN;'), ...INTSEQ],
        INTO: [IF('(FL & 0x800u) != 0u', [C('TU = 4u;'), ...INTSEQ])],
        IRET: [...POP('PV = TT;'), ...POP('EA = TT;'), ...POP('IP = PV; SCS = EA; FL = TT & 0xfd5u;')],
        // ---- D0h〜DFh
        GRP2: [RDRM('W'), C('TU = select(1u, CX() & 0xffu, (OP & 2u) != 0u); TT = shift(REG, TT, TU, W);'), IF('(OP & 2u) != 0u && TU != 0u', [IDLE('TU * 4u')]), WRRM('W', 'TT')],
        AAM: [FETCH('TU = DIN;'), IF('TU == 0u', [C('TU = 0u; FL = (FL & 0xfffff72au) | 0x44u;'), ...INTSEQ], [IDLE(60, '{ let al = AX() & 0xffu; let r = ((al / TU) << 8u) | (al % TU); wAX(r); FL = (FL & 0xffffff3bu) | szp(r, false); }')])],
        AAD: [FETCH('{ let r = alu(0u, AX() & 0xffu, ((AX() >> 8u) * DIN) & 0xffu, false); wAX(r & 0xffu); }'), IDLE(40)],
        SALC: [C('W8(0u, select(0u, 0xffu, (FL & 1u) != 0u));')],
        XLAT: [RD('LIN(DSEG(3u), BX() + (AX() & 0xffu))', 'W8(0u, DIN);')],
        ESC: [IF('MRM < 0xc0u', [RD('LIN(ESEG, EA)')])],
        // ---- E0h〜EFh
        LOOPX: [FETCH('TU = sx(DIN); if (OP != 0xe3u) { wCX(CX() - 1u); }'), IF('loopc()', [IDLE(4, JREL)])],
        IN_A: [IF('(OP & 8u) == 0u', [FETCH('EA = DIN;')], [C('EA = DX();')]), IN('EA', 'TT = DIN;'), IF('W', [IN('EA + 1u', 'TT = TT | (DIN << 8u);')]), C('WW(0u, TT, W);')],
        OUT_A: [IF('(OP & 8u) == 0u', [FETCH('EA = DIN;')], [C('EA = DX();')]), OUT('EA', 'AX()'), IF('W', [OUT('EA + 1u', 'AX() >> 8u')])],
        CALL_REL: [...IMM16(), ...PUSH('IP'), C(JREL)],
        JMP_REL: [...IMM16(JREL)],
        JMP_FAR: [...IMM16('TT = TU;'), ...IMM16('IP = TT; SCS = TU;')],
        JMP_SHORT: [FETCH('TU = sx(DIN);'), IDLE(3, JREL)],
        // ---- F0h〜FFh
        PFX_LOCK: [FETCH(), DISP(0)],
        PFX_REP: [C('REPF = OP & 3u;'), FETCH(), DISP(0)],
        HLT: [C('HALT = 1u;')],
        FLAGOP: [C('flagop(OP);')],
        GRP3: [RDRM('W'), IF('REG < 2u', [...IMMW('_ = alu(4u, TT, TU, W);')],
            [IF('REG < 4u', [C('if (REG == 2u) { TT = ~TT & select(0xffu, 0xffffu, W); } else { TT = alu(5u, 0u, TT, W); }'), WRRM('W', 'TT')],
                [IDLE('select(70u, 120u, W)', 'TU = muldiv(REG, TT, W);'), IF('TU != 0u', [C('TU = 0u;'), ...INTSEQ])])])],
        GRP45: [IF('REG < 2u', [RDRM('W'), C('TT = incdec(TT, REG == 1u, W);'), WRRM('W', 'TT')],
            [IF('REG == 2u', [RDRM('true'), C('TU = TT;'), ...PUSH('IP'), C('IP = TU;')],
                [IF('REG == 4u', [RDRM('true', 'IP = TT;')],
                    [IF('REG >= 6u', [RDRM('true'), ...PUSH('select(TT, R16(MRM & 7u), MRM >= 0xc0u)')],      // PUSH SP は、減らした後の値を積む
                        [...RDM('true'), RD('LIN(ESEG, EA + 2u)', 'TU = DIN;'), RD('LIN(ESEG, EA + 3u)', 'TU = TU | (DIN << 8u); EA = TT;'),
                            IF('REG == 3u', [...PUSH('SCS'), ...PUSH('IP')]), C('IP = EA; SCS = TU;')])])])])],
        // ---- 割り込みの受け付け（エンジンが、命令の終わりに選ぶ）。INTR は受け付けのサイクルを 2 回出して、2 回目に番号を読む
        INT_HW: [INTA(), INTA('TU = DIN;'), ...INTSEQ],
        INT_NMI: [C('TU = 2u;'), ...INTSEQ],
    };
    const DEF = Object.fromEntries(Object.entries(D0).map(([n, s]) => [n, s.flat(Infinity)]));
    const NAMES = Object.keys(DEF);
    const CLS = Object.fromEntries(NAMES.map((n, i) => [n, i]));

    // ---------------------------------------------------------------- 命令コード → 種類（2 ページ × 256: 0 = 最初、1 = ModR/M を読んだ後）。そのあとに、種類ごとの段の始まり
    const hasMrm = (op) => (op < 0x40 && (op & 7) < 4) || (op >= 0x80 && op <= 0x8f) || (op >= 0xc4 && op <= 0xc7) || (op >= 0xd0 && op <= 0xd3) || (op >= 0xd8 && op <= 0xdf) || op === 0xf6 || op === 0xf7 || op === 0xfe || op === 0xff;
    function classOf(op) {
        const lo = op & 7;
        if (op < 0x40) {
            if (lo < 4) return 'ALU_RM';
            if (lo < 6) return 'ALU_A_I';
            if (op < 0x20) return lo === 6 ? 'PUSH_SEG' : 'POP_SEG';
            return lo === 6 ? 'PFX_SEG' : 'BCD';
        }
        if (op < 0x50) return 'INCDEC_R16';
        if (op < 0x58) return 'PUSH_R16';
        if (op < 0x60) return 'POP_R16';
        if (op < 0x80) return 'JCC';
        if (op < 0x84) return 'GRP1';
        if (op < 0x90) return ['TEST_RM_R', 'TEST_RM_R', 'XCHG_RM_R', 'XCHG_RM_R', 'MOV_RM_R', 'MOV_RM_R', 'MOV_R_RM', 'MOV_R_RM', 'MOV_RM_S', 'LEA', 'MOV_S_RM', 'POP_RM'][op - 0x84];
        if (op < 0x98) return op === 0x90 ? 'NOP' : 'XCHG_AX_R';
        if (op < 0xa0) return ['CBW', 'CWD', 'CALL_FAR', 'WAIT', 'PUSHF', 'POPF', 'SAHF', 'LAHF'][op - 0x98];
        if (op < 0xb0) return ['MOV_A_MOFF', 'MOV_A_MOFF', 'MOV_MOFF_A', 'MOV_MOFF_A', 'MOVS', 'MOVS', 'CMPS', 'CMPS', 'TEST_A_I', 'TEST_A_I', 'STOS', 'STOS', 'LODS', 'LODS', 'SCAS', 'SCAS'][op - 0xa0];
        if (op < 0xb8) return 'MOV_R8_I';
        if (op < 0xc0) return 'MOV_R16_I';
        if (op < 0xd0) return ['RET_I', 'RET', 'RET_I', 'RET', 'LXS', 'LXS', 'MOV_RM_I', 'MOV_RM_I', 'RETF_I', 'RETF', 'RETF_I', 'RETF', 'INT3', 'INT_N', 'INTO', 'IRET'][op - 0xc0];
        if (op < 0xd4) return 'GRP2';
        if (op < 0xd8) return ['AAM', 'AAD', 'SALC', 'XLAT'][op - 0xd4];
        if (op < 0xe0) return 'ESC';
        if (op < 0xe4) return 'LOOPX';
        if (op < 0xf0) return ['IN_A', 'IN_A', 'OUT_A', 'OUT_A', 'CALL_REL', 'JMP_REL', 'JMP_FAR', 'JMP_SHORT', 'IN_A', 'IN_A', 'OUT_A', 'OUT_A'][op - 0xe4];
        return ['PFX_LOCK', 'PFX_LOCK', 'PFX_REP', 'PFX_REP', 'HLT', 'FLAGOP', 'GRP3', 'GRP3', 'FLAGOP', 'FLAGOP', 'FLAGOP', 'FLAGOP', 'FLAGOP', 'FLAGOP', 'GRP45', 'GRP45'][op - 0xf0];
    }
    const TABN = 512;
    function table() {
        const t = new Uint32Array(TABN + NAMES.length);
        for (let op = 0; op < 256; op++) { const c = CLS[classOf(op)]; t[op] = hasMrm(op) ? CLS.PRE_MRM : c; t[256 + op] = c; }
        TICK.entry.forEach((e, c) => { t[TABN + c] = e; });
        return t;
    }

    // ---------------------------------------------------------------- 共通の WGSL（レジスタと演算）
    const core = /* wgsl */ `
// ---- 8088 のレジスタと演算（sim/i8088.js が組み立てた）
var<private> g0: u32;           // AX | CX << 16
var<private> g1: u32;           // DX | BX << 16
var<private> g2: u32;           // SP | BP << 16
var<private> g3: u32;           // SI | DI << 16
var<private> SES: u32; var<private> SCS: u32; var<private> SSS: u32; var<private> SDS: u32;
var<private> IP: u32; var<private> FL: u32; var<private> MRM: u32; var<private> EA: u32; var<private> ESEG: u32; var<private> DISP: u32;
var<private> TT: u32; var<private> TU: u32; var<private> PV: u32; var<private> LP: u32; var<private> SEGO: u32; var<private> REPF: u32; var<private> INH: u32;
var<private> OP: u32; var<private> DIN: u32; var<private> HALT: u32; var<private> IPC: u32; var<private> IRQP: u32; var<private> PINS: u32;
fn R16(r: u32) -> u32 { let w = select(select(g0, g1, (r & 2u) != 0u), select(g2, g3, (r & 2u) != 0u), r >= 4u); return (w >> ((r & 1u) * 16u)) & 0xffffu; }
fn W16(r: u32, v: u32) {
    let s = (r & 1u) * 16u; let m = ~(0xffffu << s); let x = (v & 0xffffu) << s; let k = r >> 1u;
    g0 = select(g0, (g0 & m) | x, k == 0u); g1 = select(g1, (g1 & m) | x, k == 1u); g2 = select(g2, (g2 & m) | x, k == 2u); g3 = select(g3, (g3 & m) | x, k == 3u);
}
fn R8(r: u32) -> u32 { let w = select(g0, g1, (r & 2u) != 0u); return (w >> ((r & 1u) * 16u + (r >> 2u) * 8u)) & 0xffu; }
fn W8(r: u32, v: u32) {
    let s = (r & 1u) * 16u + (r >> 2u) * 8u; let m = ~(0xffu << s); let x = (v & 0xffu) << s; let hi = (r & 2u) != 0u;
    g0 = select((g0 & m) | x, g0, hi); g1 = select(g1, (g1 & m) | x, hi);
}
fn RW(r: u32, w: bool) -> u32 { return select(R8(r), R16(r), w); }
fn WW(r: u32, v: u32, w: bool) { if (w) { W16(r, v); } else { W8(r, v); } }
fn AX() -> u32 { return g0 & 0xffffu; }
fn CX() -> u32 { return g0 >> 16u; }
fn DX() -> u32 { return g1 & 0xffffu; }
fn BX() -> u32 { return g1 >> 16u; }
fn SP() -> u32 { return g2 & 0xffffu; }
fn BP() -> u32 { return g2 >> 16u; }
fn SI() -> u32 { return g3 & 0xffffu; }
fn DI() -> u32 { return g3 >> 16u; }
fn wAX(v: u32) { g0 = (g0 & 0xffff0000u) | (v & 0xffffu); }
fn wCX(v: u32) { g0 = (g0 & 0xffffu) | ((v & 0xffffu) << 16u); }
fn wDX(v: u32) { g1 = (g1 & 0xffff0000u) | (v & 0xffffu); }
fn wSP(v: u32) { g2 = (g2 & 0xffff0000u) | (v & 0xffffu); }
fn wSI(v: u32) { g3 = (g3 & 0xffff0000u) | (v & 0xffffu); }
fn wDI(v: u32) { g3 = (g3 & 0xffffu) | ((v & 0xffffu) << 16u); }
// セグメント: 0 ES、1 CS、2 SS、3 DS
fn SEG(s: u32) -> u32 { return select(select(SES, SCS, s == 1u), select(SSS, SDS, s == 3u), s >= 2u); }
fn WSEG(s: u32, v: u32) {
    let x = v & 0xffffu;
    SES = select(SES, x, s == 0u); SCS = select(SCS, x, s == 1u); SSS = select(SSS, x, s == 2u); SDS = select(SDS, x, s == 3u);
}
fn LIN(sg: u32, off: u32) -> u32 { return ((sg << 4u) + (off & 0xffffu)) & 0xfffffu; }
// データの番地に使うセグメント。前置バイトがあればそれ、無ければ既定（def）
fn DSEG(def: u32) -> u32 { return select(SEG(def), SEG((SEGO + 3u) & 3u), SEGO != 0u); }
fn sx(d: u32) -> u32 { return (d & 0xffu) | select(0u, 0xff00u, (d & 0x80u) != 0u); }
fn se8(v: u32) -> i32 { return bitcast<i32>((v & 0xffu) << 24u) >> 24u; }
fn se16(v: u32) -> i32 { return bitcast<i32>((v & 0xffffu) << 16u) >> 16u; }
// 文字列の命令で SI / DI に足す値（DF で向きが変わる）
fn sdelta(w: bool) -> u32 { return select(select(1u, 2u, w), select(0xffffu, 0xfffeu, w), (FL & 0x400u) != 0u); }
// ModR/M から番地を決める（変位は DISP に読んである）。BP を使う形は SS、ほかは DS
fn eaCalc() {
    let rm = MRM & 7u;
    let md = MRM >> 6u;
    var base = 0u;
    var stk = false;
    switch rm {
        case 0u { base = BX() + SI(); }
        case 1u { base = BX() + DI(); }
        case 2u { base = BP() + SI(); stk = true; }
        case 3u { base = BP() + DI(); stk = true; }
        case 4u { base = SI(); }
        case 5u { base = DI(); }
        case 6u { if (md != 0u) { base = BP(); stk = true; } }
        default { base = BX(); }
    }
    EA = (base + DISP) & 0xffffu;
    ESEG = DSEG(select(3u, 2u, stk));
}
// フラグ: bit 0 CF、2 PF、4 AF、6 ZF、7 SF、8 TF、9 IF、10 DF、11 OF
fn szp(r: u32, w: bool) -> u32 {
    let v = r & select(0xffu, 0xffffu, w);
    return select(0u, 0x40u, v == 0u) | select(0u, 0x80u, (v & select(0x80u, 0x8000u, w)) != 0u) | select(4u, 0u, (countOneBits(v & 0xffu) & 1u) == 1u);
}
// 演算 op: 0 ADD、1 OR、2 ADC、3 SBB、4 AND、5 SUB、6 XOR、7 CMP。結果を返し、フラグを決める（CMP も結果を返す。書くかどうかは呼ぶ側）
fn alu(op: u32, a0: u32, b0: u32, w: bool) -> u32 {
    let m = select(0xffu, 0xffffu, w);
    let s = select(0x80u, 0x8000u, w);
    let a = a0 & m; let b = b0 & m; let c = FL & 1u;
    var r = 0u; var f = 0u;
    switch op {
        case 0u, 2u {
            r = a + b + select(0u, c, op == 2u);
            f = select(0u, 1u, r > m) | ((a ^ b ^ r) & 0x10u) | select(0u, 0x800u, ((a ^ r) & (b ^ r) & s) != 0u);
        }
        case 3u, 5u, 7u {
            r = a - b - select(0u, c, op == 3u);
            f = select(0u, 1u, (r & (m + 1u)) != 0u) | ((a ^ b ^ r) & 0x10u) | select(0u, 0x800u, ((a ^ b) & (a ^ r) & s) != 0u);
        }
        case 1u { r = a | b; }
        case 4u { r = a & b; }
        default { r = a ^ b; }
    }
    r &= m;
    FL = (FL & 0xfffff72au) | f | szp(r, w);
    return r;
}
// INC / DEC（CF は変えない）
fn incdec(v0: u32, dec: bool, w: bool) -> u32 {
    let m = select(0xffu, 0xffffu, w);
    let s = select(0x80u, 0x8000u, w);
    let v = v0 & m;
    let r = select(v + 1u, v - 1u, dec) & m;
    FL = (FL & 0xfffff72bu) | ((v ^ r) & 0x10u) | select(0u, 0x800u, r == select(s, s - 1u, dec)) | szp(r, w);
    return r;
}
// 条件 c（Jcc の下 4 ビット）: 0 O、1 NO、2 B、3 NB、4 Z、5 NZ、6 BE、7 A、8 S、9 NS、A P、B NP、C L、D GE、E LE、F G
fn cond(c: u32) -> bool {
    let cf = (FL & 1u) != 0u; let zf = (FL & 0x40u) != 0u; let sf = (FL & 0x80u) != 0u; let pf = (FL & 4u) != 0u; let ov = (FL & 0x800u) != 0u;
    var t = false;
    switch (c >> 1u) {
        case 0u { t = ov; }
        case 1u { t = cf; }
        case 2u { t = zf; }
        case 3u { t = cf || zf; }
        case 4u { t = sf; }
        case 5u { t = pf; }
        case 6u { t = sf != ov; }
        default { t = (sf != ov) || zf; }
    }
    return t != ((c & 1u) != 0u);
}
// LOOPNE（E0h）、LOOPE（E1h）、LOOP（E2h）、JCXZ（E3h）の飛ぶ条件（CX は減らした後）
fn loopc() -> bool {
    let zf = (FL & 0x40u) != 0u;
    let nz = CX() != 0u;
    return select(select(nz && !zf, nz && zf, OP == 0xe1u), select(nz, !nz, OP == 0xe3u), OP >= 0xe2u);
}
// 回転とシフト。op: 0 ROL、1 ROR、2 RCL、3 RCR、4 SHL、5 SHR、6（SHL と同じ）、7 SAR。n = 回数（8088 は回数を切り詰めない）。1 ビットずつ n 回やる（実物のマイクロコードと同じ進め方）
fn shift(op: u32, v0: u32, n: u32, w: bool) -> u32 {
    if (n == 0u) { return v0; }
    let m = select(0xffu, 0xffffu, w);
    let s = select(0x80u, 0x8000u, w);
    var v = v0 & m;
    var cf = FL & 1u;
    for (var i = 0u; i < n; i++) {
        switch op {
            case 0u { let c = u32((v & s) != 0u); v = ((v << 1u) | c) & m; cf = c; }
            case 1u { let c = v & 1u; v = (v >> 1u) | select(0u, s, c != 0u); cf = c; }
            case 2u { let c = u32((v & s) != 0u); v = ((v << 1u) | cf) & m; cf = c; }
            case 3u { let c = v & 1u; v = (v >> 1u) | select(0u, s, cf != 0u); cf = c; }
            case 5u { cf = v & 1u; v = v >> 1u; }
            case 7u { cf = v & 1u; v = (v >> 1u) | (v & s); }
            case 6u { cf = 0u; v = m; }      // SETMO（文書にない）: 全部のビットを 1 にする
            default { cf = u32((v & s) != 0u); v = (v << 1u) & m; }
        }
    }
    let left = (op & 1u) == 0u;
    let top = u32((v & s) != 0u);
    let nxt = u32((v & (s >> 1u)) != 0u);
    let ov = select(top ^ nxt, top ^ cf, left);
    var f = (FL & 0xfffff7feu) | cf | (ov << 11u);
    if (op >= 4u) { f = (f & 0xffffff2bu) | szp(v, w) | select(0u, v & 0x10u, left); }
    FL = f;
    return v;
}
// 掛け算と割り算（F6h / F7h の /4〜/7: MUL、IMUL、DIV、IDIV）。返り値 1 = 割り算の誤り（割り込み 0）
fn muldiv(op: u32, v: u32, w: bool) -> u32 {
    let ax = AX(); let dx = DX();
    var fl = FL & 0xfffff7feu;
    switch op {
        case 4u {
            if (w) { let r = ax * (v & 0xffffu); wAX(r); wDX(r >> 16u); if ((r >> 16u) != 0u) { fl |= 0x801u; } }
            else { let r = (ax & 0xffu) * (v & 0xffu); wAX(r); if ((r >> 8u) != 0u) { fl |= 0x801u; } }
            FL = fl;
        }
        case 5u {
            if (w) { let r = se16(ax) * se16(v); let u = bitcast<u32>(r); wAX(u); wDX(u >> 16u); if (r != se16(u)) { fl |= 0x801u; } }
            else { let r = se8(ax) * se8(v); let u = bitcast<u32>(r); wAX(u); if (r != se8(u)) { fl |= 0x801u; } }
            FL = fl;
        }
        case 6u {
            if (w) {
                let d = v & 0xffffu;
                if (d == 0u) { return 1u; }
                let n = (dx << 16u) | ax;
                let q = n / d;
                if (q > 0xffffu) { return 1u; }
                wAX(q); wDX(n % d);
            } else {
                let d = v & 0xffu;
                if (d == 0u) { return 1u; }
                let q = ax / d;
                if (q > 0xffu) { return 1u; }
                wAX(q | ((ax % d) << 8u));
            }
        }
        default {
            if (w) {
                let d = se16(v);
                if (d == 0) { return 1u; }
                let n = bitcast<i32>((dx << 16u) | ax);
                let q = n / d; let r = n % d;
                if (q > 32767 || q < -32767) { return 1u; }
                wAX(bitcast<u32>(select(q, -q, REPF != 0u))); wDX(bitcast<u32>(r));
            } else {
                let d = se8(v);
                if (d == 0) { return 1u; }
                let n = se16(ax);
                let q = n / d; let r = n % d;
                if (q > 127 || q < -127) { return 1u; }
                wAX((bitcast<u32>(select(q, -q, REPF != 0u)) & 0xffu) | ((bitcast<u32>(r) & 0xffu) << 8u));
            }
        }
    }
    return 0u;
}
// 10 進の補正。k: 0 DAA、1 DAS、2 AAA、3 AAS
fn bcd(k: u32) {
    let al = AX() & 0xffu; let ah = AX() >> 8u;
    let cf = (FL & 1u) != 0u; let af = (FL & 0x10u) != 0u;
    let lo = (al & 0xfu) > 9u || af;
    if (k < 2u) {
        let hi = al > select(0x99u, 0x9fu, af) || cf;
        let adj = select(0u, 6u, lo) + select(0u, 0x60u, hi);
        let r = select(al + adj, al - adj, k == 1u) & 0xffu;
        W8(0u, r);
        FL = (FL & 0xffffff2au) | select(0u, 0x10u, lo) | select(0u, 1u, hi) | szp(r, false);
    } else {
        let d = select(0u, 6u, lo); let e = select(0u, 1u, lo);
        let nl = select(al + d, al - d, k == 3u) & 0xfu;
        let nh = select(ah + e, ah - e, k == 3u) & 0xffu;
        wAX((nh << 8u) | nl);
        FL = (FL & 0xffffffeeu) | select(0u, 0x11u, lo);
    }
}
// フラグを 1 つ変える命令: F5h CMC、F8h CLC、F9h STC、FAh CLI、FBh STI（次の命令が終わるまで割り込みを受けない）、FCh CLD、FDh STD
fn flagop(op: u32) {
    switch op {
        case 0xf5u { FL = FL ^ 1u; }
        case 0xf8u { FL = FL & 0xfffffffeu; }
        case 0xf9u { FL = FL | 1u; }
        case 0xfau { FL = FL & 0xfffffdffu; }
        case 0xfbu { FL = FL | 0x200u; INH = 1u; }
        case 0xfcu { FL = FL & 0xfffffbffu; }
        default { FL = FL | 0x400u; }
    }
}
`;
    // 名前に i8_ を付ける（Z80 の定義や、エンジンの側の名前とぶつからないように）
    const GLOBALS = ['g0', 'g1', 'g2', 'g3', 'SES', 'SCS', 'SSS', 'SDS', 'IP', 'FL', 'MRM', 'EA', 'ESEG', 'DISP', 'TT', 'TU', 'PV', 'LP', 'SEGO', 'REPF', 'INH', 'OP', 'DIN', 'HALT', 'IPC', 'IRQP', 'PINS',
        'R16', 'W16', 'R8', 'W8', 'RW', 'WW', 'AX', 'CX', 'DX', 'BX', 'SP', 'BP', 'SI', 'DI', 'wAX', 'wCX', 'wDX', 'wSP', 'wSI', 'wDI', 'SEG', 'WSEG', 'LIN', 'DSEG', 'sx', 'se8', 'se16', 'sdelta', 'eaCalc',
        'szp', 'alu', 'incdec', 'cond', 'loopc', 'shift', 'muldiv', 'bcd', 'flagop'];
    const NS_RE = new RegExp(`\\b(${GLOBALS.join('|')})\\b`, 'g');
    const ns = (src) => src.replace(NS_RE, 'i8_$1');
    const wgslCore = ns(core);
    // 段の機械 / まっすぐなコードの、1 周ごとに決め直す値
    const LETS = 'let y = (i8_OP >> 3u) & 7u; let z = i8_OP & 7u; let W = (i8_OP & 1u) != 0u; let REG = (i8_MRM >> 3u) & 7u;';

    // ---------------------------------------------------------------- まっすぐなコード
    // 使う側が用意するもの: fn i8bus0 〜 i8bus4 / i8bus7(addr, dout) -> u32（サイクルの種類ごと。返り値 = 取り込んだ値）、fn i8idle(n)、fn i8step()（繰り返す命令の 1 回ごと）、procCases(true) のときは i8step の代わりに変数 i8rep、変数 cls / again、表 → 種類の関数 i8cls(page)
    // rep = true のとき（高速版）: 繰り返し（WHILE）を、その場の輪にしない。1 回ぶんを実行して、まだ続くなら「同じ命令をもう 1 回」（again = true、i8rep = 1）と頼んで戻る。
    //   使う側は、命令を選ぶ輪の頭で後回しの書き込みを片づけられる（片づける処理を、繰り返しの中に 1 つずつ持たなくて済むので、シェーダーが小さくなる）。
    //   WHILE が命令の最後の段で、その前が計算だけ（バスサイクルなし）のときに限る。前の計算は、2 回目からは飛ばす（i8rep で見分ける）
    function emitProc(steps, ind, rep = false) {
        let s = '';
        if (rep && steps.some(st => st.k === 'while')) {
            const w = steps[steps.length - 1], pre = steps.slice(0, -1);
            if (w.k !== 'while' || pre.some(st => st.k !== 'code') || JSON.stringify(w.steps).includes('"k":"while"') || JSON.stringify(w.steps).includes('"k":"disp"')) throw new Error('i8088: この形の繰り返しは、高速版に出せない');
            return `${ind}if (i8rep == 0u) {\n${emitProc(pre, ind + '    ')}${ind}}\n${ind}i8rep = 0u;\n${ind}if (${w.cond}) {\n${emitProc(w.steps, ind + '    ')}${ind}    if (${w.cond}) { again = true; i8rep = 1u; }\n${ind}}\n`;
        }
        for (const st of steps) {
            if (st.k === 'code') s += `${ind}${st.c}\n`;
            else if (st.k === 'idle') s += `${ind}i8idle(${st.n});${st.then ? ` { ${st.then} }` : ''}\n`;
            else if (st.k === 'bus') s += `${ind}${st.ty === 2 || st.ty === 4 ? '_ = ' : 'DIN = '}i8bus${st.ty}(${st.a}, ${st.d});${st.then ? ` { ${st.then} }` : ''}\n`;
            else if (st.k === 'if') s += `${ind}if (${st.cond}) {\n${emitProc(st.steps, ind + '    ')}${ind}}${st.other ? ` else {\n${emitProc(st.other, ind + '    ')}${ind}}` : ''}\n`;
            else if (st.k === 'while') s += `${ind}while (${st.cond}) {\n${ind}    i8step();\n${emitProc(st.steps, ind + '    ')}${ind}}\n`;      // i8step = 繰り返しの 1 回ごとに呼ぶ（高速版が、後回しにした書き込みをここで片づける）
            else if (st.k === 'disp') s += `${ind}${st.keep ? '' : 'OP = DIN; '}cls = i8cls(${st.page}u); again = true;\n`;
        }
        return s;
    }
    const procCases = (rep = false) => ns(NAMES.filter(n => DEF[n].length).map(n => `            case ${CLS[n]}u {      // ${n}\n${emitProc(DEF[n], '                ', rep)}            }\n`).join(''));

    // ---------------------------------------------------------------- 精密版: 段の機械
    function flatten(steps, ops = []) {
        for (const st of steps) {
            if (st.k === 'code') ops.push({ k: 'c', c: st.c });
            else if (st.k === 'idle') { ops.push({ k: 'b', req: `NXC = 5u; NXI = ${st.n};` }); if (st.then) ops.push({ k: 'c', c: st.then }); }
            else if (st.k === 'bus') { ops.push({ k: 'b', req: `NXC = ${st.ty}u; NXA = ${st.a}; NXD = (${st.d}) & 0xffu;` }); if (st.then) ops.push({ k: 'c', c: st.then }); }
            else if (st.k === 'if') {
                const j = { k: 'j', cond: st.cond, to: 0 };
                ops.push(j);
                flatten(st.steps, ops);
                if (st.other) { const g = { k: 'g', to: 0 }; ops.push(g); j.to = ops.length; flatten(st.other, ops); g.to = ops.length; }
                else j.to = ops.length;
            }
            else if (st.k === 'while') {
                const at = ops.length, j = { k: 'j', cond: st.cond, to: 0 };
                ops.push(j);
                flatten(st.steps, ops);
                ops.push({ k: 'g', to: at });
                j.to = ops.length;
            }
            else if (st.k === 'disp') ops.push({ k: 'd', page: st.page, keep: st.keep });
        }
        return ops;
    }
    const TICK = (() => {
        const ops = [], entry = [];
        for (const n of NAMES) { entry.push(ops.length); flatten(DEF[n]).forEach(o => ops.push({ ...o, base: entry[entry.length - 1] })); ops.push({ k: 'e', base: entry[entry.length - 1] }); }
        return { ops, entry, end: ops.length };
    })();
    function tickCases(lut) {
        return ns(TICK.ops.map((o, i) => {
            const at = (k) => `${o.base + k}u`;
            const body = o.k === 'c' ? `${o.c} gi = ${i + 1}u;`
                : o.k === 'b' ? `${o.req} step = ${i + 1}u; run = false;`
                : o.k === 'j' ? `if (${o.cond}) { gi = ${i + 1}u; } else { gi = ${at(o.to)}; }`
                : o.k === 'g' ? `gi = ${at(o.to)};`
                : o.k === 'e' ? `gi = ${TICK.end}u;`
                : `${o.keep ? '' : 'OP = DIN; '}cls = icDef[${lut} + ${256 * o.page}u + OP]; gi = icDef[${lut} + ${TABN}u + cls];`;
            return `                        case ${i}u { ${body} }`;
        }).join('\n'));
    }

    // ---------------------------------------------------------------- 精密版の IC の関数（sim/engine.js が組み込む）
    // 入力 bit 0 = CLK、1 = RESET、2 = READY、3 = INTR、4 = NMI、5 = /TEST、8〜15 = AD0〜AD7
    // 出力 bit 0〜7 = AD0〜AD7、8〜19 = A8〜A19、20 = ALE、21 = /DEN、22 = DT/R#、23 = IO/M#、24 = /RD、25 = /WR、26 = /INTA
    // 1 サイクル = 4 クロック。半クロックの番号 h（0 = T1 の始まりの立ち下がり）と足の動きは、バスサイクルを流す部品（sim/dev.js の icBusm）と同じ:
    //   h 0〜1 AD にアドレス、ALE は h 0。読み: /RD h 2〜5、/DEN h 3〜5、h 6 の縁で取り込む。書き: データ h 2〜7、/WR h 2〜5、/DEN h 1〜6。READY は T3 の立ち上がりで見て、Low なら 1 クロック待つ
    // サイクルの種類: 0 = 命令の読み出し、1 = メモリ読み、2 = メモリ書き、3 = I/O 読み、4 = I/O 書き、5 = バスを使わないクロック、6 = リセット中、7 = 割り込みの受け付け
    // 状態（X から）: 0 = 前の CLK | 0x80000000（初期化済み）、1 = サイクルの種類、2 = h、3 = 段（0xffff = 命令コードを読んでいる）、4 = 番地、5 = 出すデータ、6 = 読んだデータ、7 = 空きのクロック数、
    //   8 = HLT 中、9 = 引き継ぎの印（予約）、10 = 命令コード、11 = 命令の種類、12 = 実行し終えた命令の数、13 = 実行中の命令の番地（CS << 16 | IP）、
    //   14〜17 = AX | CX << 16、DX | BX << 16、SP | BP << 16、SI | DI << 16、18 = ES | CS << 16、19 = SS | DS << 16、20 = IP、21 = フラグ、22 = ModR/M、23 = EA、24 = ESEG、25 = TT、26 = TU、
    //   27 = セグメントの前置 | REP << 8 | 割り込みの保留 << 16 | 繰り返しの印 << 24、28 = NMI（bit 0 前の値、bit 1 縁を見た）、29 = 命令の頭の IP、30 = PV、31 = DISP、
    //   32〜95 = 実行の記録（輪になった 64 個。CS << 16 | IP）
    //   高速版（sim/proc.js）だけが使う: 96 = 今の時刻（半周期の数）、97 = ここまで進めと言われた時刻、98 = 障害で止まった印、99 = 初期化済み
    const STATE_WORDS = 100;
    const LOG = 32;
    const wgslTick = () => ns(/* wgsl */ `
${wgslCore}
fn icI88(X: u32, lutStart: u32, inb: u32, first: bool) -> vec2<u32> {
    let clk = inb & 1u;
    let w0 = icState[X];
    var prev = w0 & 1u;
    var cyc = icState[X + 1u]; var h = icState[X + 2u]; var step = icState[X + 3u]; var addr = icState[X + 4u]; var dout = icState[X + 5u];
    var din = icState[X + 6u]; var idle = icState[X + 7u]; var nmi = icState[X + 28u];
    var rst = false;
    if (first || (w0 & 0x80000000u) == 0u) { prev = clk; rst = true; }
    let edge = clk != prev;
    if (edge) {
        let nl = (inb >> 4u) & 1u;
        nmi = (nmi & 2u) | select(0u, 2u, nl == 1u && (nmi & 1u) == 0u) | nl;
        if (((inb >> 1u) & 1u) == 1u) { rst = true; }
    }
    if (rst) {
        // リセット: CS = FFFFh、ほかは 0。離してから 4 クロックあとに FFFF0h から読み始める
        for (var i = 8u; i < 32u; i++) { icState[X + i] = 0u; }
        icState[X + 18u] = 0xffff0000u;
        cyc = 6u; h = 0u; step = 0u; addr = 0xffff0u; dout = 0u; din = 0u; idle = 1u; nmi = nmi & 1u;
    } else if (edge) {
        if (cyc == 6u) {
            if (clk == 0u) {
                h++;
                if (h >= 4u) {
                    let cs = icState[X + 18u] >> 16u; let ip = icState[X + 20u];
                    cyc = 0u; h = 0u; step = 0xffffu; addr = ((cs << 4u) + ip) & 0xfffffu;
                    icState[X + 13u] = (cs << 16u) | ip; icState[X + 29u] = ip; icState[X + 20u] = (ip + 1u) & 0xffffu;
                }
            }
        } else {
            if (cyc != 5u && h == 4u && clk == 1u && ((inb >> 2u) & 1u) == 0u) { h = 2u; }      // READY が Low: 待ちを 1 クロック足す
            h++;
            if (h == 6u && (cyc == 0u || cyc == 1u || cyc == 3u || cyc == 7u)) { din = (inb >> 8u) & 0xffu; }
            var len = 8u;
            if (cyc == 5u) { len = 2u * max(idle, 1u); }
            if (h >= len) {
                // サイクルが終わった。レジスタを手元に写し、命令の種類と段から、次のサイクルを決める
                g0 = icState[X + 14u]; g1 = icState[X + 15u]; g2 = icState[X + 16u]; g3 = icState[X + 17u];
                SES = icState[X + 18u] & 0xffffu; SCS = icState[X + 18u] >> 16u; SSS = icState[X + 19u] & 0xffffu; SDS = icState[X + 19u] >> 16u;
                IP = icState[X + 20u]; FL = icState[X + 21u]; MRM = icState[X + 22u]; EA = icState[X + 23u]; ESEG = icState[X + 24u]; TT = icState[X + 25u]; TU = icState[X + 26u];
                let pf = icState[X + 27u];
                SEGO = pf & 0xffu; REPF = (pf >> 8u) & 0xffu; INH = (pf >> 16u) & 0xffu; LP = pf >> 24u;
                IPC = icState[X + 29u]; PV = icState[X + 30u]; DISP = icState[X + 31u]; OP = icState[X + 10u]; HALT = icState[X + 8u]; DIN = din; PINS = inb;
                IRQP = u32((nmi & 2u) != 0u || ((inb & 8u) != 0u && (FL & 0x200u) != 0u));
                var cls = icState[X + 11u]; var nlog = icState[X + 12u]; var ipc = icState[X + 13u];
                var NXC = 0u; var NXA = 0u; var NXD = 0u; var NXI = 1u;
                var done = false;
                let wasHalt = HALT;
                if (step == 0xffffu) { OP = DIN; cls = icDef[lutStart + OP]; step = icDef[lutStart + ${TABN}u + cls]; SEGO = 0u; REPF = 0u; INH = 0u; }
                var gi = step; var run = true;
                for (var g = 0u; g < 400u && run; g++) {
                    ${LETS}
                    switch gi {
${tickCases('lutStart')}
                        default {
                            // 命令が 1 つ終わった: 記録に足す。NMI の縁か、INTR（IF が立っていて、保留でないとき）があれば受け付ける。HLT 中は 1 クロックずつ待つ
                            let isInt = cls == ${CLS.INT_HW}u || cls == ${CLS.INT_NMI}u;
                            if (!isInt && wasHalt == 0u && step != ${TICK.end}u) { icState[X + ${LOG}u + (nlog & 63u)] = ipc; nlog = nlog + 1u; }
                            if (!isInt && (nmi & 2u) != 0u) { nmi = nmi & 1u; HALT = 0u; cls = ${CLS.INT_NMI}u; gi = ${TICK.entry[CLS.INT_NMI]}u; }
                            else if (!isInt && INH == 0u && (PINS & 8u) != 0u && (FL & 0x200u) != 0u) { HALT = 0u; cls = ${CLS.INT_HW}u; gi = ${TICK.entry[CLS.INT_HW]}u; }
                            else if (HALT != 0u) { NXC = 5u; NXI = 1u; step = ${TICK.end}u; run = false; }
                            else { done = true; run = false; }
                        }
                    }
                }
                h = 0u;
                if (done) { cyc = 0u; addr = LIN(SCS, IP); ipc = (SCS << 16u) | IP; IPC = IP; IP = (IP + 1u) & 0xffffu; step = 0xffffu; }       // 次の命令
                else { cyc = NXC; if (NXC == 5u) { idle = NXI; } else { addr = NXA & 0xfffffu; dout = NXD; } }
                icState[X + 14u] = g0; icState[X + 15u] = g1; icState[X + 16u] = g2; icState[X + 17u] = g3;
                icState[X + 18u] = SES | (SCS << 16u); icState[X + 19u] = SSS | (SDS << 16u);
                icState[X + 20u] = IP; icState[X + 21u] = FL; icState[X + 22u] = MRM; icState[X + 23u] = EA; icState[X + 24u] = ESEG; icState[X + 25u] = TT; icState[X + 26u] = TU;
                icState[X + 27u] = (SEGO & 0xffu) | ((REPF & 0xffu) << 8u) | ((INH & 0xffu) << 16u) | (LP << 24u);
                icState[X + 29u] = IPC; icState[X + 30u] = PV; icState[X + 31u] = DISP; icState[X + 10u] = OP; icState[X + 8u] = HALT;
                icState[X + 11u] = cls; icState[X + 12u] = nlog; icState[X + 13u] = ipc;
            }
        }
    }
    icState[X] = clk | 0x80000000u;
    icState[X + 1u] = cyc; icState[X + 2u] = h; icState[X + 3u] = step; icState[X + 4u] = addr; icState[X + 5u] = dout; icState[X + 6u] = din; icState[X + 7u] = idle; icState[X + 28u] = nmi;
    // 足に出す値。制御線: bit 0 ALE、1 /DEN、2 DT/R#、3 IO/M#、4 /RD、5 /WR、6 /INTA。休みの間: ALE Low、ほかは High、IO/M# Low
    var ctl = 0x76u;
    var ad = 0u;
    var en = 0x07ffff00u;
    if (cyc <= 4u || cyc == 7u) {
        let wr = cyc == 2u || cyc == 4u;
        ctl = 0x72u | select(0u, 4u, wr) | select(0u, 8u, cyc == 3u || cyc == 4u);
        if (h == 0u) { ctl |= 1u; }
        if (wr) {
            if (h >= 1u && h <= 6u) { ctl &= 0x7du; }
            if (h >= 2u && h <= 5u) { ctl &= 0x5fu; }
            ad = select(dout, addr & 0xffu, h <= 1u);
            en |= 0xffu;
        } else {
            if (h >= 3u && h <= 5u) { ctl &= 0x7du; }
            if (h >= 2u && h <= 5u) { ctl &= select(0x6fu, 0x3fu, cyc == 7u); }
            ad = addr & 0xffu;
            if (h <= 1u && cyc != 7u) { en |= 0xffu; }
        }
    }
    return vec2<u32>(ad | (((addr >> 8u) & 0xfffu) << 8u) | (ctl << 20u), en);
}
`);

    // ---------------------------------------------------------------- 機械語を組み立てる小さな道具（確認用のプログラムを書くため。アセンブラではなく、バイトの並びにラベルを付けるだけ）
    //   const a = SimI88.asm(0x8000);  a.at('loop').db(0xe4, 0x10).rel8(0x75, 'loop').w(0xbe, 'msg') …  a.bytes()
    //   db(バイト…) = そのまま置く、w(バイト…, ラベルか数) = 最後に 16 ビットの値を置く、rel8(バイト…, ラベル) / rel16(バイト…, ラベル) = 最後に相対の飛び先を置く、str(文字列) = 文字と 0
    function asm(org = 0) {
        const out = [], labels = {}, fix = [];
        const api = {
            at: (name) => { if (name in labels) throw new Error(`ラベル ${name} が 2 回ある`); labels[name] = org + out.length; return api; },
            db: (...b) => { for (const v of b) out.push(v & 0xff); return api; },
            w: (...b) => { const v = b.pop(); api.db(...b); if (typeof v === 'string') { fix.push({ at: out.length, name: v, kind: 'abs' }); out.push(0, 0); } else out.push(v & 0xff, (v >> 8) & 0xff); return api; },
            rel8: (...b) => { const name = b.pop(); api.db(...b); fix.push({ at: out.length, name, kind: 'rel8' }); out.push(0); return api; },
            rel16: (...b) => { const name = b.pop(); api.db(...b); fix.push({ at: out.length, name, kind: 'rel16' }); out.push(0, 0); return api; },
            str: (s) => { for (const ch of s) out.push(ch.charCodeAt(0) & 0xff); out.push(0); return api; },
            here: () => org + out.length,
            label: (name) => labels[name],
            bytes: () => {
                for (const f of fix) {
                    if (!(f.name in labels)) throw new Error(`ラベル ${f.name} が無い`);
                    const t = labels[f.name];
                    if (f.kind === 'abs') { out[f.at] = t & 0xff; out[f.at + 1] = (t >> 8) & 0xff; }
                    else if (f.kind === 'rel8') { const d = t - (org + f.at + 1); if (d < -128 || d > 127) throw new Error(`${f.name} が遠すぎる（${d}）`); out[f.at] = d & 0xff; }
                    else { const d = t - (org + f.at + 2); out[f.at] = d & 0xff; out[f.at + 1] = (d >> 8) & 0xff; }
                }
                return Uint8Array.from(out);
            },
        };
        return api;
    }
    // 読み戻した状態から、レジスタと実行の記録を取り出す
    function regs(st, X) {
        const lo = (v) => v & 0xffff, hi = (v) => v >>> 16;
        const n = st[X + 12], log = [];
        for (let i = Math.max(0, n - 64); i < n; i++) { const e = st[X + LOG + (i & 63)]; log.push({ cs: e >>> 16, ip: e & 0xffff }); }
        return { ax: lo(st[X + 14]), cx: hi(st[X + 14]), dx: lo(st[X + 15]), bx: hi(st[X + 15]), sp: lo(st[X + 16]), bp: hi(st[X + 16]), si: lo(st[X + 17]), di: hi(st[X + 17]),
            es: lo(st[X + 18]), cs: hi(st[X + 18]), ss: lo(st[X + 19]), ds: hi(st[X + 19]), ip: st[X + 20], fl: st[X + 21] | 0xf002, halt: st[X + 8] !== 0, count: n, cyc: st[X + 1], log };
    }
    global.SimI88 = { CLS, NAMES, DEF, table, wgslCore, wgslTick, procCases, tickCases, tickEnd: () => TICK.end, tickEntry: (name) => TICK.entry[CLS[name]], tickOps: () => TICK.ops.length,
        LETS, TABN, STATE_WORDS, LOG, asm, regs, classOf, hasMrm };
})(typeof window !== 'undefined' ? window : globalThis);
