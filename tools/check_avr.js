// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// ATmega328P（sim/avr.js、高速版 sim/mcu.js）の確認の式。約 40 秒:
//   node tools/run_bench.mjs --file=tools/check_avr.js "--page=index.html?board=uno&nodraw" --wait=2500
// 1. 命令: 乱数で作ったプログラムを流し、1 命令ごとの結果と SREG を、ここに別の書き方で書いた計算（符号つきの整数で桁あふれを見る）と照らし合わせる。飛び先、スタック、クロック数も見る
// 2. Blink: 13 番の足が 1 秒ごとに変わる（回路内の時刻で測る）。眠らずに回る普通のスケッチの速さ（実時間の何倍か）
// 3. シリアル: 送った文字と、打った文字が返ること。 4. アナログ入力。 5. RESET
(async () => {
    const D = window.CircuitSimDebug, A = SimAvr, res = { ok: true, notes: [] }, bad = (m) => { res.ok = false; if (res.notes.length < 12) res.notes.push(m); };
    const f = SimEngine.flatten(D.lumped()), X = f.ic.ext[0].off, ad = await navigator.gpu.requestAdapter(), lim = {};
    for (const k of ['maxComputeWorkgroupStorageSize', 'maxStorageBufferBindingSize', 'maxBufferSize']) lim[k] = ad.limits[k];
    const dev = await ad.requestDevice({ requiredLimits: lim }), e = await SimEngine.createAvr(dev, f, { translate: false }), t = await SimEngine.createAvr(dev, f);      // e = 解釈実行だけ、t = 翻訳つき
    [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '停止')?.click();         // 画面のエンジンと GPU を取り合わない
    res.shaderMs = e.report.prepMs.shader;
    let seed = 12345; const rnd = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 4294967296 * n); };

    // ---- 1. 命令。基準の計算: R = 32 個の値、fl = { C, Z, N, V, S, H, T, I }
    const s8 = (v) => (v << 24) >> 24, s16 = (v) => (v << 16) >> 16;
    const REF = {
        put(m, r, V, C, H) { const f = m.fl; f.N = +(s8(r) < 0); f.Z = +((r & 255) === 0); if (V !== undefined) f.V = +V; if (C !== undefined) f.C = +C; if (H !== undefined) f.H = +H; f.S = f.N !== f.V ? 1 : 0; return r & 255; },
        add(m, a, b, c) { const t = s8(a) + s8(b) + c; return REF.put(m, a + b + c, t > 127 || t < -128, a + b + c > 255, (a & 15) + (b & 15) + c > 15); },
        sub(m, a, b, c, keep) { const t = s8(a) - s8(b) - c, z = m.fl.Z, r = REF.put(m, a - b - c, t > 127 || t < -128, a < b + c, (a & 15) < (b & 15) + c); if (keep) m.fl.Z = +(r === 0 && z === 1); return r; },
        word(m, a, b) { const r = a + b, w = r & 65535; const f = m.fl; f.N = +(s16(w) < 0); f.Z = +(w === 0); f.V = +(s16(a) + b > 32767 || s16(a) + b < -32768); f.C = +(r > 65535 || r < 0); f.S = +(f.N !== f.V); return w; },
        mul(m, p, sh) { const v = p & 65535; m.fl.C = v >> 15; const w = sh ? (v * 2) & 65535 : v; m.fl.Z = +(w === 0); m.R[0] = w & 255; m.R[1] = w >> 8; },
    };
    const run = (m, n, x, y) => {
        const R = m.R, F = m.fl, pair = (k) => R[k] | (R[k + 1] << 8), setp = (k, v) => { R[k] = v & 255; R[k + 1] = (v >> 8) & 255; };
        switch (n) {
            case 'ADD': R[x] = REF.add(m, R[x], R[y], 0); break; case 'ADC': R[x] = REF.add(m, R[x], R[y], F.C); break;
            case 'SUB': R[x] = REF.sub(m, R[x], R[y], 0); break; case 'SBC': R[x] = REF.sub(m, R[x], R[y], F.C, true); break;
            case 'CP': REF.sub(m, R[x], R[y], 0); break; case 'CPC': REF.sub(m, R[x], R[y], F.C, true); break;
            case 'SUBI': R[x] = REF.sub(m, R[x], y, 0); break; case 'SBCI': R[x] = REF.sub(m, R[x], y, F.C, true); break; case 'CPI': REF.sub(m, R[x], y, 0); break;
            case 'AND': R[x] = REF.put(m, R[x] & R[y], 0); break; case 'ANDI': R[x] = REF.put(m, R[x] & y, 0); break;
            case 'OR': R[x] = REF.put(m, R[x] | R[y], 0); break; case 'ORI': R[x] = REF.put(m, R[x] | y, 0); break;
            case 'EOR': R[x] = REF.put(m, R[x] ^ R[y], 0); break; case 'COM': R[x] = REF.put(m, 255 - R[x], 0, 1); break;
            case 'NEG': R[x] = REF.sub(m, 0, R[x], 0); break;
            case 'INC': R[x] = REF.put(m, R[x] + 1, R[x] === 127); break; case 'DEC': R[x] = REF.put(m, R[x] - 1, R[x] === 128); break;
            case 'SWAP': R[x] = ((R[x] % 16) * 16) + Math.floor(R[x] / 16); break;
            case 'ASR': case 'LSR': case 'ROR': { const c = R[x] % 2, r = n === 'ASR' ? (s8(R[x]) >> 1) & 255 : Math.floor(R[x] / 2) + (n === 'ROR' ? 128 * F.C : 0); R[x] = REF.put(m, r, (r > 127 ? 1 : 0) !== c, c); break; }
            case 'MOV': R[x] = R[y]; break; case 'LDI': R[x] = y; break; case 'MOVW': setp(x, pair(y)); break;
            case 'ADIW': setp(x, REF.word(m, pair(x), y)); break; case 'SBIW': setp(x, REF.word(m, pair(x), -y)); break;
            case 'MUL': REF.mul(m, R[x] * R[y]); break; case 'MULS': REF.mul(m, s8(R[x]) * s8(R[y])); break; case 'MULSU': REF.mul(m, s8(R[x]) * R[y]); break;
            case 'FMUL': REF.mul(m, R[x] * R[y], 1); break; case 'FMULS': REF.mul(m, s8(R[x]) * s8(R[y]), 1); break; case 'FMULSU': REF.mul(m, s8(R[x]) * R[y], 1); break;
            case 'BST': F.T = Math.floor(R[x] / 2 ** y) % 2; break; case 'BLD': R[x] = R[x] - ((R[x] >> y) & 1) * 2 ** y + F.T * 2 ** y; break;
            case 'BSET': F['CZNVSHT'[x]] = 1; break; case 'BCLR': F['CZNVSHT'[x]] = 0; break;
            default: throw new Error(n);
        }
    };
    const RR = ['ADD', 'ADC', 'SUB', 'SBC', 'CP', 'CPC', 'AND', 'OR', 'EOR', 'MOV', 'MUL'], RI = ['SUBI', 'SBCI', 'CPI', 'ANDI', 'ORI', 'LDI'], R1 = ['COM', 'NEG', 'INC', 'DEC', 'SWAP', 'ASR', 'LSR', 'ROR'], TW = new Set(['ADIW', 'SBIW', 'MUL', 'MULS', 'MULSU', 'FMUL', 'FMULS', 'FMULSU']);
    const ALL = [...RR, ...RI, ...R1, 'MOVW', 'ADIW', 'SBIW', 'MULS', 'MULSU', 'FMUL', 'FMULS', 'FMULSU', 'BST', 'BLD', 'BSET', 'BCLR'], edge = [0, 1, 127, 128, 129, 255, 15, 16];
    const seen = {}; let tested = 0;
    const lutOf = (bytes) => A.flash(bytes), regsOf = (st) => A.regs(st, X);
    for (let prog = 0; prog < 24; prog++) {
        // R16、R31、R30 は記録に使うので、相手にするのは 0〜15 と 17〜29。結果のレジスタと SREG を 1 命令ごとに RAM へ
        const a = A.asm(), m = { R: new Uint8Array(32), fl: { C: 0, Z: 0, N: 0, V: 0, S: 0, H: 0, T: 0, I: 0 } }, want = [];
        let cyc = 0;
        for (let k = 0; k < 32; k++) { const v = rnd(2) ? edge[rnd(8)] : rnd(256); a.op('LDI', 16, v).op('MOV', k, 16); m.R[k] = v; cyc += 2; if (k > 16) m.R[16] = v; }
        m.R[16] = m.R[31];
        for (let at = 0x100; at < 0x8f0; at += 4) {
            const n = ALL[rnd(ALL.length)], any = () => { let k; do k = rnd(30); while (k === 16); return k; }, hi = () => 17 + rnd(13);
            let x = any(), y = any(), w;
            if (RR.includes(n)) a.op(n, x, y);
            else if (RI.includes(n)) { x = hi(); y = rnd(2) ? edge[rnd(8)] : rnd(256); a.op(n, x, y); }
            else if (R1.includes(n)) a.op(n, x);
            else if (n === 'MOVW') { x = [0, 2, 4, 6, 8, 10, 12, 14, 18, 20, 22, 24, 26, 28][rnd(14)]; y = 2 * rnd(16); a.op(n, x, y); m.R[30] = m.R[30]; }
            else if (n === 'ADIW' || n === 'SBIW') { x = 24 + 2 * rnd(3); y = rnd(64); a.op(n, x, y); }
            else if (n === 'MULS') { x = hi(); y = hi(); a.word(0x0200 | ((x - 16) << 4) | (y - 16)); }
            else if (/MUL/.test(n)) { x = 17 + rnd(7); y = 17 + rnd(7); a.word({ MULSU: 0x0300, FMUL: 0x0308, FMULS: 0x0380, FMULSU: 0x0388 }[n] | ((x - 16) << 4) | (y - 16)); }
            else if (n === 'BST' || n === 'BLD') { y = rnd(8); a.op(n, x, y); }
            else { x = rnd(7); a.word((n === 'BSET' ? 0x9408 : 0x9488) | (x << 4)); }
            // MOVW と 2 項の命令が読む R16 は、直前の記録で書いた SREG
            run(m, n, x, y);
            seen[n] = (seen[n] ?? 0) + 1; tested++;
            const F = m.fl, sreg = F.C | (F.Z << 1) | (F.N << 2) | (F.V << 3) | (F.S << 4) | (F.H << 5) | (F.T << 6), d = /MUL/.test(n) ? 0 : /^B(SET|CLR)$/.test(n) ? 17 : x;
            a.op('IN', 16, 0x3f).op('STS', at, 16).op('STS', at + 1, d).op('STS', at + 2, d + 1 > 31 ? 31 : d + 1);
            m.R[16] = sreg;
            want.push([n, x, y, sreg, m.R[d], m.R[Math.min(31, d + 1)]]);
            cyc += (TW.has(n) ? 2 : 1) + 7;
        }
        a.at('end').op('RJMP', 'end');
        const end = a.label('end');
        e.burn(lutOf(a.bytes()));
        const st = (await e.run(cyc)).icState, g = regsOf(st);
        if (prog < 3) {                      // 翻訳の版でも同じ結果か
            t.setLog(false); await t.burn(lutOf(a.bytes())); if (!(await t.tuned()).on) bad('翻訳ができていない');
            const s2 = (await t.run(cyc)).icState; for (let j = X; j < X + A.LOG; j++) if (s2[j] !== st[j]) { bad(`翻訳と解釈実行の状態が違う: 語 ${j - X}（${prog}）`); break; }
        }
        want.forEach(([n, x, y, ...v], k) => { const got = [0, 1, 2].map(j => g.ram(0x100 + 4 * k + j)); if (got.join() !== v.join()) bad(`命令 ${n} ${x},${y}（${prog}-${k}）: 期待 ${v} 実際 ${got}`); });
        if (g.pc !== end || (g.cyc !== cyc)) bad(`クロック数: 期待 ${cyc}（番地 ${end}）、実際 ${g.cyc}（番地 ${g.pc}）`);
    }
    res.instructions = { tested, kinds: Object.keys(seen).length };

    // ---- 飛び越し、呼び出し、間接の読み書き、LPM
    {
        const a = A.asm(); let at = 0x200; const want = [], rec = (r, v) => { a.op('STS', at++, r); want.push(v); };
        a.op('LDI', 28, 0x00).op('LDI', 29, 0x03).op('LDI', 20, 0x5a).op('ST', 'Y+', 20).op('INC', 20).op('ST', 'Y+', 20); rec(28, 2);
        a.op('LD', 21, '-Y'); rec(21, 0x5b); rec(28, 1); a.word(0x8000 | (21 << 4) | 8 | 0).op('NOP'); rec(21, 0x5b);        // LDD r21, Y+0
        a.op('LDI', 28, 0).op('LDI', 29, 3).word(0xa800 | (22 << 4) | 8 | 1 | 0x0400).word(0x8000 | (22 << 4) | 8 | 1); rec(22, 0x5b);        // LDD r22, Y+41 → 読み直して Y+1
        a.op('LDI', 23, 7).word(0x8200 | (23 << 4) | 8 | 5).op('LDS', 24, 0x305); rec(24, 7);        // STD Y+5
        a.op('LDI', 25, 1).op('LDI', 26, 1).op('CPSE', 25, 26).op('JMP', 'ng').op('SBRC', 25, 1).op('JMP', 'ng').op('SBRS', 25, 0).op('RJMP', 'ng');
        a.op('CALL', 'fn').op('RCALL', 'fn').op('LDI', 30, 'lo:fn').op('LDI', 31, 'hi:fn').op('LSR', 31).op('ROR', 30).op('ICALL'); rec(27, 3); a.op('IN', 18, 0x3d); rec(18, 0xff);
        a.op('LDI', 30, 'lo:tab').op('LDI', 31, 'hi:tab').op('LPM', 18, 'Z+').op('LPM', 19, 'Z+'); rec(18, 0x41); rec(19, 0x42);
        a.op('LDI', 18, 0x77).op('PUSH', 18).op('POP', 19); rec(19, 0x77);
        a.op('SBI', 0x1e, 3).op('SBIS', 0x1e, 3).op('JMP', 'ng').op('SBIC', 0x1e, 2).op('JMP', 'ng').op('IN', 18, 0x1e); rec(18, 8); a.op('CBI', 0x1e, 3).op('IN', 18, 0x1e); rec(18, 0);
        // EEPROM: 書いて読み戻す。TIFR の書いて消すビット
        a.op('LDI', 18, 5).op('OUT', 0x21, 18).op('LDI', 18, 0xc3).op('OUT', 0x20, 18).op('SBI', 0x1f, 2).op('SBI', 0x1f, 1).at('ee').op('SBIC', 0x1f, 1).op('RJMP', 'ee').op('LDI', 18, 0).op('OUT', 0x20, 18).op('SBI', 0x1f, 0).op('IN', 18, 0x20); rec(18, 0xc3);
        a.op('LDI', 18, 0x99); rec(18, 0x99); a.at('end').op('RJMP', 'end').at('ng').op('LDI', 18, 0xee).op('STS', 0x2ff, 18).op('RJMP', 'end');
        a.at('fn').op('INC', 27).op('RET').at('tab').str('AB');
        e.burn(lutOf(a.bytes())); const g = regsOf((await e.run(80000)).icState);
        want.forEach((v, k) => { if (g.ram(0x200 + k) !== v) bad(`飛び越しと読み書き ${k} 番目: 期待 ${v} 実際 ${g.ram(0x200 + k)}`); });
        if (g.ram(0x2ff) === 0xee) bad('飛び越しの行き先が違う');
        res.control = want.length;
    }

    // ---- 2. Blink（翻訳の版）
    const use = async (bytes) => { t.setLog(false); await t.burn(lutOf(bytes)); const r = await t.tuned(); if (!r.on) bad('翻訳ができていない'); return r; };
    {
        const tune = await use(A.SKETCHES.Blink.hex), edges = []; let last = 0;
        for (let k = 0; k < 220; k++) { const o = await t.advance(1e7), v = (o.icState[X + A.W.OUT] >> 5) & 1; if (v !== last) { edges.push((k + 1) * 10); last = v; } }
        await t.run(1e6); const fast = await t.run(16e6), slow = (e.setLog(false), e.burn(lutOf(A.SKETCHES.Blink.hex)), await e.run(4e6));
        res.blink = { edgesMs: edges, tune, realtimeX: +(1000 / fast.ms).toFixed(2), interpretedX: +(250 / slow.ms).toFixed(2) };
        if (edges.length !== 3 || Math.abs(edges[1] - edges[0] - 1000) > 20 || Math.abs(edges[2] - edges[1] - 1000) > 20) bad(`Blink の周期が 1 秒ではない: ${edges}`);
        if (res.blink.realtimeX < 1) bad('実時間に届いていない');
    }
    // 翻訳の版と解釈実行の版で、区切りの長さを変えながら、状態を全部比べる（割り込みの入る時刻まで同じはず）
    for (const name of ['Blink', 'Serial']) {
        await use(A.SKETCHES[name].hex); e.burn(lutOf(A.SKETCHES[name].hex));
        for (let k = 0; k < 6; k++) { const n = 300000 + k * 7919, p = (await e.run(n)).icState, q = (await t.run(n)).icState; for (let j = X; j < X + A.LOG; j++) if (p[j] !== q[j]) { bad(`${name}: 翻訳と解釈実行の状態が違う: 語 ${j - X}（${k}）`); break; } }
    }
    // ---- 3. シリアル: 送った文字と、打った文字が返ること。そのあと RESET
    {
        await use(A.SKETCHES.Serial.hex); let text = ''; const step = async (n) => { for (let k = 0; k < n; k++) { await t.advance(5e7); text += String.fromCharCode(...t.fifos[0].take()); } };
        await step(25); t.fifos[0].send([...'abc'].map(c => c.charCodeAt(0))); await step(20); res.serial = text;
        if (text !== 'Hello from ATmega328P\r\ncount = 0\r\ncount = 1\r\nabccount = 2\r\n') bad('シリアルの文字が違う');
        text = ''; t.setInput(0, true); await step(3); if (text) bad('RESET の間に文字が出た');
        t.setInput(0, false); await step(3); res.afterReset = text; if (!text.startsWith('Hello')) bad('RESET で最初に戻らない');
    }
    // ---- 4. ADC: プルアップした A0、High を出した A1、何もつながない A2、内部の 1.1 V
    {
        const a = A.asm().op('LDI', 16, 2).op('OUT', 7, 16).op('LDI', 16, 3).op('OUT', 8, 16).op('LDI', 26, 0).op('LDI', 27, 1); 
        for (const ch of [0, 1, 2, 14]) a.op('LDI', 16, 0x40 | ch).op('STS', 0x7c, 16).op('LDI', 16, 0xc7).op('STS', 0x7a, 16).at(`w${ch}`).op('LDS', 16, 0x7a).op('SBRC', 16, 6).op('RJMP', `w${ch}`).op('LDS', 16, 0x78).op('ST', 'X+', 16).op('LDS', 16, 0x79).op('ST', 'X+', 16);
        a.at('end').op('RJMP', 'end'); await use(a.bytes()); const g = regsOf((await t.run(20000)).icState);
        res.adc = [0, 1, 2, 3].map(k => g.ram(0x100 + 2 * k) | (g.ram(0x101 + 2 * k) << 8)); if (res.adc.join() !== '1023,1023,0,225') bad(`ADC の値が違う: ${res.adc}`);
    }
    e.destroy(); t.destroy();
    return res;
})()
