// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// Z80 の命令を zexdoc（Frank Cringle の Z80 instruction exerciser、文書にあるフラグだけを見る版）で確かめる式。高速版（手続き単位）で走らせる。
// zexdoc.com はリポジトリに入れていない。手元に置いて、次のように渡す（tools/zexdoc_expr.mjs が、中身を式の先頭に埋め込む）:
//   node tools/zexdoc_expr.mjs <zexdoc.com の場所> > <一時ファイル>
//   node tools/run_bench.mjs --file=<一時ファイル>
// 回路は Z80 + 発振器（8 MHz）+ 62256（/CE = /MREQ、/OE = /RD、/WE = /WR。A15 はつながないので 0000h〜7FFFh が 8000h〜 にも見える）だけ。
// 基板を試験の数（67）だけ並べ、1 枚に 1 つずつ試験をやらせる（GPU の上で同時に進む。全部を順にやると 8 MHz で 97 分ぶん、並べると一番長い試験の分だけ）。
// CP/M の文字出力（CALL 5、C = 2 / 9）は、RAM の 6100h からに文字を書きためる小さなルーチンで受ける。0000h は HALT（終わったら止まる）。
// 結果: { ok, tests: [{ i, text, done, simSec }], failed: [...], wallSec, speed（実時間の何倍か、1 枚あたり） }
(async () => {
    const bin = Uint8Array.from(atob(globalThis.__ZEX), ch => ch.charCodeAt(0));
    const ONLY = globalThis.__ONLY ?? null, LIMIT_SEC = globalThis.__LIMIT ?? 1500;
    PacketSim.IC_MODELS['62256'].stateWords = 32768;
    const m = PacketSim.IC_MODELS, P = (num, net) => ({ num, net });
    const zp = [], rp = [];
    m.Z80.outputs.slice(0, 16).forEach((n, i) => zp.push(P(n, `/A${i}`)));
    m.Z80.bidir.forEach((n, i) => zp.push(P(n, `/D${i}`)));
    for (const [n, net] of [['6', '/CLK'], ['26', '/RESET'], ['24', '/WAIT'], ['16', '/INT'], ['17', '/NMI'], ['25', '/BUSREQ'], ['27', '/M1'], ['19', '/MREQ'], ['20', '/IORQ'], ['21', '/RD'], ['22', '/WR'],
        ['28', '/RFSH'], ['18', '/HALT'], ['23', '/BUSACK'], ['11', '/VDD'], ['29', '/GND']]) zp.push(P(n, net));
    m['62256'].inputs.slice(0, 15).forEach((n, i) => rp.push(P(n, `/A${i}`)));
    m['62256'].outputs.forEach((n, i) => rp.push(P(n, `/D${i}`)));
    for (const [n, net] of [['20', '/MREQ'], ['22', '/RD'], ['27', '/WR'], ['28', '/VDD'], ['14', '/GND']]) rp.push(P(n, net));
    const footprints = [
        { ref: 'U1', value: 'Z80', lib: 'Package_DIP:DIP-40_W15.24mm', pads: zp },
        { ref: 'U2', value: '62256', lib: 'Package_DIP:DIP-28_W15.24mm', pads: rp },
        { ref: 'X1', value: 'OSC_8MHz', lib: 'Oscillator:Oscillator_DIP-14', pads: [P('8', '/CLK'), P('14', '/VDD'), P('7', '/GND')] },
        ...['/RESET', '/WAIT', '/INT', '/NMI', '/BUSREQ'].map((net, i) => ({ ref: `R${i + 1}`, value: '10k', lib: 'Resistor_THT:R_Axial_DIN0207', pads: [P('1', '/VDD'), P('2', net)] })),
    ];
    const c = PacketSim.buildCircuit({ footprints }, PacketSim.DEFAULTS);
    const f = SimEngine.flatten(c);
    const { device } = await SimEngine.initDevice();
    // 試験の表（0113h の ld hl,tests の飛び先。2 バイトずつ、0 で終わり）
    const T = bin[0x11f - 0x100 + 1] | (bin[0x11f - 0x100 + 2] << 8);
    const tests = [];
    for (let a = T - 0x100; ; a += 2) { const w = bin[a] | (bin[a + 1] << 8); if (!w) break; tests.push(w); }
    const list = ONLY ?? tests.map((_, i) => i);
    // 文字出力のルーチン（6000h）: C = 2 なら E、C = 9 なら DE からの '$' までを、(60F0h) の指す所へ書いて進める
    const stub = [0x79, 0xfe, 0x02, 0x28, 0x05, 0xfe, 0x09, 0x28, 0x05, 0xc9, 0x7b, 0xc3, 0x18, 0x60, 0x1a, 0xfe, 0x24, 0xc8, 0xcd, 0x18, 0x60, 0x13, 0x18, 0xf6,
        0xe5, 0x2a, 0xf0, 0x60, 0x77, 0x23, 0x22, 0xf0, 0x60, 0xe1, 0xc9];
    const zi = c.ics.findIndex(ic => ic.kind === 5), ri = c.ics.findIndex(ic => ic.kind === 3);
    const R = f.ic.ext[ri].off, Z = f.ic.ext[zi].off;
    const res = { ok: true, nTests: tests.length, tests: [], failed: [] };
    let e;
    try {
        e = await SimEngine.createProc(device, f, { copies: list.length, wg: 1, poke: (st, k) => {
            st.set(bin, R + 0x100);
            const w = tests[list[k]];
            st[R + T] = w & 255; st[R + T + 1] = w >> 8; st[R + T + 2] = 0; st[R + T + 3] = 0;
            st[R] = 0x76; st[R + 5] = 0xc3; st[R + 6] = 0x00; st[R + 7] = 0x60;
            stub.forEach((b, i) => { st[R + 0x6000 + i] = b; });
            st[R + 0x60f0] = 0x00; st[R + 0x60f1] = 0x61;
            st[Z + 8] = 0x100; st[Z + 98] = 1; st[Z + 88] = 0xffff;
        } });
    } catch (err) { return { ok: false, error: String(err.stack ?? err).slice(0, 3000) }; }
    res.report = { halfNs: e.report.halfNs, keys: e.report.keys, warnings: e.report.warnings, cycles: e.report.cycles.map(cy => `${cy.name}: 余裕 ${cy.slackNs === null ? '—' : cy.slackNs.toFixed(0) + ' ns'}${cy.faults?.length ? ' 障害あり' : ''}`) };
    const STATE = f.ic.stateLen, t0 = performance.now();
    const text = (st) => { const end = st[R + 0x60f0] | (st[R + 0x60f1] << 8); let s = ''; for (let a = 0x6100; a < Math.min(end, 0x7ff0); a++) s += String.fromCharCode(st[R + a]); return s.replace(/\r/g, '').trim(); };
    const doneAt = new Array(list.length).fill(null);
    let simSec = 0, out;
    const STEP = globalThis.__STEP ?? 10;       // 回路内の秒
    for (;;) {
        out = await e.run(Math.round(STEP * 1e9 / e.halfNs), { read: true, all: true });
        simSec += STEP;
        let all = true;
        for (let k = 0; k < list.length; k++) {
            const st = out.icState.subarray(k * STATE, (k + 1) * STATE);
            if (st[Z + 19] && doneAt[k] === null) doneAt[k] = simSec;
            if (!st[Z + 19] && !st[Z + 11]) all = false;
        }
        if (all || out.fault || (performance.now() - t0) / 1000 > LIMIT_SEC) break;
    }
    res.wallSec = +((performance.now() - t0) / 1000).toFixed(1);
    res.simSec = simSec;
    res.speed = +(simSec / res.wallSec).toFixed(2);
    res.fault = out.fault ? { kinds: out.fault.kinds, cycle: out.fault.cycle, addr: out.fault.addr, detail: out.fault.detail } : null;
    for (let k = 0; k < list.length; k++) {
        const st = out.icState.subarray(k * STATE, (k + 1) * STATE);
        const t = text(st), r = { i: list[k], text: t.split('\n').filter(l => !/^Z80doc|^Tests complete/.test(l)).join(' | '), done: !!st[Z + 19], simSec: doneAt[k], pc: st[Z + 8].toString(16), stopped: st[Z + 11] };
        res.tests.push(r);
        if (!r.done || !/OK\s*$/.test(r.text) || /ERROR/.test(t)) { res.failed.push(r); res.ok = false; }
    }
    if (res.fault) res.ok = false;
    e.destroy();
    return res;
})()
