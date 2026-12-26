// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 定番の回路の基板を、画面で開いて確かめる（電源の推定、部品の割り当て、実時間の速さ、LED の動き）。先に node tools/make_test_boards.mjs
//   node tools/run_bench.mjs --file=tools/check_mixed.js "--page=index.html?pcb=file:///D:/…/work/mixed/astable.circuitsim.js" --wait=3000       （astable roulette ldr_relay counter7。1 枚 10 秒）
(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms)), D = window.CircuitSimDebug;
    for (let i = 0; i < 60 && !D?.latest?.(); i++) await sleep(250);
    const eng = D.engine(), name = BOARD.title, r2 = (x) => +x.toFixed(2);
    const errorBox = document.getElementById('load-error');
    const out = { name, engine: eng?.constructor?.name, dt: eng?.dt, N: eng?.N, NE: eng?.NE, instruments: (BOARD.instruments ?? []).map(x => `${x.net ?? x.at} ${x.dc} V`), on: BOARD.on, tickNs: BOARD.tickNs, outputs: BOARD.outputs, note: BOARD.note, error: errorBox.classList.contains('hidden') ? '' : errorBox.textContent };
    const checks = [], ok = (l, c) => checks.push(`${c ? 'ok' : 'NG'} ${l}`);
    const watch = async (sec) => { const log = [], t0 = performance.now(), s0 = D.simNs(); while (performance.now() - t0 < sec * 1000) { log.push(D.leds()); await sleep(20); } out.speed = r2((D.simNs() - s0) * 1e-6 / (performance.now() - t0)); return log; };
    const btn = (l) => [...document.querySelectorAll('#switches button')].find(b => b.textContent.startsWith(l));
    const press = async (l, ms = 150) => { const b = btn(l); b.onpointerdown(new PointerEvent('pointerdown', { pointerId: 1 })); await sleep(ms); b.onpointerup(new PointerEvent('pointerup', { pointerId: 1 })); await sleep(ms); };
    ok('エラーなし', !out.error);
    ok('DK 法の版で動く', eng?.NE !== undefined && eng?.dt >= 1000);
    if (name === 'astable') {
        const log = await watch(4), flips = log.filter((x, i) => i && (x.D1 > 1) !== (log[i - 1].D1 > 1)).length;
        out.flips = flips;
        ok('交互に光る', log.filter(x => (x.D1 > 1) !== (x.D2 > 1)).length > 0.8 * log.length);
        ok('点滅する（0.6 秒ほどの周期）', flips >= 6 && flips <= 20);
        ok('電池の − を GND に、スイッチは入っている', BOARD.on?.[0] === 'SW1' && BOARD.instruments[0].dc === 9);
    } else if (name === 'roulette') {
        const log = await watch(4), seq = [];
        for (const x of log) { const on = Object.keys(x).filter(k => x[k] > 1); if (on.length === 1 && seq.at(-1) !== on[0]) seq.push(on[0]); }
        out.seq = seq.slice(0, 14).join(' ');
        const n = seq.map(s => +s.slice(1)), good = n.slice(1).filter((v, i) => v === n[i] % 10 + 1).length;
        ok('順に流れる', n.length > 12 && good >= n.length - 3);
    } else if (name === 'ldr_relay') {
        const slider = document.querySelector('[data-pot=R1] input'), set = async (v) => { slider.value = v; slider.dispatchEvent(new Event('input', { bubbles: true })); await sleep(700); };
        await set(0.05); const dark = D.leds().D2;
        await set(0.95); const light = D.leds().D2;
        await set(0.05); const dark2 = D.leds().D2;
        out.leds = { dark, light, dark2 };
        ok('明るくすると、リレーが入って LED が光る', dark < 0.05 && light > 1 && dark2 < 0.05);
        ok('足の並びの注意', /足の並び/.test(BOARD.note));
    } else if (name === 'counter7') {
        const PAT = { ABCDEF: 0, BC: 1, ABDEG: 2, ABCDG: 3, BCFG: 4, ACDFG: 5, CDEFG: 6, ACDEFG: 6, ABC: 7, ABCDEFG: 8, ABCFG: 9, ABCDFG: 9 };
        const read = () => { const l = D.leds(); return PAT['ABCDEFG'.split('').filter(s => l['DS1.' + s] > 0.5).join('')]; };
        const seen = [read()];
        for (let i = 0; i < 11; i++) { await press('COUNT'); seen.push(read()); }
        out.seen = seen.join(' ');
        ok('押すたびに 1 ずつ増える', seen.slice(1).every((x, i) => x === (seen[i] + 1) % 10));
    }
    if (out.speed !== undefined) ok('実時間で動く', out.speed > 0.9);
    return { ok: checks.every(c => c.startsWith('ok')), checks, ...out };
})()
