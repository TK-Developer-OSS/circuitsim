// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html）の 2 ビット ALU を、ボタン操作で確かめる式。
//   node tools/run_bench.mjs --file=tools/check_alu.js --page=index.html?board=alu --wait=4000
// 命令 4 種類 × A, B の 16 通り × CIN の 2 通り = 128 通りのうち、cases で選んだものを試す（既定は全部）。
// 入力を変えるたびに、回路内の時間で 400 ns 以上待ち、Y1 Y0 COUT の電圧を読んで、正しい答えと比べる（High = 電源の半分より上）。
// 結果: { ok, total, failed: [{ op, a, b, cin, want, got }], sample: [...], rate, error }
(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    // 入力を変えてから読むまで、回路内の時間で SETTLE_NS 以上（ゲート 6 段は約 30 ns）、かつ画面の時間で WAIT_MS 以上待つ（表示が追いつくまで）。
    // 画面の時間だけで待つと、スケールの既定が変わったときに足りなくなる（10^-5 用の 120 ms は、10^-6 では回路内の 120 ns にしかならず、128 通りのうち 12 通り以上が合わなかった）
    const SETTLE_NS = 400, WAIT_MS = 120;
    const simNs = () => window.CircuitSimDebug?.simNs?.() ?? NaN;
    const settle = async () => { const t0 = simNs(), w = performance.now(); await sleep(WAIT_MS); while (simNs() - t0 < SETTLE_NS && performance.now() - w < 5000) await sleep(10); await sleep(60); };
    const $ = (id) => document.getElementById(id);
    const state = {};               // スイッチの名前 → 今の値（ボタンの文字「A0 = 1」から読む）
    const read = () => { for (const b of $('switches').children) { const m = /^(\w+) = ([01])/.exec(b.textContent); if (m) state[m[1]] = +m[2]; } };
    const set = async (name, v) => {
        read();
        if (state[name] === v) return;
        $(`btn-${name.toLowerCase()}`).dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, bubbles: true }));
        state[name] = v;
    };
    const high = (id) => parseFloat($(id).textContent) > 2.5 ? 1 : 0;
    const res = { ok: true, total: 0, failed: [], sample: [] };
    for (let op = 0; op < 4; op++) for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let cin = 0; cin < 2; cin++) {
        await set('S1', op >> 1); await set('S0', op & 1);
        await set('A1', a >> 1); await set('A0', a & 1);
        await set('B1', b >> 1); await set('B0', b & 1);
        await set('CIN', cin);
        await settle();
        const want = { y: [a & b, a | b, a ^ b, (a + b + cin) & 3][op], cout: (a + b + cin) >> 2 };
        const got = { y: high('y1-state') * 2 + high('y0-state'), cout: high('cout-state') };
        res.total++;
        if (got.y !== want.y || got.cout !== want.cout) { res.ok = false; res.failed.push({ op: ['AND', 'OR', 'XOR', 'ADD'][op], a, b, cin, want, got }); }
        if (res.sample.length < 4 && op === 3 && cin === 1) res.sample.push(`${$('board-status').textContent} | Y1 ${$('y1-state').textContent} Y0 ${$('y0-state').textContent} COUT ${$('cout-state').textContent}`);
    }
    res.failed = res.failed.slice(0, 12);
    res.rate = $('rate').textContent;
    res.mode = $('tick-no').textContent;
    res.error = $('load-error').classList.contains('hidden') ? '' : $('load-error').textContent;
    return res;
})()
