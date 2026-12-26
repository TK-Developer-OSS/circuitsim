// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 「ファイル ▸ 開く」の確認。サンプルの表に頼らず、KiCad の基板のファイルから設定を推定して動くか。同じプロファイルで 2 回流す:
//   node tools/run_bench.mjs --file=tools/check_open.js --page=index.html --wait=3000 --profile=<一時フォルダ>     … 1 回目: 基板が無い画面で、ファイルを開く
//   node tools/run_bench.mjs --file=tools/check_open.js --page=index.html --wait=6000 --profile=<同じフォルダ>     … 2 回目: 開いた基板を確かめる
// 開くファイルは window.CHECK_OPEN（既定 od_4558.kicad_pcb.js。tools/pcb2js.py の形の .js を <script> で読み、中の文字列を File にして渡す）。
// window.CHECK_PROJECT = true なら、プロジェクトのファイル（.circuitsim）と基板（.kicad_pcb）をいっしょに開く（題名とつまみの名前がプロジェクトのものになるか。
// プロジェクトだけを選んだときに、基板が無いと知らせるか）
(async () => {
    const name = window.CHECK_OPEN ?? 'od_4558.kicad_pcb.js';
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    if (!window.BOARD) {
        // 1 回目: 基板が無い画面（メニューだけ）。基板データを読み、ファイルとして開く（確認では読み直さず、しまうだけ。2 回目は最後に開いたものとして出る）
        const empty = document.getElementById('board-title').textContent;
        await new Promise((ok, ng) => { const s = document.createElement('script'); s.src = name; s.onload = ok; s.onerror = ng; document.head.appendChild(s); });
        if (window.CHECK_PROJECT) {
            const stem = name.replace(/^.*\//, '').replace(/\.kicad_pcb\.js$/, '');
            const proj = new File([JSON.stringify({ circuitsim: 1, board: `${stem}.kicad_pcb`, settings: { title: 'プロジェクトの確認', potLabels: { RV1: 'DRIVE' } } })], `${stem}.circuitsim`);
            let missing = '';
            try { await CircuitSimBoards.openFiles([proj], { reload: false }); } catch (e) { missing = e.message; }
            const key = await CircuitSimBoards.openFiles([proj, new File([window.KICAD_PCB], `${stem}.kicad_pcb`)], { reload: false });
            return { stage: 1, empty, key, missing };
        }
        const text = `window.KICAD_PCB = ${JSON.stringify(window.KICAD_PCB)};`;
        const key = await CircuitSimBoards.openFiles([new File([text], name.replace(/^.*\//, ''))], { reload: false });
        return { stage: 1, empty, key, menu: document.querySelectorAll('#board-menu [data-act]').length };
    }
    // 2 回目: 推定した設定と、計算（アナログなら sim/dk.js、オシロの振幅）
    const B = BOARD;
    for (let i = 0; i < 40 && !CircuitSimDebug?.engine?.(); i++) await sleep(250);
    const eng = CircuitSimDebug.engine();
    const out = { stage: 2, key: BOARD_KEY, title: B.title, inferred: !!B.inferred, prepare: B.prepare, outputs: B.outputs, unsupported: B.unsupported,
        instruments: (B.instruments ?? []).map(x => `${x.ref}@${x.at} ${x.kind} ${x.plus}/${x.minus} ${x.dc} V`), scope: B.scope?.ch, note: B.note,
        engine: eng ? (eng.kind ?? 'wave') : null, errorBox: document.getElementById('load-error').classList.contains('hidden') ? '' : document.getElementById('load-error').textContent };
    if (B.scope) {
        await sleep(4000);
        const sc = CircuitSimDebug.scope();
        out.scopeLast = sc?.last ? { centers: sc.last.centers } : null;
    }
    const checks = [];
    const ok = (label, c) => checks.push(`${c ? 'ok' : 'NG'} ${label}`);
    ok('ファイルの基板（file:）', String(BOARD_KEY).startsWith('file:'));
    ok('推定した設定', B.inferred);
    if (window.CHECK_PROJECT) {
        ok('プロジェクトの題名', B.title === 'プロジェクトの確認');
        ok('プロジェクトのつまみの名前', B.potLabels?.RV1 === 'DRIVE');
        ok('キーはプロジェクトのファイル', /\.circuitsim$/.test(BOARD_KEY));
        const p = CircuitSimBoards.projectOf(B);
        ok('保存の形（circuitsim: 1、board、settings）', p.circuitsim === 1 && /\.kicad_pcb$/.test(p.board) && p.settings.title === 'プロジェクトの確認' && !('file' in p.settings));
    }
    if (/od_4558/.test(name)) {
        ok('アナログ', B.prepare === 'analog');
        ok('電源 J1 9 V', B.instruments?.some(x => x.kind === 'dc' && x.at === 'J1' && x.dc === 9 && x.plus === '2' && x.minus === '1'));
        ok('発生器 J2', B.instruments?.some(x => x.kind === 'sine' && x.at === 'J2'));
        ok('オシロ IN と OUT', B.scope?.ch?.join() === 'IN,OUT');
        ok('アナログの版', eng?.kind === 'dk');
    }
    if (/dff_74ls00/.test(name)) ok('出力 Q と QN', out.outputs?.join() === 'Q,QN');
    ok('エンジンがある', !!eng);
    ok('エラーの欄が出ていない', !out.errorBox);
    out.checks = checks;
    out.pass = checks.every(c => c.startsWith('ok'));
    return out;
})()
