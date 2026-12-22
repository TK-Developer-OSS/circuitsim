// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 8088 のボードで、ROM に入れた 8088 のプログラムが CF カード（True IDE、8 ビット PIO）を読み書きできるかを確かめる式。bench.html で評価する:
//   python tools/net2board.py <回路図のネットリスト.net> work/8088/ide/board_after.js --name BOARD_AFTER
//   node tools/run_bench.mjs --file=tools/check_8088.js        （約 8〜10 分。精密版 = 1 ns 刻み）
// 回路は KiCad のネットリストそのまま。モデルのある部品だけを載せ、次のものは代わりの部品にする（結果の subst に出る）:
//   X1 + U2（9.8304 MHz を 74LS161 で 2 分周）→ 4.9152 MHz の発振器を CPU_CLK へ直接
//   J6（CF カードの変換基板）→ CF カードのモデル。U15（秋月の FT245 モジュール）→ FT245 のモデル。どちらも +5V は別の足で入れる（IDE には電源の足が無い / モジュールは USB から電源をもらう）
//   BSS138 → 2N7000 のモデル
// U1 は 8088 のモデル（sim/i8088.js）、U12 は 512 KB の RAM、U14 の ROM に下のプログラムを入れる。
// プログラム（F000:8000 から。リセットの番地 FFFF0h からここへ飛ぶ）:
//   スタックを RAM に置く → "BOOT" を FT245 へ出す → CF の BSY 明けを待つ → ドライブ選択 → 8 ビットモード（SET FEATURES 01h）→ IDENTIFY を RAM の 1000h へ読む
//   → 型番の先頭 20 文字とセクタ数（16 進）を出す → 読んだ 512 バイトを LBA 9 へ書く → LBA 9 を RAM の 1400h へ読み戻す → REPE CMPSB で比べる → "OK" か "NG" を出して HLT
// 見るもの: FT245 から出た文字、HLT で止まった番地、RAM の中の 2 つのバッファ、カードの中の LBA 9、カードの側の数（コマンドの数、選ばれずに来た信号の数）。
// 結果: { ok, text, … }
(async () => {
    const SRC = window.__I88_BOARD ?? 'work/8088/ide/board_after.js', LIMIT = (window.__I88_LIMIT_S ?? 900) * 1000;
    const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(`${src} が読めない`)); document.head.appendChild(s); });
    await load(SRC);
    if (!window.Board8088) await load('sim/board8088.js');
    const { device } = await SimEngine.initDevice();
    const hex = (v, n = 2) => v.toString(16).toUpperCase().padStart(n, '0');
    const { BUF, BUF2 } = Board8088;

    const { rom, bytes: prog, stop: STOP, want } = Board8088.program();

    // カードの中身: セクタ s の i 番目のバイト = (s × 37 + i × 11 + (i >> 8)) & FFh
    const img = Board8088.cardImage();
    const idWords = SimDev.cfTable().subarray(1), idBytes = Uint8Array.from({ length: 512 }, (_, i) => (idWords[i >> 1] >> (8 * (i & 1))) & 0xff);

    // ネットリストの基板を、シミュレータに載せる形にする（代わりにする部品は sim/board8088.js）
    const M = PacketSim.IC_MODELS;
    const { fps, subst, dropped } = Board8088.prepare(window.BOARD_AFTER.footprints, { reset: !window.__I88_NO_RESET });
    const res = { ok: true, notes: [], parts: fps.length, subst, noModel: dropped, programBytes: prog.length };
    const bad = (m) => { res.ok = false; res.notes.push(m); };
    const keepRom = M['28C256'].lut;
    M['28C256'].lut = rom;
    M.CFCARD.image = SimDev.cfImage(img);
    const c = PacketSim.buildCircuit({ footprints: fps, tracks: [], vias: [], zones: [] }, { ...PacketSim.DEFAULTS, switchOn: 0.1 });
    M['28C256'].lut = keepRom;
    const f = SimEngine.flatten(c);
    const offOf = (ref) => f.ic.ext[c.ics.findIndex(ic => ic.ref === ref)].off;
    const CPU = offOf('U1'), CX = offOf('J6'), FX = offOf('U15'), RX = offOf('U12');
    const probeNets = ['CPU_RESET', '~{XT_BUS_RESET}', 'CPU_READY', 'CPU_INTR', 'Net-(U1-NMI)', 'Net-(U15-WR)', 'Net-(U15-~{RD})'].filter(n => c.nodeIndex[n] !== undefined);
    const e = await SimEngine.create(device, f, { dt: 1, batchCap: 4096, probes: probeNets.map(n => c.nodeIndex[n]), maxStep: 5, maxIt: 100, K: 16, fused: 'auto' });
    const w0 = performance.now();
    const first = await e.runBatch(4096, { read: true });
    res.volts = Object.fromEntries(probeNets.map((n, i) => [n, `${Math.min(...first.probe[i]).toFixed(2)}〜${Math.max(...first.probe[i]).toFixed(2)} V`]));
    let ticks = 4096, st = await e.readIcState(), text = '', txr = 0;
    const take = () => { const t = SimDev.ftTake(st, FX, txr); txr = t.txr; text += String.fromCharCode(...t.bytes); };
    const progress = [];
    while (st[CPU + 8] === 0 && performance.now() - w0 < LIMIT) {
        for (let k = 0; k < 48; k++) await e.runBatch(4096, { read: false });
        ticks += 48 * 4096; st = await e.readIcState(); take();
        if (progress.length < 40 && (progress.length === 0 || text.length !== progress[progress.length - 1].chars)) progress.push({ ms: +(ticks / 1e6).toFixed(2), chars: text.length, at: `${hex(st[CPU + 13] >>> 16, 4)}:${hex(st[CPU + 13] & 0xffff, 4)}` });
    }
    const full = await e.readIcState(true);
    st = full; take();
    e.destroy();
    const r = SimI88.regs(full, CPU);
    res.simMs = +(ticks / 1e6).toFixed(3); res.wallS = +((performance.now() - w0) / 1000).toFixed(1);
    res.text = text; res.halted = r.halt; res.instructions = r.count;
    res.regs = Object.fromEntries(['ax', 'bx', 'cx', 'dx', 'si', 'di', 'sp', 'bp', 'cs', 'ip', 'ds', 'es', 'ss', 'fl'].map(k => [k, hex(r[k], 4)]));
    res.last = r.log.slice(-6).map(x => `${hex(x.cs, 4)}:${hex(x.ip, 4)}`);
    res.progress = progress;
    if (!r.halt) bad('HLT まで進まなかった（時間切れ）');
    // 電源投入の瞬間（全部の接点が 0 V から始まる）に、FT245 の WR が 1 回下がって、そのときバスに出ていた値（ROM の先頭のバイト）が 1 バイト書かれる。プログラムの出力とは分けて記録する
    const bootAt = text.indexOf('BOOT');
    if (bootAt > 0) { res.powerOnBytes = [...text.slice(0, bootAt)].map(ch => hex(ch.charCodeAt(0))).join(' '); text = text.slice(bootAt); res.text = text; }
    if (text !== want) bad(`FT245 から出た文字が違う: ${JSON.stringify(text)}（正しくは ${JSON.stringify(want)}）`);
    if (r.halt && r.ip !== ((STOP + 1) & 0xffff)) bad(`止まった番地が違う: ${hex(r.ip, 4)}（OK のあとの HLT は ${hex(STOP, 4)}）`);
    // RAM の中の 2 つのバッファと、カードの中の LBA 9
    const ram = (at) => Uint8Array.from(full.subarray(RX + at, RX + at + 512));
    const diff = (x, y) => { let n = 0; for (let i = 0; i < 512; i++) if (x[i] !== y[i]) n++; return n; };
    const card9 = new Uint8Array(new Uint32Array(full.subarray(CX + SimDev.CF.HEAD + 9 * 128, CX + SimDev.CF.HEAD + 10 * 128)).buffer);
    res.buffers = { 'IDENTIFY（RAM 1000h）とカードの違い': diff(ram(BUF), idBytes), '読み戻し（RAM 1400h）とカードの IDENTIFY の違い': diff(ram(BUF2), idBytes), 'カードの中の LBA 9 と IDENTIFY の違い': diff(card9, idBytes) };
    if (r.halt && Object.values(res.buffers).some(v => v)) bad('バッファの中身が合わない');
    res.card = { commands: full[CX + 12], last: hex(full[CX + 13]), mode8: (full[CX + 11] & 1) === 1, dataOut: full[CX + 14], dataIn: full[CX + 15], regReads: full[CX + 21], resets: full[CX + 22], stray: full[CX + 23] };
    // stray = カードが選ばれていないときに来た /DIOR・/DIOW の数。I/O の読み書きの信号はバスの全装置で共用なので、FT245 のポートを読み書きするたびに増える（誤りではない。カードは無視する）
    res.stack = Array.from(full.subarray(RX + 0x7ff8, RX + 0x8000)).map(v => hex(v)).join(' ');
    return res;
})()
