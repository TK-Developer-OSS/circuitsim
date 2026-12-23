// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// CF カード（True IDE、8 ビット PIO）の配線を、KiCad のネットリストから作った回路で確かめる式。bench.html で評価する:
//   python tools/net2board.py <変更後.net> work/8088/ide/board_after.js --name BOARD_AFTER
//   python tools/net2board.py <変更前.net> work/8088/ide/board_before.js --name BOARD_BEFORE
//   node tools/run_bench.mjs --file=tools/check_cf_ide.js        （約 2〜4 分）
// 回路は 8088 のボードのネットリストそのまま。ただし、モデルのある部品だけを載せ、次の 4 つは代わりの部品にする（結果の subst に出る）:
//   U1（8088）→ バスサイクルを流す部品（BUS8088。8088 の最小モードの足とタイミングで、台本どおりに I/O とメモリのサイクルを出す。命令は実行しない）
//   X1 + U2（9.8304 MHz を 74LS161 で 2 分周）→ 4.9152 MHz の発振器を CPU_CLK へ直接
//   J6（CF カードの変換基板）→ CF カードのモデル（CFCARD）。IDE には電源の足が無いので、+5V は別の足で入れる
//   BSS138 → 2N7000 のモデル
// 台本: リセット明け待ち → ROM を 1 回読む（メモリのサイクルで CF が動かないこと）→ ドライブ選択 → 8 ビットモード（EFh / 01h）→ IDENTIFY（512 バイト）
//   → LBA 5 を 1 セクタ読む → LBA 9 へ 1 セクタ書く → 読み戻す。I/O の番地は BASE（既定 1F0h。2026-12-20 に CS0 を 74LS138 の O0 = 100h から O7 へ直した）から 8 個。
// 見るもの: 台本が最後まで進むこと、読んだ 512 バイトが 3 回ともカードの中身と 1 バイトも違わないこと、書いたセクタがカードの中に入っていること、
//   選ばれていないのに読み書きの信号が来た回数、1 サイクルのタイミング（アドレスから読み出し信号までの時間、信号の幅、データが出るまで）。
// 変更前の回路（BOARD_BEFORE）も同じ台本で流し、どこで止まるかを出す。
// 結果: { ok, after: {…}, before: {…} }
(async () => {
    const AFTER = window.__CF_AFTER ?? 'work/8088/ide/board_after.js', BEFORE = window.__CF_BEFORE ?? 'work/8088/ide/board_before.js';
    const BASE = window.__CF_BASE ?? 0x1f0, LIMIT = 420e3;
    const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(`${src} が読めない`)); document.head.appendChild(s); });
    await load(AFTER); await load(BEFORE);
    const { device } = await SimEngine.initDevice();
    const hex = (v, n = 2) => v.toString(16).toUpperCase().padStart(n, '0');

    // カードの中身: セクタ s の i 番目のバイト = (s × 37 + i × 11 + (i >> 8)) & FFh。セクタ 0 の最後は 55 AA
    const img = new Uint8Array(SimDev.CF.SECTORS * 512);
    for (let s = 0; s < SimDev.CF.SECTORS; s++) for (let i = 0; i < 512; i++) img[s * 512 + i] = (s * 37 + i * 11 + (i >> 8)) & 0xff;
    img[510] = 0x55; img[511] = 0xaa;
    const idWords = SimDev.cfTable().subarray(1), idBytes = Uint8Array.from({ length: 512 }, (_, i) => (idWords[i >> 1] >> (8 * (i & 1))) & 0xff);
    const SEED = 0x5a, wrote = Uint8Array.from({ length: 512 }, (_, i) => (i * 7 + SEED) & 0xff);
    const rom = PacketSim.IC_MODELS['28C256'].lut;

    // 台本
    const S = SimDev.busScript(), R = (n) => BASE + n;
    const rw = (lba, cmd) => S.out(R(2), 1).out(R(3), lba & 0xff).out(R(4), (lba >> 8) & 0xff).out(R(5), (lba >> 16) & 0xff).out(R(6), 0xe0).out(R(7), cmd);
    S.idle(8).wait(R(7), 0x80, 0x00, 80)                // リセットのあとの BSY が明けるまで
        .memr(0xf0000)                                  // ROM の先頭
        .out(R(6), 0xe0).wait(R(7), 0xc0, 0x40, 80)     // LBA、ドライブ 0。DRDY を待つ
        .out(R(1), 0x01).out(R(7), 0xef).wait(R(7), 0x80, 0x00, 80).inp(R(7))       // 8 ビットモード
        .out(R(7), 0xec).wait(R(7), 0x88, 0x08, 80).ins(R(0), 512).inp(R(7));       // IDENTIFY
    rw(5, 0x20).wait(R(7), 0x88, 0x08, 80).ins(R(0), 512).inp(R(7));                // LBA 5 を読む
    rw(9, 0x30).wait(R(7), 0x88, 0x08, 80).outs(R(0), 512, SEED).wait(R(7), 0x80, 0x00, 80).inp(R(7));     // LBA 9 へ書く
    rw(9, 0x20).wait(R(7), 0x88, 0x08, 80).ins(R(0), 512).inp(R(7));                // 読み戻す
    S.inp(R(2)).inp(R(3)).memr(0xf0001).end();
    const script = S.table();

    // ネットリストの基板を、シミュレータに載せる形にする
    function prepare(board) {
        const M = PacketSim.IC_MODELS, subst = [], dropped = [], fps = [];
        for (const src of board.footprints) {
            const fp = { ...src, pads: src.pads.map(p => ({ ...p, func: p.func.replace(/_\d+$/, '') })) };       // KiCad 10 のネットリストは、足の名前の後ろに番号が付く
            const to = (v, why) => { subst.push(`${fp.ref} ${fp.value} → ${v}（${why}）`); fp.value = v; };
            if (fp.ref === 'U1') to('BUS8088', 'バスサイクルを流す部品');
            else if (fp.ref === 'X1') { to('OSC8_4.9152MHz', '2 分周のあとのクロックを直接出す'); fp.pads.find(p => p.num === '5').net = 'CPU_CLK'; }
            else if (fp.ref === 'J6') { to('CFCARD', 'CF カードのモデル。+5V は別の足で入れる'); fp.pads.push({ num: 'VCC', net: '/VDD', func: 'VCC' }); }
            else if (fp.value === 'BSS138') { to('2N7000', '2N7000 のモデルで代える'); fp.lib = 'Package_TO_SOT_THT:TO-92_Inline'; }
            const lib = fp.lib.split(':')[1] ?? fp.lib;
            if (PacketSim.modelOf(fp.value) || /^(R_|LED_|SW_|TO-92)/.test(lib)) fps.push(fp); else dropped.push(`${fp.ref} ${fp.value}`);
        }
        return { pcb: { footprints: fps, tracks: [], vias: [], zones: [] }, subst, dropped };
    }

    async function run(board, label) {
        const P = prepare(board), res = { ok: true, notes: [], parts: P.pcb.footprints.length, subst: P.subst, noModel: P.dropped.length };
        const bad = (m) => { res.ok = false; res.notes.push(m); };
        PacketSim.IC_MODELS.BUS8088.lut = script;
        PacketSim.IC_MODELS.CFCARD.image = SimDev.cfImage(img);
        const c = PacketSim.buildCircuit(P.pcb, { ...PacketSim.DEFAULTS, switchOn: 0.1 });
        const f = SimEngine.flatten(c);
        const offOf = (ref) => f.ic.ext[c.ics.findIndex(ic => ic.ref === ref)].off;
        const BX = offOf('U1'), CX = offOf('J6');
        const names = ['~{XT_BUS_CS0}', '~{XT_BUS_RD}', '~{XT_BUS_WR}', 'BUS_D0', 'BUS_D6', 'CPU_ALE', 'BUS_A0'];
        const padNet = (ref, num) => board.footprints.find(x => x.ref === ref).pads.find(p => p.num === num).net;
        const probeNets = [padNet('J6', '37'), padNet('J6', '25'), padNet('J6', '23'), 'BUS_D0', 'BUS_D6', 'CPU_ALE', padNet('J6', '35')];
        // 同じネットを 2 回プローブに入れると片方が取れないので、ネットごとに 1 つにして、あとで引き直す（変更前の回路は 23 番と 25 番が同じネット）
        const uniq = [...new Set(probeNets)], probes = uniq.map(n => c.nodeIndex[n]);
        const e = await SimEngine.create(device, f, { dt: 1, batchCap: 4096, probes, maxStep: 5, maxIt: 100, K: 16, fused: 'auto' });
        const w0 = performance.now();
        // 始めの 60 µs は波形を取る（カードの足で見た /CS0、/DIOR、/DIOW、D0、D6、ALE、DA0）
        const got = uniq.map(() => []);
        for (let k = 0; k < 15; k++) { const out = await e.runBatch(4096, { read: true }); out.probe.forEach((p, i) => { for (const v of p) got[i].push(v); }); }
        const wave = probeNets.map(n => got[uniq.indexOf(n)]);
        let ticks = 15 * 4096, st = await e.readIcState();
        while (st[BX + 10] === 0 && performance.now() - w0 < LIMIT) {
            for (let k = 0; k < 24; k++) await e.runBatch(4096, { read: false });
            ticks += 24 * 4096; st = await e.readIcState();
        }
        const full = await e.readIcState(true);
        e.destroy();
        const L = SimDev.busLog(full, BX);
        res.simMs = +(ticks / 1e6).toFixed(3); res.wallS = +((performance.now() - w0) / 1000).toFixed(1);
        res.cycles = L.cycles; res.result = ['時間切れ', '最後まで進んだ', 'WAIT が上限に達した'][L.result];
        // 記録を、台本の順に切り分ける
        const ins = [], status = [], mem = [], waits = [];
        let cur = null, lastWait = null;
        for (const x of L.log) {
            if (x.op === 4) { if (!cur) { cur = []; ins.push(cur); } cur.push(x.v); if (cur.length === 512) cur = null; continue; }
            cur = null;
            if (x.op === 3) { if (lastWait && lastWait.addr === x.addr && !lastWait.closed) { lastWait.n++; lastWait.last = x.v; } else { lastWait = { addr: x.addr, n: 1, first: x.v, last: x.v }; waits.push(lastWait); } continue; }
            if (lastWait) lastWait.closed = true;
            if (x.op === 2) status.push(`${hex(x.addr, 3)}=${hex(x.v)}`);
            if (x.op === 7) mem.push(hex(x.v));
        }
        res.waits = waits.map(wt => `${hex(wt.addr, 3)}: ${wt.n} 回（始め ${hex(wt.first)}、最後 ${hex(wt.last)}）`);
        res.inp = status; res.memr = mem;
        const cmp = (got, want, what) => {
            if (!got) { bad(`${what}: 読めていない`); return null; }
            let diff = 0, at = -1;
            for (let i = 0; i < 512; i++) if (got[i] !== want[i]) { diff++; if (at < 0) at = i; }
            if (got.length !== 512 || diff) bad(`${what}: ${got.length} バイト中 ${diff} バイトが違う（最初は ${at} 番目: 読んだ値 ${hex(got[at] ?? 0)}、正しい値 ${hex(want[at])}）`);
            return { bytes: got.length, diff, head: got.slice(0, 8).map(v => hex(v)).join(' ') };
        };
        if (L.result !== 1) {
            const pc = L.result === 2 ? L.failPc : L.pc, wt = waits[waits.length - 1];
            bad(`台本の ${pc} 語目で止まった（${res.result}）` + (wt ? `。最後の待ち: ポート ${hex(wt.addr, 3)}h を ${wt.n} 回読んで、最後の値 ${hex(wt.last)}h` : ''));
        } else {
            res.identify = cmp(ins[0], idBytes, 'IDENTIFY');
            if (ins[0]) res.model = String.fromCharCode(...Array.from({ length: 40 }, (_, i) => ins[0][54 + (i ^ 1)])).trim();
            res.read5 = cmp(ins[1], img.subarray(5 * 512, 6 * 512), 'LBA 5 の読み');
            res.readBack9 = cmp(ins[2], wrote, 'LBA 9 の読み戻し');
            if (mem[0] !== hex(rom[0]) || mem[1] !== hex(rom[1])) bad(`ROM の読みが違う: ${mem.join(' ')}（正しくは ${hex(rom[0])} ${hex(rom[1])}）`);
            if (status.slice(0, 5).some(s => !s.endsWith('=50'))) bad(`コマンドのあとのステータスが 50h でない: ${status.slice(0, 5).join(' ')}`);
        }
        // カードの側から見た数
        const card = new Uint8Array(new Uint32Array(full.subarray(CX + SimDev.CF.HEAD + 9 * 128, CX + SimDev.CF.HEAD + 10 * 128)).buffer);
        res.card = { commands: full[CX + 12], last: hex(full[CX + 13]), mode8: (full[CX + 11] & 1) === 1, dataOut: full[CX + 14], dataIn: full[CX + 15], regReads: full[CX + 21], resets: full[CX + 22], stray: full[CX + 23],
            lba9Written: card.every((v, i) => v === wrote[i]) };
        if (L.result === 1) {
            if (!res.card.lba9Written) bad('LBA 9 に書いた値が、カードの中に入っていない');
            if (!res.card.mode8) bad('8 ビットモードになっていない');
            if (res.card.stray) bad(`選ばれていないのに読み書きの信号が ${res.card.stray} 回来た`);
        }
        // タイミング（カードの足で見た値。しきい値 1.5 V）。始めの 60 µs の中の、/DIOR が Low になった最後の 1 回を測る
        const lo = (i, t) => wave[i][t] < 1.5, N = wave[0].length;
        let fall = -1, rise = -1;
        for (let t = N - 2; t > 0; t--) { if (rise < 0 && lo(1, t - 1) && !lo(1, t)) rise = t; else if (rise >= 0 && !lo(1, t - 1) && lo(1, t)) { fall = t; break; } }
        if (fall > 0) {
            // アドレス（/CS0 と DA）は ALE が High の間にラッチを通って出る。なので ALE の立ち上がりを「アドレスが変わり始める時刻」として測る
            let aleUp = fall; while (aleUp > 0 && wave[5][aleUp] < 2.5) aleUp--; while (aleUp > 0 && wave[5][aleUp] >= 2.5) aleUp--;
            let nextAle = rise; while (nextAle < N && wave[5][nextAle] < 2.5) nextAle++;
            res.timing = { 'ALE が上がってから DIOR が Low になるまで ns': fall - aleUp, 'DIOR の幅 ns': rise - fall,
                'DIOR が上がってから次の ALE まで ns': nextAle < N ? nextAle - rise : `${N - rise} 以上`, 'DIOR が Low の間ずっと CS0 が Low': wave[0].slice(fall, rise).every(v => v < 1.5) };
            res.volts = { 'CS0 Low V': +Math.max(...wave[0].slice(fall, rise)).toFixed(2), 'DIOR Low V': +Math.max(...wave[1].slice(fall + 20, rise - 5)).toFixed(2), 'DIOR High V': +Math.max(...wave[1]).toFixed(2),
                'D6 の範囲 V': [+Math.min(...wave[4]).toFixed(2), +Math.max(...wave[4]).toFixed(2)] };
            const strobeNoCs = (i) => { let n = 0; for (let t = 1; t < N; t++) if (!lo(i, t - 1) && lo(i, t) && !lo(0, t)) n++; return n; };
            res.timing['CS0 が High のまま DIOR が Low になった回数（始めの 60 µs）'] = strobeNoCs(1);
        } else res.timing = `始めの 60 µs に、カードの /DIOR は一度も Low にならなかった（電圧の範囲 ${Math.min(...wave[1]).toFixed(2)}〜${Math.max(...wave[1]).toFixed(2)} V。/CS0 は ${Math.min(...wave[0]).toFixed(2)}〜${Math.max(...wave[0]).toFixed(2)} V）`;
        if (window.__CF_WAVE) res.wave = { names, dtNs: 1, v: wave.map(a => a.map(v => +v.toFixed(2))) };
        return res;
    }
    const after = await run(window.BOARD_AFTER, 'after');
    const before = window.__CF_SKIP_BEFORE ? null : await run(window.BOARD_BEFORE, 'before');
    return { ok: after.ok, base: hex(BASE, 3), scriptWords: script.length, after, before };
})()
