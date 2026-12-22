// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html）のスケールの 5 段と、段を変えたときの状態の引き継ぎを確かめる式。
//   node tools/run_bench.mjs --file=tools/check_handoff.js --page=index.html?board=z80 --wait=4000
// 1 s（高速版）で LED が回っているところから、1 µs の段（精密版、1 ns 刻み）→ 1 s → 1 ns の段（精密版、10 ps 刻み）→ 1 s → 10 ms → 1 ms と切り替える。
// 見ること: 方式が段どおりに変わる / 切り替えの前後で LED のポートの値が保たれる / 精密版に渡したあとも命令が続きから実行される（PC とレジスタ）/
//   高速版に戻したあと、LED が「続きから」回る（01h からやり直さない）/ 電圧が有限で 0〜5 V の近くにある / 障害もエラーも出ない
// 結果: { ok, steps: [段ごとの記録], notes: [合わなかった所] }
(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const $ = (id) => document.getElementById(id);
    const D = window.CircuitSimDebug;
    const port = () => { let b = 0; for (let i = 0; i < 8; i++) if (parseFloat($(`q${i}-state`).textContent) > 2.5) b |= 1 << i; return b; };
    const rol = (b) => ((b << 1) | (b >> 7)) & 0xff;
    const hex = (b, n = 2) => b.toString(16).padStart(n, '0');
    const res = { ok: true, steps: [], notes: [] };
    const bad = (m) => { res.ok = false; res.notes.push(m); };
    const watch = async (ms) => { const seq = [], t0 = performance.now(); while (performance.now() - t0 < ms) { const b = port(); if (b !== seq[seq.length - 1]) seq.push(b); await sleep(25); } return seq; };
    const rotates = (seq0) => { const seq = seq0.filter((x, i) => i === 0 || x !== seq0[i - 1]); for (let i = 1; i < seq.length; i++) { const a = seq[i - 1], b = seq[i]; if (b !== rol(a) && b !== rol(rol(a)) && b !== rol(rol(rol(a)))) return false; } return true; };
    const z80 = async () => {
        const e = D.engine(), st = await e.readIcState(), X = e.icExt.find(x => x.kind === 5).off;
        const log = []; const n = st[X + 22];
        for (let k = Math.max(0, n - 12); k < n; k++) { const w = st[X + 24 + (k & 63)]; log.push({ k, pc: w & 0xffff, a: (w >> 16) & 0xff, b: w >>> 24 }); }
        return { kind: e.kind, dt: e.dt, pc: st[X + 8], a: st[X + 7], b: st[X], c: st[X + 1], d: st[X + 2], nlog: n, log };
    };
    const click = (i) => $('scale-steps').children[i].click();
    const waitKind = async (want, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { const e = D.engine(); if (e && (e.kind === 'proc') === (want === 'proc')) return true; await sleep(50); } return false; };
    const volts = () => { const v = D.latest()?.v; if (!v) return null; let lo = Infinity, hi = -Infinity, nan = 0; for (const x of v) { if (!Number.isFinite(x)) nan++; else { lo = Math.min(lo, x); hi = Math.max(hi, x); } } return { lo: +lo.toFixed(2), hi: +hi.toFixed(2), nan }; };
    const record = async (name) => { const z = await z80(); const r = { name, kind: z.kind, dt: z.dt, port: hex(port()), pc: hex(z.pc, 4), a: hex(z.a), b: hex(z.b), nlog: z.nlog, volts: volts(), rate: $('rate').textContent, note: D.handNote(), simNs: Math.round(D.simNs()) }; res.steps.push(r); return { ...r, z }; };

    await sleep(1500);
    for (let i = 0; i < 400 && ![1, 2, 4, 8, 16, 32, 64, 128].includes(port()); i++) await sleep(50);      // シェーダーの組み立てが終わって、LED が 1 個だけ点くまで待つ（最長 20 秒。電源投入の直後は、ラッチが別の値をつかむことがある）
    // 1) 実時間（高速版）
    const s0 = await watch(1500);
    const r0 = await record('1 s');
    if (r0.kind !== 'proc') bad('1 s の段が高速版でない');
    if (s0.length < 4 || !rotates(s0)) bad(`1 s: LED の並びがおかしい ${s0.map(x => hex(x)).join(' ')}`);

    // 2) 1 µs の段（精密版）へ。LED はそのまま、命令は続きから
    const before = port();
    click(3);
    if (!await waitKind('tick', 30000)) bad('1 µs の段で精密版に切り替わらない');
    await sleep(400);
    const r1 = await record('1 µs（切り替えた直後）');
    if (port() !== before && port() !== rol(before)) bad(`1 µs: 切り替えで LED が変わった ${hex(before)} → ${hex(port())}`);
    await sleep(4000);
    const r2 = await record('1 µs（4 秒後）');
    if (r2.nlog <= r1.nlog) bad('1 µs: 命令が進んでいない');
    if (r2.simNs - r1.simNs < 2000 || r2.simNs - r1.simNs > 6000) bad(`1 µs: 4 秒で進んだ時間が ${r2.simNs - r1.simNs} ns（4000 ns 前後のはず）`);
    // 待ちのループ（DJNZ）の中なので、記録の最後の方は同じ番地で B が 1 ずつ減っているはず
    // 実時間の段では記録を残さないので、切り替えたあとに実行した命令だけを見る（4 µs なので 2〜3 個）
    const lg = r2.z.log.filter(x => x.k >= r1.nlog).slice(-4);
    if (lg.length < 2) bad(`1 µs: 切り替えたあとの実行の記録が ${lg.length} 個しかない`);
    res.steps.push({ name: '1 µs の実行の記録', log: lg.map(x => `${hex(x.pc, 4)} A=${hex(x.a)} B=${hex(x.b)}`).join(' / ') });
    for (let i = 1; i < lg.length; i++) if (lg[i].pc === lg[i - 1].pc && lg[i].b !== ((lg[i - 1].b + 255) & 255)) bad('1 µs: DJNZ の B が 1 ずつ減っていない');
    if (!r2.volts || r2.volts.nan || r2.volts.lo < -1.5 || r2.volts.hi > 6.5) bad(`1 µs: 電圧がおかしい ${JSON.stringify(r2.volts)}`);
    if (port() !== before && port() !== rol(before)) bad(`1 µs: 4 秒の間に LED が変わった ${hex(before)} → ${hex(port())}`);

    // 3) 1 s へ戻す。LED は続きから回る
    const mid = port();
    click(0);
    if (!await waitKind('proc', 15000)) bad('1 s に戻しても高速版に切り替わらない');
    const s1 = await watch(1500);
    const r3 = await record('1 s（戻したあと）');
    if (s1.length < 4 || !rotates([mid, ...s1])) bad(`1 s に戻したあと、LED が続きから回らない: ${hex(mid)} → ${s1.map(x => hex(x)).join(' ')}`);
    if (r3.nlog <= r2.nlog) bad('1 s に戻したあと、命令の数が増えていない');

    // 4) 1 ns の段（精密版、10 ps 刻み）
    const before2 = port();
    click(6);
    if (!await waitKind('tick', 30000)) bad('1 ns の段で精密版に切り替わらない');
    await sleep(3000);
    const r4 = await record('1 ns（3 秒後）');
    if (Math.abs(r4.dt - 0.01) > 1e-6) bad(`1 ns の段の刻みが ${r4.dt} ns（10 ps のはず）`);
    if (!r4.volts || r4.volts.nan || r4.volts.lo < -1.5 || r4.volts.hi > 6.5) bad(`1 ns: 電圧がおかしい ${JSON.stringify(r4.volts)}`);
    if (port() !== before2 && port() !== rol(before2)) bad(`1 ns: LED が変わった ${hex(before2)} → ${hex(port())}`);

    // 4b) 1 ns → 1 µs（精密版どうし。刻みだけ変わる）
    click(3);
    await sleep(2500);
    const r5 = await record('1 µs（1 ns から）');
    if (Math.abs(r5.dt - 1) > 1e-6) bad(`1 µs の段の刻みが ${r5.dt} ns（1 ns のはず）`);
    if (r5.nlog < r4.nlog) bad('1 ns → 1 µs: 命令の数が減った（状態が引き継がれていない）');
    if (!r5.volts || r5.volts.nan || r5.volts.lo < -1.5 || r5.volts.hi > 6.5) bad(`1 ns → 1 µs: 電圧がおかしい ${JSON.stringify(r5.volts)}`);
    if (port() !== before2 && port() !== rol(before2)) bad(`1 ns → 1 µs: LED が変わった ${hex(before2)} → ${hex(port())}`);

    // 5) 1 s へ戻し、10 ms、1 ms の段（どれも高速版のまま）
    const mid2 = port();
    click(0);
    if (!await waitKind('proc', 20000)) bad('1 ns から 1 s に戻しても高速版に切り替わらない');
    const s2 = await watch(1500);
    await record('1 s（1 ns から戻したあと）');
    if (s2.length < 4 || !rotates([mid2, ...s2])) bad(`1 ns から戻したあと、LED が続きから回らない: ${hex(mid2)} → ${s2.map(x => hex(x)).join(' ')}`);
    for (const [i, name, nsPerSec] of [[1, '10 ms', 1e7], [2, '1 ms', 1e6]]) {
        click(i);
        await sleep(600);
        const a = D.simNs(), ta = performance.now();
        await sleep(2000);
        const got = (D.simNs() - a) / ((performance.now() - ta) / 1000);
        const r = await record(name);
        r.nsPerSec = Math.round(got); res.steps[res.steps.length - 1].nsPerSec = Math.round(got);
        if (r.kind !== 'proc') bad(`${name} の段が高速版でない`);
        if (got < nsPerSec * 0.8 || got > nsPerSec * 1.2) bad(`${name} の段の速さが ${Math.round(got)} ns/秒`);
    }
    click(0);
    await sleep(500);
    res.fault = $('fault') && !$('fault').classList.contains('hidden') ? $('fault').textContent.slice(0, 300) : '';
    res.error = $('load-error').classList.contains('hidden') ? '' : $('load-error').textContent;
    if (res.fault || res.error) res.ok = false;
    return res;
})()
