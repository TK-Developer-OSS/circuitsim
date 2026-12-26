// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// KiCad の .kicad_pcb（S 式）を読み、基板・フットプリント・パッド・配線を取り出す。
// ブラウザでは window.KicadPcb、Node.js では module.exports として使う（file:// で動かすため ES module にしない）。
(function (global) {
    'use strict';

    // S 式を [名前, 引数...] の入れ子配列にする
    function parseSexpr(text) {
        let i = 0;
        const n = text.length;
        const ws = () => { while (i < n && /\s/.test(text[i])) i++; };
        function next() {
            ws();
            if (text[i] === '(') {
                i++;
                const list = [];
                for (;;) {
                    ws();
                    if (text[i] === ')') { i++; return list; }
                    list.push(next());
                }
            }
            if (text[i] === '"') {
                let s = '';
                i++;
                while (text[i] !== '"') { if (text[i] === '\\') i++; s += text[i++]; }
                i++;
                return s;
            }
            const st = i;
            while (i < n && !/[\s()]/.test(text[i])) i++;
            return text.slice(st, i);
        }
        return next();
    }

    const child = (node, name) => node.find(c => Array.isArray(c) && c[0] === name);
    const children = (node, name) => node.filter(c => Array.isArray(c) && c[0] === name);
    const num = (v) => parseFloat(v);

    // KiCad の回転（画面上で反時計回り、y 下向き）
    function rotate(x, y, deg) {
        const a = deg * Math.PI / 180;
        return [x * Math.cos(a) + y * Math.sin(a), -x * Math.sin(a) + y * Math.cos(a)];
    }

    // 円弧（始め・途中・終わりの 3 点）を折れ線にする。始めの点は入れない
    function arcPoints(s, m, e) {
        const d = 2 * (s[0] * (m[1] - e[1]) + m[0] * (e[1] - s[1]) + e[0] * (s[1] - m[1]));
        if (Math.abs(d) < 1e-9) return [e];
        const q = (p) => p[0] * p[0] + p[1] * p[1];
        const cx = (q(s) * (m[1] - e[1]) + q(m) * (e[1] - s[1]) + q(e) * (s[1] - m[1])) / d;
        const cy = (q(s) * (e[0] - m[0]) + q(m) * (s[0] - e[0]) + q(e) * (m[0] - s[0])) / d;
        const r = Math.hypot(s[0] - cx, s[1] - cy), ang = (p) => Math.atan2(p[1] - cy, p[0] - cx), T = 2 * Math.PI;
        const a0 = ang(s), dm = (((ang(m) - a0) % T) + T) % T, de = (((ang(e) - a0) % T) + T) % T;
        const sweep = dm <= de ? de : de - T, n = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 12)));
        return Array.from({ length: n }, (_, i) => (i === n - 1 ? e : [cx + r * Math.cos(a0 + sweep * (i + 1) / n), cy + r * Math.sin(a0 + sweep * (i + 1) / n)]));
    }
    const pt = (node, name) => child(node, name).slice(1, 3).map(num);

    // 基板の外形（Edge.Cuts）。四角 1 個なら { x0, y0, x1, y1 } だけ。線と円弧でできた外形なら outline（つないだ輪郭）と holes（円の穴）も返す
    function readOutline(root) {
        const on = (name) => children(root, name).filter(r => child(r, 'layer')?.[1] === 'Edge.Cuts');
        const rect = on('gr_rect')[0];
        if (rect) { const [x0, y0] = pt(rect, 'start'), [x1, y1] = pt(rect, 'end'); return { x0, y0, x1, y1 }; }
        const segs = [...on('gr_line').map(l => [pt(l, 'start'), pt(l, 'end')]),
            ...on('gr_arc').map(a => [pt(a, 'start'), ...arcPoints(pt(a, 'start'), pt(a, 'mid'), pt(a, 'end'))])];
        if (!segs.length) {              // 外形をまだ描いていない基板: パッドの全部が入る四角（余白 5 mm）
            const xs = [], ys = [];
            for (const fp of children(root, 'footprint')) { const [x, y] = pt(fp, 'at'), rot = num(child(fp, 'at')[3] ?? 0); for (const p of children(fp, 'pad')) { const [rx, ry] = rotate(...pt(p, 'at'), rot); xs.push(x + rx); ys.push(y + ry); } }
            return xs.length ? { x0: Math.min(...xs) - 5, y0: Math.min(...ys) - 5, x1: Math.max(...xs) + 5, y1: Math.max(...ys) + 5 } : { x0: 0, y0: 0, x1: 100, y1: 100 };
        }
        const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01;
        const outline = [...segs.shift()];
        while (segs.length) {
            const tail = outline[outline.length - 1], k = segs.findIndex(s => near(s[0], tail) || near(s[s.length - 1], tail));
            if (k < 0) break;
            const [s] = segs.splice(k, 1);
            outline.push(...(near(s[0], tail) ? s : s.reverse()).slice(1));
        }
        if (near(outline[0], outline[outline.length - 1])) outline.pop();
        const xs = outline.map(p => p[0]), ys = outline.map(p => p[1]);
        const holes = on('gr_circle').map(c => { const o = pt(c, 'center'), e = pt(c, 'end'); return { x: o[0], y: o[1], r: Math.hypot(e[0] - o[0], e[1] - o[1]) }; });
        return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), outline, holes };
    }

    // 表のシルク印刷: 線（pts, w）、塗りつぶし（pts, fill）、文字（text, x, y, rot, size, bold, justify）
    function readSilk(root) {
        const out = [], hidden = (n) => child(n, 'hide')?.[1] === 'yes' || n.includes('hide') || (child(n, 'effects') ?? []).includes('hide') || child(child(n, 'effects') ?? [], 'hide')?.[1] === 'yes';
        const add = (node, kind, map) => {
            if (child(node, 'layer')?.[1] !== 'F.SilkS') return;
            const w = num(child(child(node, 'stroke') ?? [], 'width')?.[1] ?? 0.12), fill = /yes|solid/.test(child(node, 'fill')?.[1] ?? '');
            const line = (pts, closed) => out.push({ pts: pts.map(map), w, closed, fill });
            if (kind === 'line') line([pt(node, 'start'), pt(node, 'end')]);
            else if (kind === 'rect') { const [a, b] = pt(node, 'start'), [c, d] = pt(node, 'end'); line([[a, b], [c, b], [c, d], [a, d]], true); }
            else if (kind === 'arc') line([pt(node, 'start'), ...arcPoints(pt(node, 'start'), pt(node, 'mid'), pt(node, 'end'))]);
            else if (kind === 'circle') { const o = pt(node, 'center'), e = pt(node, 'end'), r = Math.hypot(e[0] - o[0], e[1] - o[1]); line(Array.from({ length: 24 }, (_, i) => [o[0] + r * Math.cos(i * Math.PI / 12), o[1] + r * Math.sin(i * Math.PI / 12)]), true); }
            else if (kind === 'poly') line(children(child(node, 'pts'), 'xy').map(q => [num(q[1]), num(q[2])]), true);
        };
        const text = (node, str, map) => {
            if (child(node, 'layer')?.[1] !== 'F.SilkS' || hidden(node) || !str) return;
            const at = child(node, 'at'), ef = child(node, 'effects') ?? [], font = child(ef, 'font') ?? [], [x, y] = map([num(at[1]), num(at[2])]);
            out.push({ text: str, x, y, rot: num(at[3] ?? 0), size: num(child(font, 'size')?.[1] ?? 1), bold: child(font, 'bold')?.[1] === 'yes', justify: (child(ef, 'justify') ?? []).slice(1) });
        };
        const KINDS = ['line', 'rect', 'arc', 'circle', 'poly'], same = (p) => p;
        for (const k of KINDS) for (const n of children(root, `gr_${k}`)) add(n, k, same);
        for (const n of children(root, 'gr_text')) text(n, n[1], same);
        for (const fp of children(root, 'footprint')) {
            const at = child(fp, 'at'), fx = num(at[1]), fy = num(at[2]), rot = num(at[3] ?? 0);
            const map = (p) => { const [x, y] = rotate(p[0], p[1], rot); return [fx + x, fy + y]; };
            for (const k of KINDS) for (const n of children(fp, `fp_${k}`)) add(n, k, map);
            for (const n of children(fp, 'property')) text(n, n[2], map);
            for (const n of children(fp, 'fp_text')) text(n, n[2] === '${REFERENCE}' ? '' : n[2], map);
        }
        return out;
    }

    function readPcb(text) {
        const root = parseSexpr(text);
        const nets = {};
        for (const n of children(root, 'net')) if (n.length > 2) nets[n[1]] = n[2];
        // KiCad 7〜9 は (net 番号 "名前")、KiCad 10 は (net "名前") と書く
        const netOf = node => {
            const n = child(node, 'net');
            if (!n) return '';
            if (n.length > 2) return n[2];
            return nets[n[1]] ?? n[1] ?? '';
        };
        const board = readOutline(root);

        const footprints = children(root, 'footprint').map(fp => {
            const at = child(fp, 'at');
            const fx = num(at[1]), fy = num(at[2]), rot = num(at[3] ?? 0);
            const text = (kind, prop) => children(fp, 'fp_text').find(t => t[1] === kind)?.[2]
                ?? children(fp, 'property').find(p => p[1] === prop)?.[2];
            return {
                lib: fp[1], ref: text('reference', 'Reference'), value: text('value', 'Value'),
                x: fx, y: fy, rot,
                pads: children(fp, 'pad').map(p => {
                    const pat = child(p, 'at');
                    const px = num(pat[1]), py = num(pat[2]);
                    const [rx, ry] = rotate(px, py, rot);
                    return {
                        num: p[1], shape: p[3],
                        x: px, y: py,                 // フットプリント内の座標
                        ax: fx + rx, ay: fy + ry,     // 基板上の絶対座標
                        w: num(child(p, 'size')[1]), h: num(child(p, 'size')[2]),
                        rot: num(pat[3] ?? 0) - rot,  // フットプリントに対する向き（KiCad のパッドの角度は、部品の回転を足した値）
                        rr: p[3] === 'roundrect' ? num(child(p, 'roundrect_rratio')?.[1] ?? 0.25) : 0,       // 角の丸み（短い辺に対する割合）
                        back: p[2] === 'smd' && !!child(p, 'layers')?.includes('B.Cu'),                      // 裏面だけのランド
                        drill: num(child(p, 'drill')?.[1] ?? 0),
                        net: netOf(p),
                        func: child(p, 'pinfunction')?.[1] ?? '',
                    };
                }),
            };
        });

        const tracks = children(root, 'segment').map(s => ({
            x0: num(child(s, 'start')[1]), y0: num(child(s, 'start')[2]),
            x1: num(child(s, 'end')[1]), y1: num(child(s, 'end')[2]),
            w: num(child(s, 'width')[1]), layer: child(s, 'layer')[1],
            net: netOf(s),
        }));

        // ビア: 表と裏の配線をつなぐ穴（size = 外径、drill = 穴の径）
        const vias = children(root, 'via').map(v => ({
            x: num(child(v, 'at')[1]), y: num(child(v, 'at')[2]),
            size: num(child(v, 'size')?.[1] ?? 0.8), drill: num(child(v, 'drill')?.[1] ?? 0.4),
            net: netOf(v),
        }));

        // ベタ: KiCad が塗りつぶした多角形（filled_polygon）。塗りつぶし前なら外形だけ
        const xyList = poly => children(child(poly, 'pts'), 'xy').map(q => [num(q[1]), num(q[2])]);
        const zones = children(root, 'zone').map(z => ({
            net: netOf(z),
            layer: child(z, 'layer')?.[1] ?? '',
            outline: child(z, 'polygon') ? xyList(child(z, 'polygon')) : [],
            filled: children(z, 'filled_polygon').map(xyList),
        }));
        return { board, silk: readSilk(root), footprints, tracks, vias, zones };
    }

    const api = { parseSexpr, readPcb, rotate };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else global.KicadPcb = api;
})(typeof window !== 'undefined' ? window : globalThis);
