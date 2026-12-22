// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 行の版（sim/tensor.js の SimEngine.createTensor）を、今の精密版（SimEngine.create）と照らし合わせる。
//   node tools/run_bench.mjs --file=tools/check_tensor.js        （約 1 分）
// 見るもの:
//   - ALU（1 ゲートの IC × 32）と D-FF（74LS00 × 3）: スイッチを乱数で切り替えて、落ち着いた後の全接点の電圧を比べる
//   - Z80 の基板: 2,000 / 2 万 / 20 万刻みの時点で、実行した命令の数・PC・A・SP が同じか
//   - 1 刻みの時間（新旧）
//   - ブロックに分けたとき（わざと小さく分ける）: ALU は精密版と同じ電圧、Z80 は 1 ブロックのときと同じ進み方（受け渡し 4 刻みごと）
(async () => {
    const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(src)); document.head.appendChild(s); });
    const { device } = await SimEngine.initDevice();
    const out = { ok: true, boards: [] };
    device.onuncapturederror = (e) => { out.gpuError ??= e.error.message.slice(0, 600); out.ok = false; };
    const OLD = { dt: 1, batchCap: 4096, maxStep: 5, maxIt: 100, K: 16, fused: 'auto' };
    const circuit = async (file) => {
        await load(file);
        const c = PacketSim.buildCircuit(KicadPcb.readPcb(window.KICAD_PCB), { ...PacketSim.DEFAULTS });
        return { c, f: SimEngine.flatten(c) };
    };
    const speed = async (old, ten) => {
        let t0 = performance.now(); for (let k = 0; k < 10; k++) await old.runBatch(4096, { read: false });
        const oldUs = (performance.now() - t0) * 1000 / 40960;
        await ten.run(32768, { read: false });
        const t1 = (await ten.run(32768, { read: false })).ms, t2 = (await ten.run(327680, { read: false })).ms;
        const tenNs = (t2 - t1) * 1e6 / 294912;
        return { oldUsPerTick: +oldUs.toFixed(2), tenNsPerTick: +tenNs.toFixed(0), ratio: +(oldUs * 1000 / tenNs).toFixed(1) };
    };
    // ---- スイッチを切り替えて、落ち着いた後の電圧を比べる
    for (const file of ['alu_1g.kicad_pcb.js', 'dff_74ls00.kicad_pcb.js']) {
        const { c, f } = await circuit(file);
        const old = await SimEngine.create(device, f, OLD), ten = await SimEngine.createTensor(device, f, { dt: 1 });
        let seed = 7, worst = 0, bad = [];
        const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0);
        for (let k = 0; k < 24; k++) {
            const bits = k === 0 ? 0 : rnd() >>> 8;
            for (let i = 0; i < f.inputs; i++) { old.setInput(i, !!(bits >> i & 1)); ten.setInput(i, !!(bits >> i & 1)); }
            const n = k === 0 ? 4000 : 800;
            const a = await old.runBatch(n), b = await ten.run(n);
            for (let nd = 0; nd < f.N; nd++) {
                const va = old.voltage(a, nd), vb = b.v[nd];
                worst = Math.max(worst, Math.abs(va - vb));
                if ((va > 2.5) !== (vb > 2.5) && Math.abs(va - 2.5) > 0.5 && bad.length < 8) bad.push(`${k}:${c.nodes[nd]?.name} ${va.toFixed(2)}/${vb.toFixed(2)}`);
            }
        }
        const ok = worst < 0.01 && !bad.length;
        out.boards.push({ file, ok, rows: ten.NT, worstV: +worst.toFixed(4), bad, ...await speed(old, ten) });
        if (!ok) out.ok = false;
        ten.destroy();
        if (file.startsWith('alu')) {       // ブロックに分ける（224 行ずつ、受け渡し 16 刻みごと）
            const cut = await SimEngine.createTensor(device, f, { dt: 1, maxRows: 224 });
            let w2 = 0, bad2 = 0; seed = 7;
            for (let k = 0; k < 12; k++) {
                const bits = k === 0 ? 0 : rnd() >>> 8;
                for (let i = 0; i < f.inputs; i++) { old.setInput(i, !!(bits >> i & 1)); cut.setInput(i, !!(bits >> i & 1)); }
                const n = k === 0 ? 4000 : 800;
                const a = await old.runBatch(n), b = await cut.run(n);
                for (let nd = 0; nd < f.N; nd++) { const va = old.voltage(a, nd), vb = b.v[nd]; w2 = Math.max(w2, Math.abs(va - vb)); if ((va > 2.5) !== (vb > 2.5) && Math.abs(va - 2.5) > 0.5) bad2++; }
            }
            const ok2 = cut.NB > 1 && w2 < 0.01 && !bad2;
            out.boards.push({ file: file + '（ブロック分け）', ok: ok2, blocks: cut.NB, cuts: cut.cuts, chunk: cut.chunk, worstV: +w2.toFixed(4), bad: bad2 });
            if (!ok2) out.ok = false;
            cut.destroy();
        }
    }
    // ---- Z80 の基板: 命令の進み方を比べる
    {
        const { f } = await circuit('z80_led.kicad_pcb.js');
        const X = f.ic.ext.find(x => x.kind === 5).off;
        const z = (st) => [st[X + 22], st[X + 8], st[X + 7], st[X + 88]].join('/');       // 命令の数 / PC / A / SP
        const old = await SimEngine.create(device, f, OLD), ten = await SimEngine.createTensor(device, f, { dt: 1 });
        const at = [];
        let tick = 0;
        for (const n of [2000, 20000, 200000]) {
            while (tick < n) { const k = Math.min(4000, n - tick); await old.runBatch(k, { read: false }); tick += k; }
            await ten.run(n - ten.tick, { read: false });
            at.push({ tick: n, old: z(await old.readIcState()), ten: z(await ten.readState()) });
        }
        const ok = at.every(x => x.old === x.ten) && +at[2].ten.split('/')[0] > 100;
        out.boards.push({ file: 'z80_led.kicad_pcb.js', ok, rows: ten.NT, at, ...await speed(old, ten) });
        if (!ok) out.ok = false;
        ten.destroy();
        // ブロックに分ける（256 行ずつ、受け渡し 4 刻みごと）。またぐ遅れは時刻の受け渡しで消えるので、1 ブロックのときと同じ進み方になる
        const one = await SimEngine.createTensor(device, f, { dt: 1 }), cut = await SimEngine.createTensor(device, f, { dt: 1, maxRows: 256, chunk: 4 });
        const at2 = [];
        for (const n of [20000, 200000, 1000000]) {
            await one.run(n - one.tick, { read: false }); await cut.run(n - cut.tick, { read: false });
            at2.push({ tick: n, one: z(await one.readState()), cut: z(await cut.readState()) });
        }
        const ok2 = cut.NB > 1 && at2.every(x => x.one === x.cut);
        out.boards.push({ file: 'z80_led.kicad_pcb.js（ブロック分け）', ok: ok2, blocks: cut.NB, cuts: cut.cuts, at: at2 });
        if (!ok2) out.ok = false;
        one.destroy(); cut.destroy();
    }
    return out;
})()
