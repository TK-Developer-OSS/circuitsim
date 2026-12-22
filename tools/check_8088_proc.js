// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 8088 のボードを高速版（手続き単位、sim/proc.js）で流して、精密版（tools/check_8088.js）と同じ結果になるかを確かめる式。bench.html で評価する:
//   node tools/run_bench.mjs --file=tools/check_8088_proc.js        （1 分以内）
// 回路とプログラムは tools/check_8088.js と同じ（KiCad のネットリストそのまま、CF カードを読み書きして "OK" を出して HLT）。
// 見るもの: 表を作るのにかかった時間と、応答を左右するビット。出力のぶつかり（fight。止めない注意）。FT245 から出た文字、HLT で止まった番地、RAM の中の 2 つのバッファ、カードの中の LBA 9、障害の記録、速さ（実時間の何倍か）。
// 変えられるもの: window.__I88_BOARD（回路）、window.__I88_DATA（tizix の BIOS と起動ディスクを載せるとき。tools/gen_i88_data.py の出力）、window.__I88_UNTIL（その文字が出たら終わり）、window.__I88_SIM_MS（流す長さの上限 [ms]）、window.__I88_TEXT_MAX（結果に載せる文字の上限。既定 300）、window.__I88_DUMP（終わったときの RAM の中身を結果に載せる。[[番地, バイト数], …]）
// 結果: { ok, text, … }
(async () => {
    const SRC = window.__I88_BOARD ?? 'work/8088/ide/board_after.js', DATA = window.__I88_DATA, UNTIL = window.__I88_UNTIL, SIM_MS = window.__I88_SIM_MS ?? (DATA ? 60000 : 100), TEXT_MAX = window.__I88_TEXT_MAX ?? 300;
    const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(`${src} が読めない`)); document.head.appendChild(s); });
    await load(SRC);
    if (!window.Board8088) await load('sim/board8088.js');
    if (DATA) await load(DATA);
    const { device } = await SimEngine.initDevice();
    const hex = (v, n = 2) => v.toString(16).toUpperCase().padStart(n, '0');
    const { BUF, BUF2 } = Board8088;
    const M = PacketSim.IC_MODELS;
    const { fps, subst } = Board8088.prepare(window.BOARD_AFTER.footprints, { reset: true });
    const res = { ok: true, notes: [], parts: fps.length };
    const bad = (m) => { res.ok = false; res.notes.push(m); };
    let rom, STOP = -1, want = null, img = null;
    if (DATA) {
        const d = window.I88_DATA;
        rom = Board8088.romOf(await SimDev.inflate(d.rom));
        Board8088.loadCard(await SimDev.inflate(d.cf));
    } else {
        const p = Board8088.program();
        rom = p.rom; STOP = p.stop; want = p.want;
        img = Board8088.cardImage();
        M.CFCARD.image = SimDev.cfImage(img);
    }
    const keepRom = M['28C256'].lut;
    M['28C256'].lut = rom;
    const c = PacketSim.buildCircuit({ footprints: fps, tracks: [], vias: [], zones: [] }, { ...PacketSim.DEFAULTS, switchOn: 0.1 });
    M['28C256'].lut = keepRom;
    const f = SimEngine.flatten(c);
    const offOf = (ref) => f.ic.ext[c.ics.findIndex(ic => ic.ref === ref)].off;
    const CPU = offOf('U1'), CX = offOf('J6'), FX = offOf('U15'), RX = offOf('U12');
    const t0 = performance.now();
    let e;
    try { e = await SimEngine.createProc(device, f, { icNames: c.ics.map(ic => ic.ref) }); }
    catch (err) { return { ok: false, notes: [`高速版を作れない: ${err.message}`], stack: (err.stack ?? '').split('\n').slice(0, 6) }; }
    res.buildS = +((performance.now() - t0) / 1000).toFixed(1);
    res.keys = e.report.keys; res.keyMask = e.report.keyMask; res.warnings = e.report.warnings; res.halfNs = e.halfNs;
    res.cycles = e.report.cycles.map(cy => ({ name: cy.name, slackNs: cy.slackNs, faults: cy.faults.length }));
    res.samples = e.model.samps.length; res.actions = e.model.acts.length; res.sims = e.report.sims; res.prepMs = e.report.prepMs; res.shaderChars = e.source.length;
    // 流す: 1 回 = 回路内の 2 ms。HLT するか、決めた文字が出るか、障害で止まるまで
    const w0 = performance.now(), stepH = Math.round((window.__I88_STEP_MS ?? 2) * 1e6 / e.halfNs);
    let text = '', out = null, simNs = 0;
    const fifo = e.fifos[0];
    while (simNs < SIM_MS * 1e6) {
        out = await e.run(stepH, { read: true });
        simNs = out.simNs;
        text = String.fromCharCode(...fifo.out);
        if (out.fault || out.icState[CPU + 8] !== 0 && !DATA) break;
        if (UNTIL && text.includes(UNTIL)) break;
    }
    res.wallS = +((performance.now() - w0) / 1000).toFixed(2); res.simMs = +(simNs / 1e6).toFixed(3);
    res.speed = +(simNs / 1e6 / (performance.now() - w0)).toFixed(3);       // 実時間の何倍か
    const full = (await e.run(0, { read: true, full: true })).icState;
    const r = SimI88.regs(full, CPU);
    res.text = text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) + "…" : text; res.textLen = text.length; res.halted = r.halt; res.instructions = r.count; res.fault = out.fault ? { kinds: out.fault.kinds, cycle: out.fault.cycle, addr: hex(out.fault.addr, 5), data: hex(out.fault.data), ns: out.fault.ns, detail: out.fault.detail } : null;
    res.fight = out.fight;       // 出力のぶつかり（止めない注意）
    res.regs = Object.fromEntries(['ax', 'bx', 'cx', 'dx', 'si', 'di', 'sp', 'bp', 'cs', 'ip', 'ds', 'es', 'ss', 'fl'].map(k => [k, hex(r[k], 4)]));
    res.last = r.log.slice(-6).map(x => `${hex(x.cs, 4)}:${hex(x.ip, 4)}`);
    res.card = { commands: full[CX + 12], last: hex(full[CX + 13]), mode8: (full[CX + 11] & 1) === 1, dataOut: full[CX + 14], dataIn: full[CX + 15], regReads: full[CX + 21], resets: full[CX + 22] };
    if (window.__I88_DUMP) res.dump = window.__I88_DUMP.map(([at, n]) => ({ at: hex(at, 5), bytes: Array.from(full.subarray(RX + at, RX + at + n), v => hex(v & 0xff)).join(' ') }));       // RAM の中身（[番地, バイト数] の並び）
    if (out.fault) bad(`障害で止まった: ${out.fault.kinds.join('、')}`);
    if (!DATA) {
        if (!r.halt) bad('HLT まで進まなかった');
        if (text !== want) bad(`FT245 から出た文字が違う: ${JSON.stringify(text)}（正しくは ${JSON.stringify(want)}）`);
        if (r.halt && r.ip !== ((STOP + 1) & 0xffff)) bad(`止まった番地が違う: ${hex(r.ip, 4)}（OK のあとの HLT は ${hex(STOP, 4)}）`);
        const idWords = SimDev.cfTable().subarray(1), idBytes = Uint8Array.from({ length: 512 }, (_, i) => (idWords[i >> 1] >> (8 * (i & 1))) & 0xff);
        const ram = (at) => Uint8Array.from(full.subarray(RX + at, RX + at + 512));
        const diff = (x, y) => { let n = 0; for (let i = 0; i < 512; i++) if (x[i] !== y[i]) n++; return n; };
        const card9 = new Uint8Array(new Uint32Array(full.subarray(CX + SimDev.CF.HEAD + 9 * 128, CX + SimDev.CF.HEAD + 10 * 128)).buffer);
        res.buffers = { 'IDENTIFY（RAM 1000h）とカードの違い': diff(ram(BUF), idBytes), '読み戻し（RAM 1400h）とカードの IDENTIFY の違い': diff(ram(BUF2), idBytes), 'カードの中の LBA 9 と IDENTIFY の違い': diff(card9, idBytes) };
        if (r.halt && Object.values(res.buffers).some(v => v)) bad('バッファの中身が合わない');
    } else if (UNTIL && !text.includes(UNTIL)) bad(`${JSON.stringify(UNTIL)} が出なかった`);
    e.destroy();
    return res;
})()
