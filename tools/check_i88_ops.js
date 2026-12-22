// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 8088 の命令（sim/i8088.js）を、実物の 8088 から取った 1 命令ずつの試験データと照らし合わせる式。bench.html で評価する。
// 試験データ: SingleStepTests/8088 の v2（MIT License。実物の AMD D8088 で取ったもの。https://github.com/SingleStepTests/8088 ）。リポジトリには入れていない。
//   1. v2 のフォルダー（*.json.gz と metadata.json）を work/sst8088/v2 に置く
//   2. python -I tools/sst_pack.py work/sst8088/v2 work/sst8088/pack --take 1000        （1 命令コードにつき先頭の 1000 件を、ブラウザーが読める形に詰め直す）
//   3. node tools/run_bench.mjs --file=tools/check_i88_ops.js
// やり方: 試験 1 件 = GPU の 1 スレッド。始めのレジスタとメモリを置き、命令を 1 つ実行して、終わりのレジスタと、書いたメモリを読み戻して比べる。
//   命令は sim/i8088.js の定義から組み立てた「まっすぐなコード」（procCases）で動かす（精密版の段の機械と同じ定義から出る）。
//   メモリは試験ごとの小さな表（始めの値の一覧 + 書いた値の記録）。I/O の読みは FFh。フラグは、文書で不定とされているビットを除いて比べる（metadata.json のマスク）。
//   割り算の誤り（割り込み 0）になった試験は、積まれたフラグと終わりのフラグのうち TF、IF、DF だけを比べる（演算のビットは実物のマイクロコードの途中の値で、合わせていない。件数は divErrors）。
// 結果: { ok, files, tests, failed, byStatus, bad: [{ name, status, n, fail, first: [...] }] }
//   window.__SST_ONLY = ['00', 'F6.6'] で、ファイルを選べる。window.__SST_DIR で詰め直したフォルダーを変えられる。
(async () => {
    const DIR = window.__SST_DIR ?? 'work/sst8088/pack', ONLY = window.__SST_ONLY ?? null, DETAIL = window.__SST_DETAIL ?? 3;
    const load = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = () => { s.remove(); res(); }; s.onerror = () => rej(new Error(`${src} が読めない`)); document.head.appendChild(s); });
    const { device } = await SimEngine.initDevice();
    const I = SimI88, SCR = 640, OUTW = 16;
    const hex = (v, n = 4) => v.toString(16).toUpperCase().padStart(n, '0');
    const REGS = ['ax', 'bx', 'cx', 'dx', 'cs', 'ss', 'ds', 'es', 'sp', 'bp', 'si', 'di', 'ip', 'flags'];

    const code = /* wgsl */ `
@group(0) @binding(0) var<storage, read> TS: array<u32>;            // 試験（tools/sst_pack.py の並び）
@group(0) @binding(1) var<storage, read> TAB: array<u32>;           // 命令コード → 種類
@group(0) @binding(2) var<storage, read_write> RES: array<u32>;     // 試験ごとに ${OUTW} 語: レジスタ 14、一覧に無い番地を読んだ回数、書いた回数
@group(0) @binding(3) var<storage, read_write> WLOG: array<u32>;    // 試験ごとに ${SCR} 語: 書いた順に 番地 << 8 | 値
var<private> tb: u32; var<private> ni: u32; var<private> sb: u32; var<private> nw: u32; var<private> miss: u32;
${I.wgslCore}
fn memRead(a: u32) -> u32 {
    let adr = a & 0xfffffu;
    for (var i = min(nw, ${SCR}u); i > 0u; i--) { let e = WLOG[sb + i - 1u]; if ((e >> 8u) == adr) { return e & 0xffu; } }
    for (var i = 0u; i < ni; i++) { let e = TS[tb + 29u + i]; if ((e >> 8u) == adr) { return e & 0xffu; } }
    miss++;
    return 0x90u;
}
fn i8bus0(a: u32, d: u32) -> u32 { return memRead(a); }
fn i8bus1(a: u32, d: u32) -> u32 { return memRead(a); }
fn i8bus2(a: u32, d: u32) -> u32 { if (nw < ${SCR}u) { WLOG[sb + nw] = ((a & 0xfffffu) << 8u) | (d & 0xffu); } nw++; return 0u; }
fn i8bus3(a: u32, d: u32) -> u32 { return 0xffu; }
fn i8bus4(a: u32, d: u32) -> u32 { return 0u; }
fn i8bus7(a: u32, d: u32) -> u32 { return 0xffu; }
fn i8idle(n: u32) { }
fn i8step() { }
fn i8cls(page: u32) -> u32 { return TAB[page * 256u + i8_OP]; }
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let t = gid.x;
    if (t >= TS[0]) { return; }
    tb = TS[1u + t]; ni = TS[tb] & 0xffffu; sb = t * ${SCR}u; nw = 0u; miss = 0u;
    i8_g0 = TS[tb + 1u] | (TS[tb + 3u] << 16u); i8_g1 = TS[tb + 4u] | (TS[tb + 2u] << 16u); i8_g2 = TS[tb + 9u] | (TS[tb + 10u] << 16u); i8_g3 = TS[tb + 11u] | (TS[tb + 12u] << 16u);
    i8_SCS = TS[tb + 5u]; i8_SSS = TS[tb + 6u]; i8_SDS = TS[tb + 7u]; i8_SES = TS[tb + 8u]; i8_IP = TS[tb + 13u]; i8_FL = TS[tb + 14u] & 0xfd5u;
    i8_IPC = i8_IP; i8_SEGO = 0u; i8_REPF = 0u; i8_INH = 0u; i8_HALT = 0u; i8_IRQP = 0u; i8_PINS = 0u; i8_MRM = 0u; i8_EA = 0u; i8_ESEG = 0u; i8_DISP = 0u; i8_TT = 0u; i8_TU = 0u; i8_PV = 0u; i8_LP = 0u;
    i8_OP = memRead(i8_LIN(i8_SCS, i8_IP)); i8_IP = (i8_IP + 1u) & 0xffffu; i8_DIN = i8_OP;
    var cls = TAB[i8_OP];
    var again = true;
    for (var g = 0u; g < 16u && again; g++) {
        again = false;
        ${I.LETS}
        switch cls {
${I.procCases()}
            default { }
        }
    }
    let o = t * ${OUTW}u;
    RES[o] = i8_AX(); RES[o + 1u] = i8_BX(); RES[o + 2u] = i8_CX(); RES[o + 3u] = i8_DX(); RES[o + 4u] = i8_SCS; RES[o + 5u] = i8_SSS; RES[o + 6u] = i8_SDS; RES[o + 7u] = i8_SES;
    RES[o + 8u] = i8_SP(); RES[o + 9u] = i8_BP(); RES[o + 10u] = i8_SI(); RES[o + 11u] = i8_DI(); RES[o + 12u] = i8_IP; RES[o + 13u] = i8_FL | 0xf002u;
    RES[o + 14u] = miss; RES[o + 15u] = nw;
}`;
    const t0 = performance.now();
    const module = device.createShaderModule({ code });
    const info = await module.getCompilationInfo();
    const errs = info.messages.filter(m => m.type === 'error');
    if (errs.length) return { ok: false, compile: errs.slice(0, 8).map(m => `${m.lineNum}:${m.linePos} ${m.message}  |  ${code.split('\n')[m.lineNum - 1]?.trim().slice(0, 160)}`) };
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    const compileS = +((performance.now() - t0) / 1000).toFixed(1);
    const mk = (data, usage) => { const b = device.createBuffer({ size: Math.max(16, data.byteLength), usage, mappedAtCreation: true }); new Uint32Array(b.getMappedRange()).set(data); b.unmap(); return b; };
    const tab = mk(I.table(), GPUBufferUsage.STORAGE);

    async function runFile(words) {
        const n = words[0];
        const ts = mk(words, GPUBufferUsage.STORAGE);
        const res = device.createBuffer({ size: n * OUTW * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const wl = device.createBuffer({ size: n * SCR * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const rb = device.createBuffer({ size: n * OUTW * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const wb = device.createBuffer({ size: n * SCR * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const bg = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [ts, tab, res, wl].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass(); pass.setPipeline(pipeline); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(Math.ceil(n / 64)); pass.end();
        enc.copyBufferToBuffer(res, 0, rb, 0, n * OUTW * 4); enc.copyBufferToBuffer(wl, 0, wb, 0, n * SCR * 4);
        device.queue.submit([enc.finish()]);
        await Promise.all([rb.mapAsync(GPUMapMode.READ), wb.mapAsync(GPUMapMode.READ)]);
        const R = new Uint32Array(rb.getMappedRange().slice(0)), Wl = new Uint32Array(wb.getMappedRange().slice(0));
        for (const b of [ts, res, wl, rb, wb]) b.destroy();
        return { R, Wl };
    }

    // 割り算の誤り（割り込み 0）になったとき、実物が積むフラグの演算のビットは、マイクロコードの途中の値になる。そこは合わせていないので、比べるのは TF、IF、DF だけにする
    const DIVS = new Set(['D4', 'F6.6', 'F6.7', 'F7.6', 'F7.7']);
    function compare(words, R, Wl, mask0, name) {
        const n = words[0], fails = [];
        let fail = 0, divErrs = 0;
        for (let t = 0; t < n; t++) {
            const tb = words[1 + t], ni = words[tb] & 0xffff, nf = words[tb] >>> 16, o = t * OUTW, why = [];
            const divErr = DIVS.has(name) && words[tb + 15 + 4] === 0 && words[tb + 15 + 12] === 0x400;
            const mask = divErr ? mask0 & 0x700 : mask0;
            if (divErr) divErrs++;
            const flagAt = divErr ? (((words[tb + 15 + 5] << 4) + ((words[tb + 15 + 8] + 4) & 0xffff)) & 0xfffff) : -1;      // 積んだフラグの番地（SS:SP + 4）
            for (let k = 0; k < 14; k++) {
                const want = words[tb + 15 + k], got = R[o + k];
                if (k === 13 ? ((want ^ got) & mask) !== 0 : want !== got) why.push(`${REGS[k]}: ${hex(got)}（正しくは ${hex(want)}${k === 13 ? `、比べるビット ${hex(mask)}` : ''}）`);
            }
            const mem = new Map(), exp = new Map(), got = new Map();
            for (let i = 0; i < ni; i++) { const e = words[tb + 29 + i]; if (!mem.has(e >>> 8)) mem.set(e >>> 8, e & 0xff); }
            for (let i = 0; i < nf; i++) { const e = words[tb + 29 + ni + i]; exp.set(e >>> 8, e & 0xff); }
            const nw = R[o + 15];
            for (let i = 0; i < Math.min(nw, SCR); i++) { const e = Wl[t * SCR + i]; got.set(e >>> 8, e & 0xff); }
            if (nw > SCR) why.push(`書き込みが多すぎて記録からあふれた（${nw} 回）`);
            for (const a of new Set([...exp.keys(), ...got.keys()])) {
                const w = exp.has(a) ? exp.get(a) : mem.get(a), g = got.has(a) ? got.get(a) : mem.get(a);
                if (a === flagAt) continue;
                if (a === ((flagAt + 1) & 0xfffff) && w !== undefined && g !== undefined && ((w ^ g) & 0x07) === 0) continue;
                if (w !== g) { why.push(`メモリ ${hex(a, 5)}: ${g === undefined ? '書いていない' : hex(g, 2)}（正しくは ${w === undefined ? '書かない' : hex(w, 2)}）`); if (why.length > 6) break; }
            }
            if (R[o + 14]) why.push(`試験の一覧に無い番地を ${R[o + 14]} 回読んだ`);
            if (why.length) {
                fail++;
                if (fails.length < DETAIL) {
                    const at = ((words[tb + 5] << 4) + words[tb + 13]) & 0xfffff, bytes = [];
                    for (let i = 0; i < 7; i++) { const v = mem.get((at + i) & 0xfffff); if (v === undefined) break; bytes.push(hex(v, 2)); }
                    fails.push({ idx: t, bytes: bytes.join(' '), why: why.slice(0, 5) });
                }
            }
        }
        return { fail, fails, divErrs };
    }

    const packs = new Map();
    window.SST_ADD = (name, info) => packs.set(name, info);
    await load(`${DIR}/index.js`);
    const names = window.SST_INDEX.filter(nm => !ONLY || ONLY.includes(nm));
    const out = { ok: true, compileS, files: 0, tests: 0, failed: 0, divErrors: 0, byStatus: {}, bad: [] };
    for (const name of names) {
        await load(`${DIR}/${name}.js`);
        const p = packs.get(name); packs.delete(name);
        const bin = atob(p.b64), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const words = new Uint32Array(bytes.buffer);
        const { R, Wl } = await runFile(words);
        const c = compare(words, R, Wl, p.mask & 0xfd5, name);
        out.files++; out.tests += p.n; out.failed += c.fail; out.divErrors += c.divErrs;
        const s = out.byStatus[p.status] ??= { files: 0, tests: 0, failed: 0, failedFiles: 0 };
        s.files++; s.tests += p.n; s.failed += c.fail; if (c.fail) s.failedFiles++;
        if (c.fail) out.bad.push({ name, status: p.status, n: p.n, fail: c.fail, first: c.fails });
    }
    out.wallS = +((performance.now() - t0) / 1000).toFixed(1);
    // 合否: 文書にある命令（normal）と、その別名（alias）が全部合うこと
    out.ok = ['normal', 'alias'].every(k => !(out.byStatus[k]?.failed));
    return out;
})()
