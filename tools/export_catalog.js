// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 対応部品の一覧を書き出す（KiCad のアドオンが基板化のときに Claude Code へ渡す。部品の割り当てを決める手がかり）。
//   node tools/export_catalog.js [出力.json]      （既定 kicad_addon/plugins/catalog.json）
// 中身は sim/packet_sim.js の IC のモデル、オペアンプ、ダイオード、別名の決まりと、フットプリントの名前で決まる部品（抵抗、コンデンサなど）。
// 部品のモデルを足したら、これを流し直す。
const fs = require('fs');
const path = require('path');
require('../sim/parts_db.js');
require('../sim/logic_db.js');
const S = globalThis.SimParts;
const P = require('../sim/packet_sim.js');
const src = (list) => list.map(x => x.re.source).filter(x => x !== '.').join('|'), libs = (list) => list.map(x => x.lib?.source).filter(Boolean).join('|');
const names = (list, pol) => [...new Set(list.filter(x => x.pol === pol).map(x => x.name))];

const out = process.argv[2] ?? path.join(__dirname, '..', 'kicad_addon', 'plugins', 'catalog.json');
// 74 の HCT と LS は、同じ番号の HC と足が同じなら省く（Claude Code が読む量を減らすため。名前の一覧 match.models には全部ある）
const sameAsHc = (k, m) => { const h = P.IC_MODELS[k.replace(/^74(HCT|LS)/, '74HC')]; return /^74(HCT|LS)/.test(k) && h && String([h.vcc, h.gnd, h.inputs, h.outputs]) === String([m.vcc, m.gnd, m.inputs, m.outputs]); };
const ics = Object.entries(P.IC_MODELS).filter(([k, m]) => !m.analog && !sameAsHc(k, m)).map(([key, m]) => ({
    model: key, label: m.label ?? key, part: m.part ?? '', vcc: m.vcc ?? null, gnd: m.gnd ?? null,
    pins: { inputs: m.inputs ?? [], outputs: m.outputs ?? [], bidir: m.bidir ?? [] }, cpu: !!m.kind,
}));
const opamps = Object.entries(P.OPAMPS).map(([key, m]) => ({ model: key, label: m.label ?? key, vcc: m.vcc, gnd: m.gnd, units: m.units }));
const diodes = [...Object.entries(P.DIODES).map(([key, d]) => ({ model: key, label: d.label ?? key })), ...S.DIODE.filter(d => !P.DIODES[d.label]).map(d => ({ model: d.label })), { model: 'ツェナー', rule: '1N47xx、1N52xx、BZX79-C5V1、5.1V のように、電圧の分かる値' }];
const catalog = {
    note: 'CircuitSim の対応部品。IC とオペアンプは、フットプリントの「値」（Value）がこのモデルの名前か別名に合うと計算に入る。74 の系列は、同じ番号の別の系列（HC / HCT / LS など）があれば、その足の特性で代える。',
    footprints: [
        { kind: 'resistor', rule: 'フットプリントの名前が R_ で始まる。値は 10k、4.7k、1M など' },
        { kind: 'capacitor', rule: 'C_ か CP_ で始まる。値は 100n、10u、47p など' },
        { kind: 'potentiometer', rule: 'Potentiometer で始まる。足 1、2（つまみ）、3。値は B100k（直線）、A500k（対数）、C（逆対数）' },
        { kind: 'diode', rule: 'D_ で始まる。足 1 = カソード、2 = アノード（pinfunction の K / A があればそれ）。値でモデルを選ぶ（下の diodes と別名）' },
        { kind: 'led', rule: 'LED_ で始まる。足の pinfunction の A / K' },
        { kind: 'bjt', rule: '3 本足で、値が下の transistors の型番（後ろのランクや包装の記号は無視）。pinfunction の B / C / E。無ければ実物の足の並び' },
        { kind: 'fet', rule: '3 本足で、値が下の transistors の型番。pinfunction の G / D / S。値が表に無い TO-92 などは計算に入らないので、近い型番を割り当てる' },
        { kind: 'relay', rule: 'フットプリントの名前に Relay、または値が SRD / G5V-1 / G5V-2 / G5LE。コイルの電圧は値から（SRD-05VDC → 5 V）' },
        { kind: 'optocoupler', rule: '値が PC817、TLP621、4N35 など（4〜6 本足）' },
        { kind: 'seg7', rule: '1 桁の 7 セグメント LED。pinfunction の A〜G、DP、CC / CA（無ければ C-551 / HDSP の並び）' },
        { kind: 'sensor', rule: 'CdS（LDR、GL55xx）、サーミスタ、FSR。画面のつまみで動かす' },
        { kind: 'load', rule: 'ブザー、スピーカー、モーター、電球（抵抗として流れる電流だけ）' },
        { kind: 'switch', rule: 'SW_ で始まる。押しボタンは足 1 と 2 の間。スライドとトグルは 2 番が共通、DIP スイッチは向かい合う足。画面のボタンになる' },
        { kind: 'power', rule: '電池、DC ジャック、電圧の値を書いた 2 本足のコネクタ、または +9V / +5V / VCC などの名前のネットに、直流電源を当てる' },
        { kind: 'connector', rule: 'Jack、PinHeader、PinSocket、Conn、TestPoint、MountingHole など。計算には入らず、足は配線としてだけ扱う' },
        { kind: 'dc_jack', rule: 'フットプリントに BarrelJack、DC_Jack など。アナログの基板では、ここに直流電源を当てる' },
        { kind: 'audio_jack', rule: 'Jack_3.5mm、Jack_6.35mm など（足 T と S）。値か先端のネットに IN があれば、正弦波の発生器を当てる' },
    ],
    aliases: [
        ...['Z80', '8088', '28C256', '62256', 'AS6C4008-55PCN', 'FT245RL'].map(m => ({ model: m })),
        { model: 'TA75558P', examples: ['4558', 'NJM4558', 'JRC4558', 'RC4558'] },
        { model: 'TA75072P', examples: ['TL072', 'LF353', 'TL082'] },
        { model: 'TA75358P', examples: ['LM358', 'NJM2904', 'LM2904'] },
        { model: 'NE5532P', examples: ['NE5532', 'SA5532'] },
        { model: 'TA75902P', examples: ['LM324', 'LM2902'] },
        { model: 'TA75074P', examples: ['TL074', 'LF347', 'TL084'] },
        { model: '1S1588', examples: ['1N4148', '1N914', '1SS133'] },
        { model: '1N4001', examples: ['1N4001〜1N4007'] },
        { model: '1N60', examples: ['1N34', 'OA90', 'OA91'] },
    ],
    transistors: { npn: names(S.BJT, 'N'), pnp: names(S.BJT, 'P'), nChannel: names(S.FET, 'N'), pChannel: names(S.FET, 'P') },
    transistorPins: Object.fromEntries([...S.BJT, ...S.FET].reduce((m, x) => m.set(x.pol, { ...m.get(x.pol), [x.name]: x.pins }), new Map())),       // 実物の 1・2・3 番の足（tools/check_pinout.py が KiCad のライブラリと照らし合わせる）
    ics, opamps, diodes,
    // 決まりを機械で読む形（kicad_addon/plugins/core.py の unknown_parts が、ui/boards.js の kindOf と同じ順で当てる）。
    // 正規表現は値を大文字にして空白を除いたものに当てる（lib は大文字小文字を区別しない）
    match: {
        aliases: P.ALIASES_SRC,
        series74: { re: '^[A-Z]{0,4}(?:74|54)([A-Z]{0,4}?)(\\d{2,4})(?:[A-Z][A-Z0-9-]*)?$', families: P.SERIES74_KEYS, near: ['HC', 'HCT', 'LS'] },
        series4000: globalThis.SimLogic.RE4000.map(r => r.source),        // 1 つめのかっこ = モデルの名前（番号）
        models: Object.keys(P.IC_MODELS).filter(k => !/^OSC_[\d.]+MHz_/.test(k)),
        substitutes: P.PART_SUBSTITUTES,
        kinds: [
            ['cap', 'lib', '^(C_|CP_)'], ['pot', 'lib', '^Potentiometer'], ['sensor', 'lib', libs(S.SENSOR)], ['bridge', 'fulllib', 'Diode_Bridge'], ['diode', 'lib', '^D_'], ['opamp', 'model-analog', ''], ['resistor', 'lib', '^R_'],
            ['nmos', 'value', '2N7000'], ['bjt', 'value', src(S.BJT)], ['fet', 'value', src(S.FET)], ['led', 'lib', '^LED_'], ['seg7', 'fulllib', 'Display_7Segment|7.?SEG'], ['seg7', 'value', src(S.SEG7)],
            ['switch', 'lib', '^SW_'], ['relay', 'fulllib', 'Relay'], ['opto', 'value', src(S.OPTO)], ['ic', 'model', ''], ['load', 'lib', libs(S.LOAD)],
            ['connector', 'fulllib', 'Jack|PinHeader|PinSocket|Conn|Connector|TerminalBlock|TestPoint|MountingHole|Fiducial|Logo|Jumper|Battery|Screw|Heatsink'],
        ],
        analogModels: Object.entries(P.IC_MODELS).filter(([, m]) => m.analog).map(([k]) => k),
    },
};
fs.mkdirSync(path.dirname(out), { recursive: true });
// 数字と短い文字の配列は 1 行にまとめる
const text = JSON.stringify(catalog, null, 1).replace(/\[\s*((?:"[^"\\]{0,24}"\s*,\s*)*"[^"\\]{0,24}")\s*\]/g, (_, x) => `[${x.replace(/\s*,\s*/g, ', ')}]`);
fs.writeFileSync(out, text + '\n');
console.log(`${out}: IC ${ics.length}、オペアンプ ${opamps.length}、ダイオード ${diodes.length}`);
