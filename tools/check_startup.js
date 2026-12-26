// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 起動の時間の内訳（index.html の CS_MARK の印）。計算が進み始めるまで待って、印と、前の印からの差を返す
//   node tools/run_bench.mjs --file=tools/check_startup.js "--page=index.html?pcb=<file:///…circuitsim.js を URL エンコードしたもの>" --wait=1000
//   node tools/run_bench.mjs --file=tools/check_startup.js --page=index.html?board=z80 --wait=1000
(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 120000 && !(window.CS_T ?? []).some(([n]) => n.startsWith('first-sim'))) await new Promise(r => setTimeout(r, 100));
    const T = window.CS_T ?? [];
    const res = performance.getEntriesByType('resource').filter(r => r.duration > 50).map(r => `${r.name.replace(/^.*\//, '').slice(0, 40)} ${Math.round(r.startTime)}→${Math.round(r.responseEnd)} ms`);
    const nav = performance.getEntriesByType('navigation')[0];
    return {
        marks: T.map(([n, t], i) => `${n.padEnd(22)} ${String(t).padStart(6)} ms  (+${t - (i ? T[i - 1][1] : 0)})`),
        slowFiles: res,
        domContentLoaded: Math.round(nav?.domContentLoadedEventEnd ?? 0),
        engine: document.getElementById('engine')?.textContent.slice(0, 160),
    };
})()
