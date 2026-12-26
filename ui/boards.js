// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面に出す基板を選ぶ: サンプル（boards/samples.js）か、「ファイル ▸ 開く」で読んだ KiCad の基板（.kicad_pcb）。
//   head の中で  CircuitSimBoards.pick()     … サンプルなら基板データの <script> を書き出す（document.write）
//   module の頭で await CircuitSimBoards.resolve() … 開いたファイルなら IndexedDB から読み、設定を基板から推定する
//   CircuitSimBoards.menu(要素)                 … 「ファイル」のメニュー（開く、最近開いたもの、サンプル、設定の書き出し）
// file:// のままで動かすため、ファイルは <input type=file> とドラッグ・アンド・ドロップで読む（fetch は使わない）。
// 読んだ基板は IndexedDB（circuitsim / boards）に置き、ページを読み直してから使う（画面の作りが「1 回読むだけ」なので）。
// 選んだ基板は sessionStorage の circuitsim.board（'file:<名前>' かサンプルの名前）。最後に開いたものは localStorage の circuitsim.last。
// 基板の設定の推定（infer）: 種類（アナログ / デジタル）、外から当てる道具（DC ジャック → 直流電源、入力のジャック → 正弦波の発生器）、
// 出力の欄とオシロのネット、GND と電源のネットの名前（/GND、/VDD にそろえる）、計算に入らない部品の一覧。
// 推定を変えたいときは、プロジェクトのファイル（<基板>.circuitsim。JSON で、KiCad の .kicad_pro のように基板の隣に置く。形は tools/build_samples.py の先頭）を
// 基板といっしょに開く（フォルダーごと開いてもよい）。「プロジェクトを保存」で、今の設定をこの形で書き出せる。
(function (global) {
    'use strict';
    const SAMPLES = global.CIRCUITSIM_SAMPLES ?? {};
    const KEY = 'circuitsim.board', LAST = 'circuitsim.last';
    const DB = 'circuitsim', STORE = 'boards', RECENT_MAX = 8;

    // 設定の describe（名前）→ 関数 (on) => 文。on('A0') でスイッチの値（0 / 1）。プロジェクトのファイル（JSON）には関数を書けないので、名前で呼ぶ
    const DESCRIBE = {
        // 2 ビット ALU（alu_1g）: スイッチの状態から、命令と正しい答えを文にする（画面に出して、LED と見比べられるようにする）
        alu2bit: (on) => {
            const a = on('A1') * 2 + on('A0'), b = on('B1') * 2 + on('B0'), c = on('CIN'), op = on('S1') * 2 + on('S0');
            const y = [a & b, a | b, a ^ b, (a + b + c) & 3][op], co = (a + b + c) >> 2;
            return `A = ${a}、B = ${b}、CIN = ${c}、命令 ${['AND', 'OR', 'XOR', 'ADD'][op]} → 正しい答え Y = ${y}（${y >> 1}${y & 1}）、COUT = ${co}`;
        },
    };

    // ---------------------------------------------------------------- IndexedDB
    function db() {
        return new Promise((ok, ng) => {
            const r = indexedDB.open(DB, 1);
            r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
            r.onsuccess = () => ok(r.result);
            r.onerror = () => ng(r.error);
        });
    }
    async function tx(mode, fn) {
        const d = await db();
        return new Promise((ok, ng) => {
            const t = d.transaction(STORE, mode), s = t.objectStore(STORE);
            const r = fn(s);
            t.oncomplete = () => { d.close(); ok(r?.result); };
            t.onerror = () => { d.close(); ng(t.error); };
        });
    }
    const getRec = (id) => tx('readonly', s => s.get(id));
    const putRec = (rec) => tx('readwrite', s => s.put(rec));
    const delRec = (id) => tx('readwrite', s => s.delete(id));
    const allRecs = async () => ((await tx('readonly', s => s.getAll())) ?? []).sort((a, b) => b.at - a.at);

    // ---------------------------------------------------------------- 選ぶ（head の中、同期）
    function currentKey() {
        const q = new URLSearchParams(location.search).get('board');
        return q ?? sessionStorage.getItem(KEY) ?? localStorage.getItem(LAST);
    }
    function pick() {
        // ?pcb=<file:///…/名前.circuitsim.js> = KiCad のアドオン（kicad_addon/）が書き出した基板。中身は window.KICAD_PCB（基板の文字列）と
        // window.CIRCUITSIM_SETTINGS（基板化で決めた設定）。file:// のページから fetch はできないが、<script> なら読める
        const pcbUrl = new URLSearchParams(location.search).get('pcb');
        if (pcbUrl) {
            global.BOARD_KEY = 'pcb:' + pcbUrl;
            global.BOARD = null;
            if (!/^file:\/\/\/[^'"<>]+\.circuitsim\.js$/i.test(pcbUrl)) { global.BOARD_PICK_ERROR = `?pcb= は file:/// で始まり .circuitsim.js で終わるファイルだけ読む（${pcbUrl}）`; return; }
            document.write(`<script src='${encodeURI(decodeURI(pcbUrl))}'><\/script>`);
            return;
        }
        const key = currentKey();
        global.BOARD_KEY = key;
        global.BOARD = null;
        if (key && SAMPLES[key]) {
            global.BOARD = SAMPLES[key];
            document.write(`<script src='${global.BOARD.file}'><\/script>`);
            if (global.BOARD.data) document.write(`<script src='${global.BOARD.data}'><\/script>`);
        }
    }

    // ---------------------------------------------------------------- 裏の基板化を待つ（KiCad のアドオン）
    // アドオンは、組み込みの表で決まらない部品があると、画面を先に開いてから、裏で Claude Code に基板化を頼む。
    // 済むと <名前>.circuitsim.update.js（window.CIRCUITSIM_UPDATE = { at, ok, text }）を書くので、2 秒ごとに <script> で読みに行く
    // （file:// では fetch できないが、<script> なら読める）。届いたら知らせを出し、「開き直す」で新しい設定を当てる
    function watchPending(url) {
        if (!/^file:\/\/\/[^'"<>]+\.circuitsim\.update\.js$/i.test(url)) return;
        const bar = document.createElement('div');
        bar.className = 'fixed bottom-4 left-1/2 -translate-x-1/2 z-50 rounded-2xl bg-white/95 shadow-lg ring-1 ring-slate-200 px-4 py-2 text-sm text-slate-700 flex items-center gap-3';
        bar.innerHTML = '<span class="inline-block w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span><span>裏で基板化しています（組み込みの表で決まらない部品を Claude Code が見ています）。今は表と推定だけで動いています</span>';
        const start = () => document.body.appendChild(bar);
        if (document.body) start(); else addEventListener('DOMContentLoaded', start);
        let tries = 0;
        const poll = () => {
            if (++tries > 900) { bar.remove(); return; }       // 30 分で諦める
            delete global.CIRCUITSIM_UPDATE;
            const sc = document.createElement('script');
            sc.src = encodeURI(decodeURI(url)) + '?t=' + Date.now();
            sc.onload = () => {
                sc.remove();
                const u = global.CIRCUITSIM_UPDATE;
                if (!u) return setTimeout(poll, 2000);
                bar.innerHTML = '';
                const dot = document.createElement('span');
                dot.className = `inline-block w-2 h-2 rounded-full ${u.ok ? 'bg-emerald-500' : 'bg-rose-500'}`;
                const msg = document.createElement('span');
                msg.textContent = String(u.text ?? '');
                bar.append(dot, msg);
                if (u.ok) {
                    const b = document.createElement('button');
                    b.className = 'rounded-lg bg-sky-500 text-white px-3 py-1 font-semibold hover:bg-sky-600';
                    b.textContent = '開き直す';
                    b.onclick = () => location.reload();
                    bar.append(b);
                }
                const x = document.createElement('button');
                x.className = 'text-slate-400 hover:text-slate-600 px-1';
                x.textContent = '×';
                x.onclick = () => bar.remove();
                bar.append(x);
            };
            sc.onerror = () => { sc.remove(); setTimeout(poll, 2000); };
            document.head.appendChild(sc);
        };
        setTimeout(poll, 2000);
    }

    // ---------------------------------------------------------------- 読む（module の頭、非同期）
    // 戻り値 = true（基板がある）/ false（何も選んでいない、または読めない。画面は空のまま、メニューだけ出す）
    async function resolve() {
        let key = global.BOARD_KEY;
        if (global.BOARD) return true;                      // サンプル
        let rec;
        if (key?.startsWith('pcb:')) {
            // アドオンが書き出した基板: 最近開いたものに入れておく（あとでメニューから開き直せる）。名前は書き出したファイルの名前
            if (typeof global.KICAD_PCB !== 'string') return false;
            const name = decodeURI(key.slice(4)).replace(/^.*[\\/]/, '').replace(/\.circuitsim\.js$/i, '') + '.kicad_pcb';
            rec = { id: name, name, stem: name.replace(/\.kicad_pcb$/, ''), board: name, text: global.KICAD_PCB, settings: global.CIRCUITSIM_SETTINGS ?? null, project: global.CIRCUITSIM_PROJECT ?? null, files: {}, at: Date.now(), from: 'addon' };
            try { await putRec(rec); localStorage.setItem(LAST, 'file:' + name); } catch (e) { console.warn('IndexedDB:', e); }
            if (typeof global.CIRCUITSIM_PENDING === 'string') watchPending(global.CIRCUITSIM_PENDING);
        }
        else try {
            // 何も選んでいないとき（localStorage は書き出す前にブラウザが閉じると残らない）は、いちばん新しく開いたファイル
            if (!key) { rec = (await allRecs())[0]; if (rec) key = global.BOARD_KEY = 'file:' + rec.id; }
            else if (key.startsWith('file:')) rec = await getRec(key.slice(5));
        } catch (e) { console.warn('IndexedDB:', e); }
        if (!rec) { localStorage.removeItem(LAST); sessionStorage.removeItem(KEY); return false; }
        global.CS_MARK?.('idb');
        const pcb = global.KicadPcb.readPcb(rec.text);
        global.CS_MARK?.('read-pcb');
        const changed = applyParts(pcb, rec.settings?.parts);
        const inferred = infer(pcb, rec.name, rec.text);
        global.CS_MARK?.('infer');
        const wired = wireWrap(pcb);         // 名前をそろえたあと（/GND、/VDD）に張る
        global.CS_MARK?.('wire-wrap');
        if (wired) inferred.note = [inferred.note, `銅箔の線の無いネット ${wired} 本に、パッドからパッドへワイヤラッピングの線を張った（裏面）`].filter(Boolean).join('。');
        if (changed.length) inferred.note = [inferred.note, `部品の割り当て: ${changed.join('、')}`].filter(Boolean).join('。');
        global.KICAD_PCB = rec.text;
        global.CIRCUITSIM_PCB = pcb;                        // 名前をそろえたあとの基板（index.html はこれを使う）
        global.BOARD = { ...inferred, ...(rec.settings ?? {}), file: rec.name, boardFile: rec.board ?? rec.name, fromFile: true, data: undefined };
        global.BOARD_PROJECT = rec.project ?? null;          // 開いたプロジェクトのファイル（基板化の記録 conversion など）
        global.BOARD_FILES = rec.files ?? {};               // いっしょに開いたファイル（.hex など。名前 → 文字列か ArrayBuffer）
        return true;
    }

    // 設定の parts（KiCad のアドオンの基板化が決める）: { 参照: { value: 'TA75558P' } } で値を差し替え、{ drop: true } で計算から外す。
    // 外した部品は値の頭に「外した:」を付ける（モデルの別名は頭から合わせるので、どれにも合わなくなる）。足は配線として残る
    function applyParts(pcb, parts) {
        const done = [], hasCpu = pcb.footprints.some(f => kindOf(f) === 'cpu');
        for (const fp of pcb.footprints) {
            const o = parts?.[fp.ref];
            if (!o) {
                // マイコンや CPU の基板は、論理の計算（トランジスタの電圧は解かない）で動かす。電源を切り替える P チャネルの MOSFET は、つながったままとみなす
                if (hasCpu && kindOf(fp) === 'fet') { const r = global.PacketSim.substitute(fp); if (r?.sim?.sim === 'short') { fp.simRule = r.sim; done.push(`${fp.ref} (${fp.value}): ${r.why}`); } continue; }
                // 設定に無い部品は、組み込みの置き換えの表（sim/packet_sim.js の PART_SUBSTITUTES）で決まれば、それで代える
                // sim の決まり（抵抗に置き換える、電源にする、載せない、など）は計算のときだけ当てる（index.html。絵は元のまま）
                const r = kindOf(fp) === 'unsupported' ? global.PacketSim?.substitute?.(fp) : null;      // 決まりで決まらない部品だけ
                if (r?.sim) { fp.simRule = r.sim; done.push(`${fp.ref} (${fp.value}): ${r.why}`); }
                else if (r && r.value !== fp.value) { fp.valueOrig = fp.value; fp.value = r.value; done.push(`${fp.ref} (${fp.valueOrig}) → ${global.PacketSim.IC_MODELS[r.value]?.label ?? r.value}: ${r.why}`); }
                continue;
            }
            if (o.drop) { fp.valueOrig = fp.value; fp.value = `外した:${fp.value}`; done.push(`${fp.ref} は外した`); }
            else if (typeof o.value === 'string' && o.value) { fp.valueOrig = fp.value; fp.value = o.value; done.push(`${fp.ref}（${fp.valueOrig}）→ ${o.value}`); }
        }
        return done;
    }

    // ワイヤラッピングの線（tools/pcb_wirewrap.py と同じ決まり）: 銅箔の線が 1 本も無いネットに、パッドからパッドへまっすぐな線を張る
    // （いちばん短くつながる木。ワイヤラッピングの数珠つなぎと同じ形）。線は裏面、太さ 0.4 mm。相手のいないパッドには短い切れ端（1.27 mm）。
    // 線のあるネットはそのまま。枠の外に置いたままの部品も見えるよう、基板の枠をパッドの全部が入る大きさに広げる。戻り値 = 線を張ったネットの数
    function wireWrap(pcb) {
        // 塗りつぶしたベタのネットも、つながっているとみなす
        const routed = new Set([...pcb.tracks.map(t => t.net), ...(pcb.zones ?? []).filter(z => z.filled?.length).map(z => z.net)]);
        const byNet = new Map();
        for (const fp of pcb.footprints) for (const p of fp.pads) {
            if (!p.net || routed.has(p.net) || /^unconnected-/.test(p.net.replace(/^\//, ''))) continue;     // unconnected-… = KiCad がつなぐ先の無い足に付ける名前
            if (!byNet.has(p.net)) byNet.set(p.net, []);
            const list = byNet.get(p.net);
            if (!list.some(q => Math.abs(q.ax - p.ax) < 1e-3 && Math.abs(q.ay - p.ay) < 1e-3)) list.push(p);
        }
        let wired = 0;
        const names = [];
        const W = 0.4, LAYER = 'B.Cu';
        for (const [net, pads] of byNet) {
            if (pads.length === 1) {
                const p = pads[0];
                pcb.tracks.push({ x0: p.ax, y0: p.ay, x1: p.ax + 1.27, y1: p.ay, w: W, layer: LAYER, net, wire: true });
                continue;
            }
            // プリムの方法で、いちばん短くつながる木
            const n = pads.length, inTree = new Uint8Array(n), best = new Float64Array(n).fill(Infinity), from = new Int32Array(n).fill(-1);
            best[0] = 0;
            for (let it = 0; it < n; it++) {
                let u = -1;
                for (let i = 0; i < n; i++) if (!inTree[i] && (u < 0 || best[i] < best[u])) u = i;
                inTree[u] = 1;
                if (from[u] >= 0) pcb.tracks.push({ x0: pads[from[u]].ax, y0: pads[from[u]].ay, x1: pads[u].ax, y1: pads[u].ay, w: W, layer: LAYER, net, wire: true });
                for (let i = 0; i < n; i++) if (!inTree[i]) {
                    const d = Math.hypot(pads[i].ax - pads[u].ax, pads[i].ay - pads[u].ay);
                    if (d < best[i]) { best[i] = d; from[i] = u; }
                }
            }
            wired++;
            names.push(net.replace(/^\//, ''));
        }
        global.CIRCUITSIM_WIRED = names;                    // 銅の線が無いので代わりに張ったネット（チャットが「実物ではつながっていない」と言うため）
        // 枠: 入力の枠と、パッド全部が入る四角（余白 5 mm）
        const xs = pcb.footprints.flatMap(f => f.pads.map(p => p.ax)), ys = pcb.footprints.flatMap(f => f.pads.map(p => p.ay));
        if (xs.length && wired) {
            const b = pcb.board, m = 5;
            const x0 = Math.min(b.x0, Math.min(...xs) - m), y0 = Math.min(b.y0, Math.min(...ys) - m), x1 = Math.max(b.x1, Math.max(...xs) + m), y1 = Math.max(b.y1, Math.max(...ys) + m);
            if (x0 < b.x0 || y0 < b.y0 || x1 > b.x1 || y1 > b.y1) pcb.board = { ...b, x0, y0, x1, y1, outline: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: b.holes ?? [] };
        }
        return wired;
    }

    // ---------------------------------------------------------------- 基板から設定を推定する
    const libName = (fp) => fp.lib.split(':')[1] ?? fp.lib;
    const bare = (net) => String(net ?? '').replace(/^\//, '');
    const isGndName = (n) => /^(GND|GNDD|GNDA|DGND|AGND|VSS|0V|Earth)$/i.test(bare(n));
    const isVddName = (n) => /^(\+5V|\+5VD|VCC|VDD|\+VCC|5V)$/i.test(bare(n));
    const isAutoNet = (n) => !n || /^(\/)?(unconnected-|Net-\(|N\$)/i.test(n);
    // 部品が計算の何になるか（決まりは sim/packet_sim.js の kindOf。回路を組み立てるときと同じもの）
    function kindOf(fp) {
        if (fp.simRule) return fp.simRule.sim === 'cap' ? 'cap' : 'table';      // 組み込みの表の sim の決まり（計算のときに置き換える）
        return global.PacketSim.kindOf(fp);
    }
    // ネットの名前をそろえる（計算は /GND を 0 V、/VDD を電源の電圧の一定の接点にする）。同じ名前がすでにあるときは変えない
    function normalizeNets(pcb, withVdd) {
        const all = [...pcb.footprints.flatMap(f => f.pads), ...pcb.tracks, ...pcb.vias, ...pcb.zones];
        const names = new Set(all.map(o => o.net));
        const map = {};
        // GND の別名が複数あるとき（GND と GNDA など）はまとめる。電源は 5 V の名前の 1 本だけ
        if (!names.has('/GND')) for (const g of names) if (isGndName(g)) map[g] = '/GND';
        if (withVdd && !names.has('/VDD')) { const v = [...names].find(isVddName); if (v) map[v] = '/VDD'; }
        for (const o of all) if (map[o.net]) o.net = map[o.net];
        return map;
    }
    // 電圧を正しく解く必要のある基板か（CPU が無く、速い発振器も無く、トランジスタや 555、リレーなどが載っている。または電源が 5 V でない、コンデンサで時間を作っている）。
    // そうでなければ（74 の IC だけの基板など）、論理の速い版で動かす
    function isMixed(fps, kinds) {
        if (kinds.includes('cpu') || fps.some(f => f.simRule?.sim === 'xtal' || /^OSC_/.test(f.value))) return false;
        if (kinds.some(k => ['bjt', 'fet', 'relay', 'opto', 'sensor', 'bridge', 'pot', 'opamp', 'load', 'diode', 'seg7'].includes(k))) return true;
        const K = global.PacketSim.IC_KIND, isIc = (f, i) => kinds[i] === 'ic';
        if (fps.some((f, i) => isIc(f, i) && [K.TMR, K.COMP].includes(global.PacketSim.modelOf(f.value)?.kind))) return true;
        if (fps.some((f, i) => isIc(f, i) && ['cmos4000', 'uln'].includes(global.PacketSim.modelOf(f.value)?.elec))) return true;
        const volts = fps.filter(f => f.pads.length === 2 && /Battery|Jack|Conn|PinHeader|Terminal/i.test(f.lib)).map(f => global.SimParts.voltOf(f.value)).concat(fps.flatMap(f => f.pads.map(p => railVolt(p.net)))).filter(v => v > 0);
        if (volts.some(v => v !== 5)) return true;
        const rail = (n) => isGndName(n) || isVddName(n);
        if (fps.some((f, i) => kinds[i] === 'cap' && global.PacketSim.parseCap(f.value) >= 1000 && f.pads.some(p => p.net && !rail(p.net)))) return true;
        return !kinds.some(k => k === 'ic' || k === 'nmos') && kinds.some(k => k === 'led');       // LED と抵抗とスイッチだけの基板
    }
    // 電圧の書いてあるネットの名前（+9V、12V、+3V3、+3.3V）→ 電圧。VCC、VDD、VBAT などは 0（電圧は分からないが電源）、ほかは null
    function railVolt(net) {
        const n = bare(net).toUpperCase(), m = /^\+?(\d+(?:\.\d+)?)V(\d)?[A-Z]?$/.exec(n);
        if (m) return m[2] ? parseFloat(`${m[1]}.${m[2]}`) : parseFloat(m[1]);
        return /^(\+?VCC|\+?VDD|\+?VBAT|\+?BATT|V\+|VIN|VPP|\+)$/.test(n) ? 0 : null;
    }
    // 電源を探して、電圧を掛ける道具にする。電池・DC ジャック・電圧を書いた 2 本足のコネクタ、それが届かないところは、+9V や VCC という名前のネット
    function supplies(pcb, kinds, renamed) {
        const fps = pcb.footprints, out = [], P = global.PacketSim, volt = global.SimParts.voltOf;
        const src = fps.map((f, i) => {
            if (kinds[i] !== 'connector') return null;
            const jack = /BarrelJack|DC_?Jack|Jack_DC|PowerJack/i.test(f.lib), bat = /Battery/i.test(f.lib), pads = f.pads.filter(p => p.net);
            const nets = [...new Set(pads.map(p => p.net))], v = volt(f.value) ?? (nets.some(isGndName) ? nets.map(railVolt).find(x => x > 0) : null) ?? null;
            if (nets.length < 2 || !(jack || bat || nets.length === 2 && new Set(f.pads.map(p => p.num)).size === 2 && v)) return null;
            const by = (re) => pads.find(p => re.test(String(p.func ?? '')));
            let minus = pads.find(p => p.net === '/GND') ?? by(/^(-|MINUS|NEG|GND|SLEEVE)/i) ?? pads.find(p => p.num === '2'), plus = pads.find(p => p.net !== minus?.net && /^(\+|PLUS|POS|TIP)/i.test(String(p.func ?? ''))) ?? pads.find(p => p.net !== minus?.net && p.num === '1') ?? pads.find(p => p.net !== minus?.net);
            return plus && minus ? { f, plus: plus.net, minus: minus.net, v: v ?? (jack ? 9 : bat ? 3 : 5), jack } : null;
        }).filter(Boolean);
        const all = [...fps.flatMap(f => f.pads), ...pcb.tracks, ...pcb.vias, ...pcb.zones];
        // GND という名前のネットが無ければ、電池のマイナスを 0 V にする
        if (!all.some(o => o.net === '/GND') && src.length) {
            const n = src[0].minus;
            for (const o of all) if (o.net === n) o.net = '/GND';
            for (const x of src) for (const k of ['plus', 'minus']) if (x[k] === n) x[k] = '/GND';
            renamed[n] = '/GND';
        }
        const add = (net, minus, v, at) => { if (net !== '/GND' && !out.some(x => x.net === net)) out.push({ ref: out.length ? `PSU${out.length + 1}` : 'PSU', kind: 'dc', at, net, netMinus: minus, dc: v, r: 0.0002, label: `直流電源 ${v} V` }); };
        for (const x of src) add(x.plus, x.minus, x.v, x.f.ref);
        // 電源から、スイッチやダイオード、レギュレーターなどを通って電気の届くネット
        const reach = new Set(out.map(x => x.net)), through = fps.filter((f, i) => !['ic', 'cpu', 'opamp', 'connector', 'cap'].includes(kinds[i]));
        for (let more = true; more;) { more = false; for (const f of through) { const n = f.pads.map(p => p.net).filter(x => x && x !== '/GND'); if (n.some(x => reach.has(x))) for (const x of n) if (!reach.has(x)) { reach.add(x); more = true; } } }
        const regOut = new Set(fps.map(f => (f.simRule?.sim === 'reg' ? P.regOf(f)?.out?.net : null)).filter(Boolean));
        for (const n of new Set(fps.flatMap(f => f.pads.map(p => p.net)))) { const v = railVolt(n); if (v !== null && !reach.has(n) && !regOut.has(n)) add(n, '/GND', v || 5, bare(n)); }
        return out;
    }
    // 1 刻みの長さ [ns]: いちばん速い「抵抗 × コンデンサ」の 30 分の 1（1〜33 µs）
    function mixedTick(fps, kinds, rails) {
        let tau = Infinity;
        fps.forEach((c, i) => {
            const pf = kinds[i] === 'cap' ? global.PacketSim.parseCap(c.value) : 0, nets = c.pads.map(p => p.net).filter(n => n && n !== '/GND' && !rails.has(n) && railVolt(n) === null);
            if (!(pf >= 100) || !nets.length) return;
            fps.forEach((r, j) => { if (kinds[j] === 'resistor' && r.pads.some(p => nets.includes(p.net)) && !(c.pads.every(p => r.pads.some(q => q.net === p.net)))) { const k = global.PacketSim.parseValue(r.value); if (k >= 0.5) tau = Math.min(tau, k * pf); } });
        });
        return Math.max(1000, Math.min(33000, Math.round(tau / 30 / 1000) * 1000 || 1000));
    }
    // 電源のスイッチ（電源のネットにじかにつながる、切り替え式のスイッチ）は、はじめから入れておく
    function powerSwitches(fps, kinds, rails) {
        const on = [];
        fps.forEach((f, i) => {
            if (kinds[i] !== 'switch') return;
            for (const u of global.PacketSim.switchUnits(f)) {
                const [a, b, c] = u.pins.map(n => f.pads.find(p => p.num === n)?.net), live = (n) => n && !/unconnected-/.test(n);
                if (u.slide && live(a) && live(b) && !live(c) && (rails.has(a) || rails.has(b))) on.push(u.name);
            }
        });
        return on;
    }
    function infer(pcb, name, text) {
        const fps = pcb.footprints;
        const kinds = fps.map(kindOf);
        const has = (...k) => kinds.some(x => k.includes(x));
        const audioJack = fps.some(f => /Jack_(3\.5|6\.35)mm|AudioJack|Jack_.*(Mono|Stereo)/i.test(f.lib));
        // 音の基板（ジャックに発生器を当て、オシロで見る）
        const analog = has('cap', 'pot', 'diode', 'opamp') && !has('ic', 'cpu', 'switch', 'relay', 'seg7') && (audioJack || !has('nmos') && has('opamp') && !has('bjt', 'fet', 'led', 'sensor', 'load'));
        const mixed = !analog && isMixed(fps, kinds);
        const renamed = normalizeNets(pcb, !analog && !mixed);
        const sources = mixed ? supplies(pcb, kinds, renamed) : [];
        const title = /\(title\s+"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] || name.replace(/\.kicad_pcb(\.js)?$/i, '');
        const unsupported = fps.filter((f, i) => kinds[i] === 'unsupported').map(f => `${f.ref}（${f.value}）`);
        const counts = {};
        kinds.forEach(k => { counts[k] = (counts[k] ?? 0) + 1; });
        const notes = fps.map(f => global.SimParts?.pinoutNote(f)).filter(Boolean);       // 足の並びが実物と違う、は、いちばん先に出す
        for (const a of Object.keys(renamed)) if (bare(a) === bare(renamed[a])) delete renamed[a];
        if (Object.keys(renamed).length) notes.push(`ネットの名前をそろえた: ${Object.entries(renamed).map(([a, b]) => `${bare(a)} → ${bare(b)}`).join('、')}`);
        if (unsupported.length) notes.push(`計算に入らない部品（モデルが無い。足は配線としてだけ扱う）: ${unsupported.join('、')}`);
        // azimuth 322: KiCad で描いた基板を、KiCad の画面と同じ向き（基板の下の辺が手前）に見る。サンプルの 8088 と Uno も同じ
        const base = { title, sub: `部品 ${fps.length} 個 · ${name}`, toggle: [], keys: {}, unsupported, inferred: true, azimuth: 322 };
        const zoneGnd = pcb.zones.some(z => z.net === '/GND');
        if (!analog) {
            // 出力の欄: LED を光らせているネット（LED の GND でない側）。無ければ、名前のついたネットを 4 本まで
            // LED の手前に抵抗が 1 本だけあれば、その先（LED を駆動しているネット）を出す。抵抗の先が電源（吸い込み型の LED のアノード側）なら、その側は出さない
            const rails = new Set(sources.map(x => x.net));
            const power = (n) => !n || n === '/GND' || n === '/VDD' || rails.has(n) || mixed && railVolt(n) !== null;
            const resistors = fps.filter((f, i) => kinds[i] === 'resistor');
            const driver = (n) => {
                const rs = resistors.filter(r => r.pads.some(p => p.net === n));
                const users = fps.filter(f => f.pads.some(p => p.net === n));
                if (rs.length !== 1 || users.length !== 2) return n;
                const o = rs[0].pads.find(p => p.net !== n)?.net;
                return power(o) ? null : o;
            };
            const ledNets = fps.filter((f, i) => kinds[i] === 'led').flatMap(f => f.pads.map(p => p.net)).filter(n => !power(n)).map(driver).filter(n => n && !isAutoNet(n));
            const named = [...new Set(fps.flatMap(f => f.pads.map(p => p.net)))].filter(n => !power(n) && !isAutoNet(n));
            const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
            const outputs = [...new Set(ledNets.length ? ledNets : named)].map(bare).sort(natural).slice(0, 8);
            const cpu = has('cpu');
            if (mixed) {
                // 名前の付いたネットが無ければ、LED を光らせている所を、LED の名前で出す
                const outputLabels = {};
                if (!outputs.length) fps.forEach((f, i) => {
                    if (kinds[i] !== 'led' || outputs.length >= 4) return;
                    const n = f.pads.map(p => p.net).find(x => !power(x));
                    if (n && !outputs.includes(bare(n))) { outputs.push(bare(n)); outputLabels[bare(n)] = f.ref; }
                });
                if (!sources.length) notes.push('電源が見つからない（電池、DC ジャック、+9V や VCC という名前のネットのどれかがあると、そこに電圧を掛ける）');
                return { ...base, note: notes.join('。'), outputs, outputLabels, waveMaxNs: 0, mixed: true, prepare: 'analog', instruments: sources, supply: Math.max(0, ...sources.map(x => x.dc)) || 5,
                    tickNs: mixedTick(fps, kinds, rails), solveMaxNs: 33000, noSkip: true, maxStep: 0.5, scale: 0, pots: {}, potLabels: {}, on: powerSwitches(fps, kinds, rails) };
            }
            if (!fps.some(f => f.pads.some(p => p.net === '/VDD'))) notes.push('電源のネット（+5V、VCC、VDD）が見つからない。電源の電圧が掛からないので、IC やトランジスタは動かない');
            // waveMaxNs: 0 = 配線の遅延は解かない（1 ネット = 1 接点）。手で引いた基板は、線の端がパッドの真ん中に無い、ベタでつながる、などで
            // 銅箔の形からつながりを正しく取れないことがある。ネットでつなぐ集中定数なら、つながり方は KiCad のネットのとおりになる
            return { ...base, note: notes.join('。'), outputs, groundPlane: zoneGnd, supplyR: zoneGnd ? 0.001 : undefined, waveMaxNs: 0,
                ...(cpu ? { solveMaxNs: 5, noSkip: true, scale: 0 } : {}) };
        }
        // アナログ: 外から当てる道具をジャックに当てる
        const instruments = [];
        const padNet = (f, n) => f.pads.find(p => p.num === n)?.net;
        fps.forEach((f, i) => {
            if (!/BarrelJack|DC_?Jack|Jack_DC|PowerJack/i.test(f.lib)) return;
            const minus = f.pads.find(p => p.net === '/GND'), plus = f.pads.find(p => p.net && p.net !== '/GND' && p.num !== minus?.num);
            if (!minus || !plus) return;
            const v = +(/(\d+(?:\.\d+)?)\s*V/i.exec(f.value) ?? /(\d+(?:\.\d+)?)V/i.exec(bare(plus.net)) ?? [0, 9])[1];
            instruments.push({ ref: instruments.some(x => x.kind === 'dc') ? `PSU${instruments.length + 1}` : 'PSU', kind: 'dc', at: f.ref, plus: plus.num, minus: minus.num, dc: v, r: 0.01, label: `直流電源 ${v} V` });
        });
        const audio = fps.filter(f => /Jack_(3\.5|6\.35)mm|AudioJack|Jack_.*(Mono|Stereo)/i.test(f.lib) && padNet(f, 'T') && padNet(f, 'S'));
        const isIn = (f) => /(^|[^A-Z])IN/i.test(f.value) || /(^|[^A-Z])IN/i.test(bare(padNet(f, 'T')));
        const isOut = (f) => /OUT/i.test(f.value) || /OUT/i.test(bare(padNet(f, 'T')));
        for (const f of audio.filter(f => isIn(f) && !isOut(f)))
            instruments.push({ ref: instruments.some(x => x.kind === 'sine') ? `SG${instruments.length + 1}` : 'SG', kind: 'sine', at: f.ref, plus: 'T', minus: 'S', dc: 0, amp: 0.1, freq: 440, r: 1, label: '発生器 440 Hz 0.1 V' });
        if (!instruments.some(x => x.kind === 'dc')) notes.push('DC ジャックが見つからない（電源をつなぐ所が無い）');
        const outputs = [...new Set(audio.map(f => bare(padNet(f, 'T'))))];
        const scopeCh = outputs.length >= 2 ? [bare(padNet(audio.find(isIn) ?? audio[0], 'T')), bare(padNet(audio.find(isOut) ?? audio[1], 'T'))] : null;
        return { ...base, note: notes.join('。'), outputs, waveMaxNs: 0, tickNs: 2000, solveMaxNs: 2000, noSkip: true, K: 32, maxStep: 0.5,
            prepare: 'analog', scale: -2, pots: {}, potLabels: {}, instruments,
            ...(scopeCh ? { scope: { ch: scopeCh, vdiv: [0.05, 0.5], ac: [true, true], tdiv: 1e6 } } : {}) };
    }

    // ---------------------------------------------------------------- ファイルを開く
    // 読むもの:
    //   .circuitsim      … プロジェクトのファイル（JSON。KiCad の .kicad_pro のように基板の隣に置く。形は tools/build_samples.py の先頭）。
    //                      中の board（基板のファイルの名前）を、いっしょに選んだファイルから探す。フォルダーごと開けば、まとめて読める
    //   .kicad_pcb       … KiCad の基板そのまま（プロジェクトのファイルが無ければ、設定は基板から推定する）
    //   .kicad_pcb.js    … tools/pcb2js.py が作ったもの（中の文字列だけ取り出す。実行はしない）
    //   ほか（.hex など）… いっしょに持っておく
    const base = (n) => String(n ?? '').replace(/^.*[\\/]/, '');
    function pcbTextOf(name, text) {
        if (/\.js$/i.test(name)) {
            const m = /window\.KICAD_PCB\s*=\s*("(?:[^"\\]|\\[\s\S])*")/.exec(text);
            if (!m) throw new Error(`${name}: window.KICAD_PCB = "…" の形ではありません`);
            return JSON.parse(m[1]);
        }
        return text;
    }
    function readProject(name, text) {
        let d;
        try { d = JSON.parse(text); } catch (e) { throw new Error(`${name}: JSON として読めません（${e.message}）`); }
        if (d?.circuitsim !== 1) throw new Error(`${name}: CircuitSim のプロジェクトのファイルではありません（circuitsim: 1 がない）`);
        if (d.settings !== undefined && (typeof d.settings !== 'object' || Array.isArray(d.settings))) throw new Error(`${name}: settings がオブジェクトではありません`);
        return d;
    }
    // opt.reload === false なら、しまうだけで読み直さない（確認用。戻り値はキー）
    async function openFiles(fileList, opt = {}) {
        const files = [...fileList];
        const byName = (n) => files.find(f => f.name === base(n));
        const projFiles = files.filter(f => /\.circuitsim$/i.test(f.name));
        let project = null, projFile = null, main = null;
        for (const f of projFiles) {
            const d = readProject(f.name, await f.text());
            const pcb = byName(d.board) ?? byName(d.web);
            if (pcb || !project) { project = d; projFile = f; main = pcb ?? null; }
            if (pcb) break;
        }
        if (project && !main) throw new Error(`プロジェクト（${projFile.name}）の基板 ${base(project.board ?? project.web) || '（board が書いていない）'} がありません。基板もいっしょに選ぶか、フォルダーごと開いてください`);
        main ??= files.find(f => /\.kicad_pcb$/i.test(f.name)) ?? files.find(f => /\.kicad_pcb\.js$/i.test(f.name));
        if (!main) throw new Error('KiCad の基板（.kicad_pcb）か、CircuitSim のプロジェクト（.circuitsim）がありません');
        const text = pcbTextOf(main.name, await main.text());
        if (!/^\s*\(kicad_pcb/.test(text)) throw new Error(`${main.name}: KiCad の基板ファイルではありません`);
        global.KicadPcb.readPcb(text);                      // 読めるかを先に確かめる（壊れたファイルを覚えないため）
        const id = projFile?.name ?? main.name;
        const extra = {};
        for (const f of files) {
            if (f === main || f === projFile || /\.(circuitsim|kicad_pcb|kicad_sch|kicad_pro|kicad_prl|kicad_dru)$/i.test(f.name) || /(^|[\\/])\.|-backups[\\/]/.test(f.webkitRelativePath ?? '')) continue;
            if (f.size > 64 << 20) continue;            // 大きすぎるもの（フォルダーごと開いたときの、関係ないファイル）は持たない
            if (/\.(hex|ihex)$/i.test(f.name)) extra[f.name] = await f.text();
            else if (/\.(bin|rom|img)$/i.test(f.name)) extra[f.name] = await f.arrayBuffer();
        }
        const settings = project?.settings ?? null;
        await putRec({ id, name: id, stem: main.name.replace(/\.kicad_pcb(\.js)?$/i, ''), board: main.name, text, settings, project, files: extra, at: Date.now() });
        const recs = await allRecs();
        for (const r of recs.slice(RECENT_MAX)) await delRec(r.id);
        if (opt.reload === false) { sessionStorage.setItem(KEY, 'file:' + id); localStorage.setItem(LAST, 'file:' + id); return 'file:' + id; }
        go('file:' + id);
    }
    function go(key) {
        sessionStorage.setItem(KEY, key);
        localStorage.setItem(LAST, key);
        if (location.search) location.search = ''; else location.reload();
    }
    // 今の基板をプロジェクトのファイル（<基板の名前>.circuitsim）に書き出す。設定は、推定した値と、画面で変えたつまみや道具の値。
    // ブラウザーはファイルの隣に書けないので、ダウンロードになる。KiCad の基板のあるフォルダーへ移して使う
    const INTERNAL = ['file', 'fromFile', 'data', 'dataVar', 'dataMake', 'make', 'project', 'boardFile', 'inferred', 'unsupported'];
    function projectOf(B) {
        const settings = {};
        for (const [k, v] of Object.entries(B)) if (!INTERNAL.includes(k) && v !== undefined && typeof v !== 'function') settings[k] = v;
        const board = B.boardFile ?? base(B.file).replace(/\.js$/i, '');
        return { circuitsim: 1, board, settings, ...(global.BOARD_PROJECT?.conversion ? { conversion: global.BOARD_PROJECT.conversion } : {}) };
    }
    function saveProject() {
        const B = global.BOARD;
        if (!B) return;
        const p = projectOf(B);
        const blob = new Blob([JSON.stringify(p, null, 2) + '\n'], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = `${p.board.replace(/\.kicad_pcb$/i, '')}.circuitsim`; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    // ---------------------------------------------------------------- メニュー
    // el の中に「ファイル」ボタンと、開いたときの一覧を作る。onError(文) で読めなかった理由を出す
    async function menu(el, onError) {
        const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true, accept: '.circuitsim,.kicad_pcb,.js,.hex,.bin,.img', hidden: true });
        const folder = Object.assign(document.createElement('input'), { type: 'file', multiple: true, webkitdirectory: true, hidden: true });
        const fail = (e) => (onError ?? alert)(String(e.message ?? e));
        for (const el of [input, folder]) el.onchange = () => { if (el.files.length) openFiles(el.files).catch(fail); el.value = ''; };
        const recents = await allRecs().catch(() => []);
        const cur = global.BOARD_KEY;
        const item = (label, data, sub = '', on = false) => `<button data-act='${data}' class='flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-left hover:bg-sky-50 ${on ? 'font-semibold text-sky-700' : 'text-slate-700'}'><span class='truncate'>${label}</span>${sub ? `<span class='ml-auto shrink-0 text-[10px] text-slate-400'>${sub}</span>` : ''}</button>`;
        const esc = (s) => String(s).replace(/[&<>'"]/g, c => `&#${c.charCodeAt(0)};`);
        el.innerHTML = `
            <div class='relative'>
                <button data-act='toggle' class='w-full rounded-lg bg-white px-2 py-1 text-left text-xs font-semibold text-slate-700 ring-1 ring-slate-900/10 hover:bg-slate-50'>ファイル ▾</button>
                <div data-pop class='hidden absolute left-0 right-0 z-20 mt-1 max-h-[70vh] overflow-y-auto rounded-lg bg-white p-1 text-xs shadow-xl ring-1 ring-slate-900/10'>
                    ${item('開く…（.circuitsim、.kicad_pcb）', 'open', 'Ctrl+O')}
                    ${item('フォルダーを開く…（KiCad のプロジェクト）', 'folder')}
                    ${global.BOARD ? item('プロジェクトを保存（.circuitsim）', 'export') : ''}
                    ${recents.length ? `<p class='mt-1 px-2 pt-1 text-[10px] font-semibold uppercase tracking-widest text-slate-400'>最近開いたもの</p>` : ''}
                    ${recents.map(r => item(esc(r.name), 'file:' + esc(r.id), new Date(r.at).toLocaleDateString(), cur === 'file:' + r.id)).join('')}
                    <p class='mt-1 px-2 pt-1 text-[10px] font-semibold uppercase tracking-widest text-slate-400'>サンプル</p>
                    ${Object.entries(SAMPLES).map(([k, b]) => item(esc(b.title), 'sample:' + k, '', cur === k)).join('')}
                </div>
            </div>`;
        el.appendChild(input); el.appendChild(folder);
        const pop = el.querySelector('[data-pop]');
        el.addEventListener('click', (e) => {
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (!act) return;
            if (act === 'toggle') { pop.classList.toggle('hidden'); return; }
            pop.classList.add('hidden');
            if (act === 'open') input.click();
            else if (act === 'folder') folder.click();
            else if (act === 'export') saveProject();
            else if (act.startsWith('sample:')) go(act.slice(7));
            else if (act.startsWith('file:')) go(act);
        });
        document.addEventListener('pointerdown', (e) => { if (!el.contains(e.target)) pop.classList.add('hidden'); });
        document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); input.click(); } });
        // 画面にファイルを落としても開く
        document.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
        document.addEventListener('drop', (e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); openFiles(e.dataTransfer.files).catch(fail); });
    }

    global.CircuitSimBoards = { SAMPLES, DESCRIBE, pick, resolve, infer, applyParts, wireWrap, kindOf, normalizeNets, openFiles, readProject, projectOf, saveProject, menu, go, allRecs, pcbTextOf };
})(window);
