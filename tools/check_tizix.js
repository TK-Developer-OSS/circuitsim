// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html）で、tizix の基板が起動してシェルが使えるかを確かめる式。
//   node tools/run_bench.mjs --file=tools/check_tizix.js --page=index.html?board=tizix --wait=4000
// 見ること: 高速版（手続き単位）で動く / 起動のカウントダウンが 32 から 01 まで順に出る / BOOTING NOW ! と SYSTEM STATUS CODE [5F] が出る /
//   SD カードから読んでシェルのプロンプト [/root]# が出る / ls、ps、cat /etc/rc を打つと答えが返る（キー入力は割り込みで受ける）/
//   回路内の時間が実時間どおりに進む（8 MHz）/ 障害もエラーも出ない
// globalThis.__PRECISE = true にすると、プロンプトのあとで 1 µs の段（精密版）へ切り替えて戻し、続きから動くかも見る。
// globalThis.__PRECISE = 4 なら 100 ns の段（刻み 100 ps、配線を遅延線で解く版）で同じことをする（進むのが 10 分の 1 なので、50 秒待つ）。
// 結果: { ok, notes: [合わなかった所], bootSec（プロンプトまでの実時間）, simSec, screen（コンソールの最後の画面）, … }
(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const $ = (id) => document.getElementById(id);
    const D = window.CircuitSimDebug;
    const res = { ok: true, notes: [] };
    const bad = (m) => { res.ok = false; res.notes.push(m); };
    const text = () => D.term.text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
    const waitFor = async (pat, ms, from = 0) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (pat.test(text().slice(from))) return true; if ($('load-error') && !$('load-error').classList.contains('hidden')) return false; await sleep(100); } return false; };
    const t0 = performance.now();
    for (let i = 0; i < 600 && !D.engine(); i++) await sleep(100);       // シェーダーの組み立てを待つ（最長 60 秒）
    res.startSec = +((performance.now() - t0) / 1000).toFixed(1);
    const e0 = D.engine();
    if (!e0) { bad('エンジンが始まらない: ' + ($('load-error')?.textContent ?? '')); return res; }
    res.kind = e0.kind;
    if (e0.kind !== 'proc') bad('高速版（手続き単位）で動いていない');
    res.report = { keys: e0.report?.keys, warnings: e0.report?.warnings, cycles: e0.report?.cycles?.map(cy => `${cy.name}: 余裕 ${cy.slackNs === null ? '—' : cy.slackNs.toFixed(0) + ' ns'}`) };
    // 1) 起動: カウントダウン → BOOTING NOW ! → プロンプト
    const sim0 = D.simNs(), w0 = performance.now();
    if (!await waitFor(/\[\/root\]# $/, 90000)) bad('プロンプト [/root]# が出ない');
    res.bootSec = +((performance.now() - t0) / 1000).toFixed(1);
    res.rate = $('rate').textContent;
    res.speed = +(((D.simNs() - sim0) / 1e9) / ((performance.now() - w0) / 1000)).toFixed(3);       // 回路内の時間 ÷ 実時間（1 なら実時間どおり）
    if (res.speed < 0.97 || res.speed > 1.03) bad(`実時間どおりに進んでいない（${res.speed} 倍）`);
    const boot = text();
    const count = [...boot.matchAll(/^([0-9A-F]{2})$/gm)].map(m => m[1]);
    const want = Array.from({ length: 50 }, (_, i) => (50 - i).toString(16).toUpperCase().padStart(2, '0'));
    if (count.join(' ') !== want.join(' ')) bad(`カウントダウンが 32 から 01 まで順に出ていない: ${count.join(' ').slice(0, 200)}`);
    for (const s of ['BOOTING NOW !', 'SYSTEM STATUS CODE [5F]', 'LOAD MBR...', 'FAT Drive DETECTED', 'Driver LOADED']) if (!boot.includes(s)) bad(`起動の表示に「${s}」がない`);
    // 2) コマンド
    const run = async (cmd, pat, ms = 20000) => {
        const from = text().length;
        D.type(cmd + '\r');
        const ok = await waitFor(new RegExp(pat.source + '[\\s\\S]*\\[/root\\]# $'), ms, from);
        if (!ok) bad(`${cmd}: 答えが返らない（${JSON.stringify(text().slice(from).slice(0, 300))}）`);
        return text().slice(from);
    };
    res.ls = (await run('ls', /ls\n/)).trim().split('\n').slice(1, -1).join(' ');
    res.ps = (await run('ps', /BLK ST CMD ARGS\n0 \w+ \(init\)/)).trim().split('\n').slice(1, -1).join(' | ');
    res.cat = (await run('cat /etc/rc', /rsyslog boot-ok/)).trim().split('\n').slice(1, -1).join(' | ');
    res.echo = (await run('echo hello tizix', /\nhello tizix\n/)).trim().split('\n').slice(1, -1).join(' | ');
    // 3) 精密版へ切り替えて戻す（頼まれたときだけ。精密版は実時間の 100 万分の 1 なので、進むのは数 µs）
    if (globalThis.__PRECISE) {
        const waitKind = async (want, ms) => { const w = performance.now(); while (performance.now() - w < ms) { const e = D.engine(); if (e && (e.kind === 'proc') === (want === 'proc')) return true; await sleep(100); } return false; };
        const z80 = async () => { const e = D.engine(), st = await e.readIcState(), X = e.icExt.find(x => x.kind === 5).off; return { n: st[X + 22], pc: st[X + 23] }; };
        const pi = globalThis.__PRECISE === true ? 3 : globalThis.__PRECISE, pname = $('scale-steps').children[pi].textContent;
        $('scale-steps').children[pi].click();
        if (!await waitKind('tick', 120000)) bad(`${pname} の段で精密版に切り替わらない`);
        res.toPrecise = D.handNote();
        await sleep(500);
        const a = await z80(); await sleep(5000 * 10 ** (pi - 3)); const b = await z80();
        let lo = Infinity, hi = -Infinity; for (const x of D.latest()?.v ?? []) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
        res.precise = { step: pname, dt: D.engine().dt, instr: b.n - a.n, pc: b.pc.toString(16), rate: $('rate').textContent, volts: [+lo.toFixed(2), +hi.toFixed(2)] };
        if (b.n <= a.n) bad('精密版で命令が進んでいない');
        $('scale-steps').children[0].click();
        if (!await waitKind('proc', 120000)) bad('1 s の段で高速版に戻らない');
        res.toFast = D.handNote();
        await sleep(500);
        res.afterBack = (await run('ls', /ls\n/, 30000)).trim().split('\n').slice(1, -1).join(' ');
        if (res.afterBack !== res.ls) bad(`精密版から戻ったあとの ls が違う: ${res.afterBack}`);
    }
    res.simSec = +(D.simNs() / 1e9).toFixed(2);
    res.fault = D.faults?.length ? JSON.stringify(D.faults[D.faults.length - 1]).slice(0, 600) : '';
    if (res.fault) bad('障害が出た');
    const err = $('load-error');
    res.error = err && !err.classList.contains('hidden') ? err.textContent : '';
    if (res.error) bad('エラーが出た');
    res.screen = D.term.grid.map(r => r.join('').trimEnd()).filter((l, i, a) => l || a.slice(i).some(x => x)).join('\n');
    return res;
})()
