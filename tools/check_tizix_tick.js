// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// tizix の基板の装置（FT245RL、SD カード）が、精密版（刻み、1 ns）でも動くことを確かめる式。bench.html で評価する:
//   node tools/run_bench.mjs --file=tools/check_tizix_tick.js      （約 2 分半）
// 起動の全部を精密版でやると何時間もかかる。そこで高速版で起動を進め、2 つの区間だけ精密版に引き継いで進め、また高速版へ戻す:
//   区間 A（回路内の 8128.2 ms から 0.45 ms）: コンソールへ「…SYSTEM STATUS CODE [5F]」「LOAD MBR...」を書いている所（FT245RL への書き込みと、状態のラッチの読み出し）
//   区間 B（8425.9 ms から 2.3 ms）: SD カードへ最初のコマンド（CMD0）を SPI で送り、答えを受ける所
// そのあと高速版でプロンプトまで進めて ls を打つ。見るもの: 区間 A で文字が精密版から出ること、文字が欠けたり重なったりしていないこと、
// 区間 B で SD カードが CMD0 を受けて待機の状態になること、そのあとも起動が続いて SD カードが読めること（ls の答え）。
// 区間の時刻は、今の ROM（z80_tizix.data.js）での値。ROM を替えたら、文字と SD カードの動きの時刻を測り直すこと。
// 結果: { ok, notes: [合わなかった所], A: {…}, B: {…}, ls, text（最後の 400 文字） }
(async () => {
    try {
        const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(`${src} が読めない`)); document.head.appendChild(s); });
        await load('z80_tizix.kicad_pcb.js'); await load('z80_tizix.data.js');
        PacketSim.IC_MODELS['28C256'].lut = PacketSim.romImage(await SimDev.inflate(TIZIX_DATA.rom));
        PacketSim.IC_MODELS.SDCARD.image = SimDev.sdImage(await SimDev.inflate(TIZIX_DATA.sd));
        const c = PacketSim.buildCircuit(KicadPcb.readPcb(window.KICAD_PCB), { ...PacketSim.DEFAULTS, switchOn: 0.1 });
        const f = SimEngine.flatten(c);
        const { device } = await SimEngine.initDevice();
        const offOf = (kind) => f.ic.ext[c.ics.findIndex(ic => ic.kind === kind)].off;
        const Z = offOf(5), FX = offOf(6), SX = offOf(7), names = c.ics.map(ic => ic.ref);
        const res = { ok: true, notes: [] };
        const bad = (m) => { res.ok = false; res.notes.push(m); };
        const w0 = performance.now(), LIMIT = 900e3;
        let text = '', simNs = 0;
        const put = (bytes) => { for (const b of bytes) text += String.fromCharCode(b); };

        // 高速版で進める。init = 精密版から引き継ぐ状態（無ければ電源投入から）、until = 回路内の時刻 [ns] か、終わりを決める関数、keys = 始めに打つ文字。
        // 返り値 = 精密版へ引き継ぐ状態（命令の区切り）
        async function fast(init, until, keys = '') {
            const e = await SimEngine.createProc(device, f, { icNames: names, init: init ? { ic: init } : undefined });
            const t0 = simNs;
            if (keys) e.fifos[0].send([...keys].map(ch => ch.charCodeAt(0)));
            for (;;) {
                const left = typeof until === 'number' ? until - simNs : 20e6;
                if (left <= 0) break;
                const out = await e.run(Math.max(2, Math.round(Math.min(left, 20e6) / e.halfNs)), { read: true });
                simNs = t0 + out.simNs;
                put(e.fifos[0].take());
                if (out.fault) { bad(`高速版で障害: ${out.fault.kinds}`); break; }
                if (typeof until === 'function' && until()) break;
                if (performance.now() - w0 > LIMIT) { bad('時間切れ（高速版）'); break; }
            }
            const h = await e.handoff();
            put(e.fifos[0].take());
            simNs = t0 + h.tNs;
            e.destroy();
            return h;
        }
        // 精密版（集中定数、1 ns 刻み）で durNs だけ進め、Z80 が命令の区切りに来た所で全部の状態を返す
        async function tick(h, durNs, label) {
            const e = await SimEngine.create(device, f, { dt: 1, batchCap: 4096, initV: h.vNode, initIc: h.ic, maxStep: 5, maxIt: 100, K: 16, fused: 'auto' });
            const d = SimDev.ftNew(FX, 'FT245RL'), n0 = text.length, w = performance.now();
            const serve = async () => { const st = await e.readIcState(); SimDev.ftServe(d, st, e.writeIcState); put(d.take()); return st; };
            let done = 0, k = 0;
            while (done < durNs && performance.now() - w0 < LIMIT) { await e.runBatch(4096, { read: false }); done += 4096; if (++k % 16 === 0) await serve(); }
            const atEdge = (s) => s[Z + 11] === 6 || (s[Z + 11] === 0 && s[Z + 12] === 0);
            let st = await serve(), tries = 0;
            for (; !atEdge(st) && tries < 4000; tries++) { await e.runBatch(20, { read: false }); done += 20; st = await e.readIcState(); }
            if (!atEdge(st)) bad(`${label}: 精密版が命令の区切りに届かない`);
            await serve();
            const full = await e.readIcState(true);
            const sec = (performance.now() - w) / 1000;
            simNs += done;
            e.destroy();
            return { ic: full, info: { simMs: +(done / 1e6).toFixed(3), wallSec: +sec.toFixed(1), usPerSec: +(done / 1e3 / sec).toFixed(1), chars: text.length - n0, pc: full[Z + 23].toString(16), instr: full[Z + 22] - h.ic[Z + 22], tries } };
        }
        const sdOf = (ic) => ({ mode: ic[SX + 4], cmds: ic[SX + 14], last: ic[SX + 15], flags: ic[SX + 13] });

        // 区間 A: コンソールへの書き込み
        const h1 = await fast(null, 8128.2e6);
        const before = text.length;
        const a = await tick(h1, 0.45e6, 'A');
        res.A = { ...a.info, out: JSON.stringify(text.slice(before)) };
        if (a.info.chars < 20) bad(`A: 精密版から出た文字が少ない（${a.info.chars} 文字）`);
        // 区間 B: SD カードの CMD0
        const h2 = await fast(a.ic, 8425.9e6);
        if (!res.ok) { res.text = text.slice(-400); return res; }
        const b = await tick(h2, 2.3e6, 'B');
        res.B = { ...b.info, sdBefore: sdOf(h2.ic), sdAfter: sdOf(b.ic) };
        if (h2.ic[SX + 14] !== 0) bad('B: 引き継ぐ前に、SD カードがもうコマンドを受けている（区間の時刻がずれた）');
        if (!(b.ic[SX + 14] >= 1 && (b.ic[SX + 13] & 1) === 1)) bad(`B: 精密版で SD カードが CMD0 を受けていない（${JSON.stringify(res.B.sdAfter)}）`);
        // 残りは高速版: プロンプトまで進めて ls
        const h3 = await fast(b.ic, () => /\[\/root\]# $/.test(text));
        const at = text.length;
        await fast(h3.ic, () => /\[\/root\]# $/.test(text.slice(at + 2)), 'ls\r');
        res.ls = text.slice(at).replace(/\r/g, '').trim().split('\n').slice(1, -1).join(' ');
        const boot = text.slice(text.lastIndexOf('\x1b[H') + 3).replace(/\r/g, '');
        const want = 'BOOTING NOW !\n\nSYSTEM STATUS CODE [5F]\nLOAD MBR...\nFAT Drive DETECTED\nDriver LOADED\ntizix\n[/root]# ls\nHISTORY\nRX.TXT\n[/root]# ';
        if (boot !== want) bad(`起動からの文字が違う: ${JSON.stringify(boot.slice(0, 300))}`);
        res.simSec = +(simNs / 1e9).toFixed(3); res.wallSec = +((performance.now() - w0) / 1000).toFixed(1);
        res.text = text.slice(-400).replace(/\x1b/g, '<ESC>');
        return res;
    } catch (err) { return { ok: false, error: String(err.stack ?? err).slice(0, 3000) }; }
})()
