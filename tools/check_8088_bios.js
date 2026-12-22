// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 8088 のボードで、外から持ってきた ROM（tizix の BIOS）と CF カードの中身を流し、FT245 から出る文字を見る式。bench.html で評価する:
//   python -I tools/gen_i88_data.py <bios.bin> <cf.img> work/8088/tizix/data.js
//   node tools/run_bench.mjs --file=tools/check_8088_bios.js
// 回路は tools/check_8088.js と同じ（work/8088/ide/board_after.js。代わりにする部品は sim/board8088.js）。
// 止める条件: 文字に window.__I88_UNTIL（既定 'stage2: entering kernel'）が出る / HLT / 時間切れ（window.__I88_LIMIT_S 秒。既定 1500）。
// 結果: { ok（__I88_WANT の行が全部、順番どおりに出たか）, text, progress（文字が増えた時刻と番地）, … }
(async () => {
    const SRC = window.__I88_BOARD ?? 'work/8088/ide/board_after.js', DATA = window.__I88_DATA ?? 'work/8088/tizix/data.js', LIMIT = (window.__I88_LIMIT_S ?? 1500) * 1000;
    const UNTIL = window.__I88_UNTIL ?? 'stage2: entering kernel';
    const WANT = window.__I88_WANT ?? ['Tizix BIOS for 8088 SBC 0.01', 'IVT OK (low SRAM ok)', 'Booting from ... [via INT 10h]', 'Loading MBR (LBA0) to 7C00 ...', 'Signature OK. Jumping to MBR.'];
    const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(`${src} が読めない`)); document.head.appendChild(s); });
    await load(SRC); await load(DATA);
    if (!window.Board8088) await load('sim/board8088.js');
    const { device } = await SimEngine.initDevice();
    const hex = (v, n = 2) => v.toString(16).toUpperCase().padStart(n, '0');
    const M = PacketSim.IC_MODELS, D = window.I88_DATA;
    const res = { ok: true, notes: [], romSha256: D.romSha256, cfSha256: D.cfSha256 };
    const bad = (m) => { res.ok = false; res.notes.push(m); };
    const keep = { rom: M['28C256'].lut, words: M.CFCARD.stateWords, lut: M.CFCARD.lut };
    M['28C256'].lut = Board8088.romOf(await SimDev.inflate(D.rom));
    res.cardSectors = Board8088.loadCard(await SimDev.inflate(D.cf));
    const { fps, subst } = Board8088.prepare(window.BOARD_AFTER.footprints);
    res.subst = subst;
    const c = PacketSim.buildCircuit({ footprints: fps, tracks: [], vias: [], zones: [] }, { ...PacketSim.DEFAULTS, switchOn: 0.1 });
    M['28C256'].lut = keep.rom; M.CFCARD.stateWords = keep.words; M.CFCARD.lut = keep.lut;
    const f = SimEngine.flatten(c);
    const offOf = (ref) => f.ic.ext[c.ics.findIndex(ic => ic.ref === ref)].off;
    const CPU = offOf('U1'), CX = offOf('J6'), FX = offOf('U15');
    const e = await SimEngine.create(device, f, { dt: 1, batchCap: 4096, probes: [], maxStep: 5, maxIt: 100, K: 16, fused: 'auto' });
    const w0 = performance.now();
    let ticks = 0, st = await e.readIcState(), text = '', txr = 0;
    const take = () => { const t = SimDev.ftTake(st, FX, txr); txr = t.txr; text += String.fromCharCode(...t.bytes); };
    const progress = [];
    while (st[CPU + 8] === 0 && !text.includes(UNTIL) && performance.now() - w0 < LIMIT) {
        for (let k = 0; k < 48; k++) await e.runBatch(4096, { read: false });
        ticks += 48 * 4096; st = await e.readIcState(); take();
        if (progress.length < 200 && (progress.length === 0 || text.length !== progress[progress.length - 1].chars)) progress.push({ ms: +(ticks / 1e6).toFixed(2), chars: text.length, at: `${hex(st[CPU + 13] >>> 16, 4)}:${hex(st[CPU + 13] & 0xffff, 4)}`, n: st[CPU + 12] });
    }
    const full = await e.readIcState(true);
    st = full; take();
    e.destroy();
    const r = SimI88.regs(full, CPU);
    res.simMs = +(ticks / 1e6).toFixed(3); res.wallS = +((performance.now() - w0) / 1000).toFixed(1);
    res.text = text; res.halted = r.halt; res.instructions = r.count;
    res.regs = Object.fromEntries(['ax', 'bx', 'cx', 'dx', 'si', 'di', 'sp', 'bp', 'cs', 'ip', 'ds', 'es', 'ss', 'fl'].map(k => [k, hex(r[k], 4)]));
    res.last = r.log.slice(-8).map(x => `${hex(x.cs, 4)}:${hex(x.ip, 4)}`);
    res.progress = progress.length > 30 ? [...progress.slice(0, 15), '…', ...progress.slice(-15)] : progress;
    res.card = { commands: full[CX + 12], last: hex(full[CX + 13]), mode8: (full[CX + 11] & 1) === 1, dataOut: full[CX + 14], dataIn: full[CX + 15], regReads: full[CX + 21], resets: full[CX + 22], stray: full[CX + 23] };
    let at = 0;
    for (const line of WANT) { const k = text.indexOf(line, at); if (k < 0) { bad(`出ていない行: ${line}`); break; } at = k + line.length; }
    res.reached = text.includes(UNTIL);
    return res;
})()
