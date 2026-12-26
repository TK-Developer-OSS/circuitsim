// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 対応部品の一覧を書き出す（KiCad のアドオンが基板化のときに Claude Code へ渡す。部品の割り当てを決める手がかり）。
//   node tools/export_catalog.js [出力.json]      （既定 kicad_addon/plugins/catalog.json）
// 中身は sim/packet_sim.js の IC のモデル、オペアンプ、ダイオード、別名の決まりと、フットプリントの名前で決まる部品（抵抗、コンデンサなど）。
// 部品のモデルを足したら、これを流し直す。
const fs = require('fs');
const path = require('path');
const P = require('../sim/packet_sim.js');

const out = process.argv[2] ?? path.join(__dirname, '..', 'kicad_addon', 'plugins', 'catalog.json');
const ics = Object.entries(P.IC_MODELS).filter(([, m]) => !m.analog).map(([key, m]) => ({
    model: key, label: m.label ?? key, part: m.part ?? '', vcc: m.vcc ?? null, gnd: m.gnd ?? null,
    pins: { inputs: m.inputs ?? [], outputs: m.outputs ?? [], bidir: m.bidir ?? [] }, cpu: !!m.kind,
}));
const opamps = Object.entries(P.OPAMPS).map(([key, m]) => ({ model: key, label: m.label ?? key, vcc: m.vcc, gnd: m.gnd, units: m.units }));
const diodes = Object.entries(P.DIODES).map(([key, d]) => ({ model: key, label: d.label ?? key }));
const catalog = {
    note: 'CircuitSim の対応部品。IC とオペアンプは、フットプリントの「値」（Value）がこのモデルの名前か別名に合うと計算に入る。74 の系列は、同じ番号の別の系列（HC / HCT / LS など）があれば、その足の特性で代える。',
    footprints: [
        { kind: 'resistor', rule: 'フットプリントの名前が R_ で始まる。値は 10k、4.7k、1M など' },
        { kind: 'capacitor', rule: 'C_ か CP_ で始まる。値は 100n、10u、47p など' },
        { kind: 'potentiometer', rule: 'Potentiometer で始まる。足 1、2（つまみ）、3。値は B100k（直線）、A500k（対数）、C（逆対数）' },
        { kind: 'diode', rule: 'D_ で始まる。足 1 = カソード、2 = アノード（pinfunction の K / A があればそれ）。値でモデルを選ぶ（下の diodes と別名）' },
        { kind: 'led', rule: 'LED_ で始まる。足の pinfunction の A / K' },
        { kind: 'nmos', rule: '値が 2N7000 か、フットプリントが TO-92 で始まる。pinfunction の D / G / S' },
        { kind: 'switch', rule: 'SW_ で始まる。足 1 と 2 の間。画面のボタンになる' },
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
    ics, opamps, diodes,
    // 決まりを機械で読む形（kicad_addon/plugins/core.py の unknown_parts が、ui/boards.js の kindOf と同じ順で当てる）。
    // 正規表現は値を大文字にして空白を除いたものに当てる（lib は大文字小文字を区別しない）
    match: {
        aliases: P.ALIASES_SRC,
        series74: { re: '^[A-Z]{0,4}(?:74|54)([A-Z]{0,4}?)(\\d{2,4})(?:[A-Z][A-Z0-9-]*)?$', families: P.SERIES74_KEYS, near: ['HC', 'HCT', 'LS'] },
        models: Object.keys(P.IC_MODELS).filter(k => !/^OSC_[\d.]+MHz_/.test(k)),
        substitutes: P.PART_SUBSTITUTES,
        kinds: [
            ['cap', 'lib', '^(C_|CP_)'], ['pot', 'lib', '^Potentiometer'], ['diode', 'lib', '^D_'], ['opamp', 'model-analog', ''], ['resistor', 'lib', '^R_'],
            ['nmos', 'value', '2N7000'], ['nmos', 'lib', '^TO-92'], ['led', 'lib', '^LED_'], ['switch', 'lib', '^SW_'], ['ic', 'model', ''],
            ['connector', 'fulllib', 'Jack|PinHeader|PinSocket|Conn|Connector|TestPoint|MountingHole|Fiducial|Logo|Jumper|Battery'],
        ],
        analogModels: Object.entries(P.IC_MODELS).filter(([, m]) => m.analog).map(([k]) => k),
    },
};
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(catalog, null, 1) + '\n');
console.log(`${out}: IC ${ics.length}、オペアンプ ${opamps.length}、ダイオード ${diodes.length}`);
