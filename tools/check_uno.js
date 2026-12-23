// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html?board=uno）で、Arduino Uno のボードが動くことを確かめる式:
//   node tools/run_bench.mjs --file=tools/check_uno.js "--page=index.html?board=uno" --wait=2500               （実時間 = 高速版。約 15 秒）
//   node tools/run_bench.mjs --file=tools/check_uno.js "--page=index.html?board=uno&scale=-4.5" --wait=2500    （精密版。約 30 秒）
// 高速版: 回路内の時間が実時間で進む、13 番の LED が点いたり消えたりする、+3.3 V と電源の LED、シリアルモニタに文字が出る。精密版: 命令が進む、足の電圧、3.3 V
(async () => {
    const D = window.CircuitSimDebug, sleep = (ms) => new Promise(r => setTimeout(r, ms)), res = { ok: true, notes: [] }, bad = (m) => { res.ok = false; res.notes.push(m); };
    const t0 = performance.now(), until = async (f, ms) => { const t = performance.now(); while (!f() && performance.now() - t < ms) await sleep(100); return f(); };
    const outs = () => document.getElementById('outputs').innerText.replace(/\n/g, ' '), avr = () => { const e = D.engine(), i = e.icExt.findIndex(x => x.kind === 14); return e.readIcState(true).then(st => SimAvr.regs(st, e.icExt[i].off)); };
    await until(() => D.engine() && D.simNs() > 0, 40000);
    if (!D.engine()) { bad('エンジンができない: ' + document.getElementById('load-error').textContent + document.getElementById('engine').textContent); return res; }
    const fast = D.engine().kind === 'proc'; res.fast = fast; res.readyS = +((performance.now() - t0) / 1000).toFixed(1);
    if (fast) {
        await until(() => D.engine().tune.on, 20000); res.tune = D.engine().tune; await sleep(1500);
        const a = D.simNs(), t = performance.now(), seen = []; let last = null;
        while (performance.now() - t < 4200) { const v = outs(), l = D.leds(), on = /D13 [3-5]/.test(v); if (on !== last) { seen.push([Math.round(performance.now() - t), v, l]); last = on; } await sleep(30); }
        res.realtime = +((D.simNs() - a) / 1e6 / (performance.now() - t)).toFixed(3); res.blink = seen;
        if (Math.abs(res.realtime - 1) > 0.05) bad(`実時間で進んでいない: ${res.realtime}`);
        if (seen.length < 4) bad('13 番が 1 秒ごとに変わらない');
        const sel = document.getElementById('sketch'); sel.value = 'Serial'; sel.onchange();
        if (!await until(() => D.term.text.includes('count = 0'), 15000)) bad('シリアルモニタに文字が出ない');
        res.text = D.term.text;
    } else {
        const c0 = await avr(), s0 = D.simNs(), t = performance.now(); await sleep(8000); const c1 = await avr();
        res.instructions = [c0.count, c1.count]; res.usPerSec = +((D.simNs() - s0) / 1000 / ((performance.now() - t) / 1000)).toFixed(1); res.regs = { pc: c1.pc, sp: c1.sp, cyc: c1.cyc, bad: c1.bad };
        if (c1.count <= c0.count) bad('命令が進んでいない');
        if (c1.bad) bad('知らない命令で止まった');
        res.cyclesPerUs = +(c1.cyc / (D.simNs() / 1000)).toFixed(2); await until(() => /D13 [45]\./.test(outs()), 15000);
        if (!/D13 [45]\./.test(outs())) bad('13 番が High にならない');
    }
    res.outputs = outs(); res.leds = D.leds(); res.engine = document.getElementById('engine').textContent; res.error = document.getElementById('load-error').textContent;
    if (!/3V 3\.[23]/.test(res.outputs)) bad('+3.3 V が出ていない');
    if (D.faults.length) bad(`障害が出た: ${JSON.stringify(D.faults[0]).slice(0, 200)}`);
    return res;
})()
