// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html）の D フリップフロップの基板を、ボタン操作で確かめる式。
//   node tools/run_bench.mjs --file=tools/check_dff.js --page=index.html?board=dff74 --wait=4000
//   （?board= は boards/samples.js のサンプルのキー。D と CLK のスイッチがある基板なら使える）
// 手順: D を 1 にして CLK を押す → Q が High。D を 0 にして CLK を押す → Q が Low。これを 2 回。
// 結果: { ok, board, mode, start, steps: [{ d, q, qn, ok }], rate, error }。ok が false なら失敗
(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const $ = (id) => document.getElementById(id);
    const down = (el) => el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, bubbles: true }));
    const up = (el) => el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
    const volt = (id) => parseFloat($(id).textContent);
    const res = { ok: true, board: $('board-title').textContent, mode: $('tick-no').textContent, start: `${$('q-state').textContent} / ${$('qn-state').textContent}`, steps: [] };
    if (!$('btn-d') || !$('btn-clk')) return { ...res, ok: false, error: 'D と CLK のスイッチがありません' };
    let d = 0;
    for (let i = 0; i < 4; i++) {
        down($('btn-d')); d = 1 - d;            // D はクリックのたびに 0 / 1 が入れ替わる
        await sleep(400);
        down($('btn-clk')); await sleep(500); up($('btn-clk')); await sleep(500);
        const q = volt('q-state'), qn = volt('qn-state');
        const ok = d ? q > 2.5 && qn < 1 : q < 1 && qn > 2.5;
        res.steps.push({ d, q, qn, ok });
        res.ok = res.ok && ok;
    }
    res.rate = $('rate').textContent;
    res.error = $('load-error').classList.contains('hidden') ? '' : $('load-error').textContent;
    return res;
})()
