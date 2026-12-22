// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html?board=i8088）で、8088 のボードが動くことを確かめる式:
//   python -I tools/pcb_wirewrap.py <基板.kicad_pcb> work/8088/screen/board8088.js --drop U10,X2 --move X1.5=CPU_CLK
//   node tools/run_bench.mjs --file=tools/check_i88_screen.js --page=index.html?board=i8088 --wait=4000                （実時間 = 高速版。約 30 秒。大半はシェーダーの組み立て）
//   node tools/run_bench.mjs --file=tools/check_i88_screen.js --page=index.html?board=i8088&scale=-4.5 --wait=4000     （精密版。約 1 分）
// 高速版で見るもの: コンソールに最後（OK）まで出る、HALT している、8088 の欄が出る、RESET が下がっている、障害が出ていない。
// 精密版で見るもの: コンソールに "BOOT" が出る（その前の 1 バイトは電源投入のごみ）、8088 の欄が出る、RESET が下がっている、進む速さ。
//   精密版で最後まで（OK が出て HLT）は 約 10〜15 分かかるので、ここでは見ない（回路そのものの確認は tools/check_8088.js、高速版は tools/check_8088_proc.js）。
(async () => {
    const D = window.CircuitSimDebug, sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const res = { ok: true, notes: [] }, bad = (m) => { res.ok = false; res.notes.push(m); };
    const t0 = performance.now();
    while (!D.engine() && performance.now() - t0 < 120000) await sleep(500);          // エンジンができるまで（高速版はシェーダーの組み立てに 10 秒あまり）
    const fast = D.engine()?.kind === 'proc', want = fast ? 'OK\r\n' : 'BOOT\r\n';
    while (!D.term.text.includes(want) && !D.faults.length && performance.now() - t0 < 120000) await sleep(500);
    if (fast) await sleep(1000);
    res.fast = fast;
    res.waitS = +((performance.now() - t0) / 1000).toFixed(1);
    res.text = D.term.text; res.simUs = +(D.simNs() / 1000).toFixed(1);
    res.usPerSec = +(D.simNs() / 1000 / ((performance.now() - t0) / 1000 + 4)).toFixed(1);
    res.engine = document.getElementById('engine').textContent;
    res.error = document.getElementById('load-error').textContent;
    res.outputs = document.getElementById('outputs').innerText.replace(/\n/g, ' ');
    res.cpu = [...document.querySelectorAll('span')].find(el => el.textContent === '8088 の実行')?.nextElementSibling?.textContent ?? null;
    res.draw = D.draw();
    if (res.error) bad(`読み込みの誤り: ${res.error}`);
    if (!res.text.includes(want)) bad(`コンソールに ${JSON.stringify(want)} が出ない`);
    if (fast && res.text !== 'BOOT\r\nCIRCUITSIM CF CARD  \r\nSEC=00000800\r\nOK\r\n') bad('コンソールの文字が違う');
    if (fast && !/HALT/.test(res.cpu ?? '')) bad('HALT していない');
    if (D.faults.length) bad(`障害が出た: ${D.faults[0].kinds?.join('、')}`);
    res.prepMs = D.engine()?.report?.prepMs ?? null;
    if (!res.cpu) bad('8088 の欄が出ていない');
    if (!/CPU_RESET 0\.\d\d V/.test(res.outputs)) bad('RESET が下がっていない');
    return res;
})()
