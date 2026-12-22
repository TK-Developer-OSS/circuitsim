// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html）の Z80 マイコンを確かめる式。
//   node tools/run_bench.mjs --file=tools/check_z80.js --page=index.html?board=z80 --wait=4000                        実時間（8 MHz、待ちループ入りのプログラム、高速版）
//   node tools/run_bench.mjs --file=tools/check_z80.js --page=index.html?board=z80fast^&scale=-5 --wait=4000          待ちループなしのプログラム、スケール 10^-5、精密版（刻み）
//   後ろに ^&engine=proc を付けると、同じスケールを高速版で確かめる（^ は cmd / PowerShell 用。bash では page 全体を引用符で囲む）
//   段の切り替えと状態の引き継ぎは tools/check_handoff.js
// ROM のプログラムは LED のポート（Q7〜Q0）に 01h を出し、1 ビットずつ左へ回す（80h の次は 01h）。
// 50 ms おきにポートを読み、値が変わるたびに「前の値を左へ 1 ビット回したもの」になっているかを見る。
// そのあと RESET を押して離し、01h からやり直すことを見る。
// 結果: { ok, seq: [値の並び], bad: [合わなかった所], skipped: 読み飛ばした回数, stepMs: 1 個ぶんの平均の時間, afterReset: [RESET のあとの並び], rate, mode, engine, error }
(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const $ = (id) => document.getElementById(id);
    const port = () => { let b = 0; for (let i = 0; i < 8; i++) if (parseFloat($(`q${i}-state`).textContent) > 2.5) b |= 1 << i; return b; };
    const rol = (b) => ((b << 1) | (b >> 7)) & 0xff;
    const hex = (b) => b.toString(16).padStart(2, '0');
    const watch = async (ms) => {
        const seq = [], at = [], t0 = performance.now();
        while (performance.now() - t0 < ms) { const b = port(); if (b !== seq[seq.length - 1]) { seq.push(b); at.push(performance.now()); } await sleep(25); }
        return { seq, at };
    };
    const res = { ok: true, bad: [] };
    await sleep(1500);
    for (let i = 0; i < 400 && ![1, 2, 4, 8, 16, 32, 64, 128].includes(port()); i++) await sleep(50);      // シェーダーの組み立てが終わって、LED が 1 個だけ点くまで待つ（最長 20 秒。電源投入の直後は、ラッチが別の値をつかむことがある）
    const w = await watch(6000), seq = w.seq;
    res.seq = seq.map(hex).join(' ');
    // 実時間では、画面が一瞬止まると 1〜2 個ぶん読み飛ばすことがある（計算は進んでいる）。3 個先までは「飛ばした」と数え、それ以外を誤りにする
    res.skipped = 0;
    for (let i = 1; i < seq.length; i++) {
        const a = seq[i - 1], b = seq[i];
        if (b === rol(a)) continue;
        if (b === rol(rol(a)) || b === rol(rol(rol(a)))) res.skipped++; else res.bad.push(`${hex(a)} → ${hex(b)}`);
    }
    if (seq.length < 6 || res.bad.length) res.ok = false;
    if (seq.length > 2) res.stepMs = +((w.at[w.at.length - 1] - w.at[1]) / (seq.length - 2)).toFixed(1);
    // RESET: 押している間は止まり、離すと 01h から
    const btn = $('btn-reset');
    btn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, bubbles: true }));
    await sleep(600);
    const held = (await watch(600)).seq;
    btn.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
    const after = (await watch(2500)).seq;
    res.heldValues = held.map(hex).join(' ');
    res.afterReset = after.map(hex).join(' ');
    const k = after.indexOf(0x01);
    if (held.length !== 1 || k < 0 || after[k + 1] !== 0x02 || after[k + 2] !== 0x04) res.ok = false;
    res.rate = $('rate').textContent;
    res.mode = $('tick-no').textContent;
    res.engine = $('engine').textContent;
    res.fault = $('fault') && !$('fault').classList.contains('hidden') ? $('fault').textContent.slice(0, 300) : '';
    res.error = $('load-error').classList.contains('hidden') ? '' : $('load-error').textContent;
    if (res.fault || res.error) res.ok = false;
    return res;
})()
