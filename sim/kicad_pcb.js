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
        const edge = children(root, 'gr_rect').find(r => child(r, 'layer')?.[1] === 'Edge.Cuts');
        const [x0, y0] = child(edge, 'start').slice(1).map(num);
        const [x1, y1] = child(edge, 'end').slice(1).map(num);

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
        return { board: { x0, y0, x1, y1 }, footprints, tracks, vias, zones };
    }

    const api = { parseSexpr, readPcb, rotate };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else global.KicadPcb = api;
})(typeof window !== 'undefined' ? window : globalThis);
