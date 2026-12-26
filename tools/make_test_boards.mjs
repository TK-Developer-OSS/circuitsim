// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 定番の回路の、確認用の基板を作る（KiCad の基板の形。線は引かない = 画面がワイヤラッピングの線を張る）。
//   node tools/make_test_boards.mjs [出力フォルダ]        （既定 work/mixed。中の <名前>.circuitsim.js を index.html?pcb=… で開く）
// 確認は tools/check_mixed.js
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[2] ?? 'work/mixed';
mkdirSync(out, { recursive: true });
const G = 'GND';
// 足の並び: 種類 → [[番号, x, y, 名前], ...]
const TWO = (d, a = '', b = '') => [['1', 0, 0, a], ['2', d, 0, b]];
const DIP = (n) => Array.from({ length: n }, (_, k) => [String(k + 1), k < n / 2 ? 0 : 7.62, 2.54 * (k < n / 2 ? k : n - 1 - k), '']);
const TO = (names) => [...names].map((c, k) => [String(k + 1), 1.27 * k, 0, c]);
const FP = {
    R: ['Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal', TWO(10.16)], C: ['Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm', TWO(5)], CP: ['Capacitor_THT:CP_Radial_D5.0mm_P2.50mm', TWO(2.5)],
    LED: ['LED_THT:LED_D5.0mm', TWO(2.54, 'K', 'A')], D: ['Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal', TWO(10.16, 'K', 'A')], BAT: ['Battery:BatteryHolder_Keystone_103_1x20mm', TWO(20, '+', '-')],
    BZ: ['Buzzer_Beeper:Buzzer_12x9.5RM7.6', TWO(7.6)], PUSH: ['Button_Switch_THT:SW_PUSH_6mm', TWO(6.5)], LDR: ['OptoDevice:R_LDR_5.1x4.3mm_P3.4mm_Vertical', TWO(3.4)],
    SLIDE: ['Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q', [['1', 0, 0, ''], ['2', 2, 0, ''], ['3', 4, 0, '']]], POT: ['Potentiometer_THT:Potentiometer_Bourns_3386P_Vertical', [['1', 0, 0, ''], ['2', 2.54, 2.54, ''], ['3', 5.08, 0, '']]],
    RELAY: ['Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C', [['1', 0, 0, ''], ['2', 1.95, 6.05, ''], ['3', 14.2, 6.05, ''], ['4', 14.2, -6, ''], ['5', 1.95, -5.95, '']]],
    NPN: ['Package_TO_SOT_THT:TO-92_Inline', TO('ECB')], NPN2: ['Package_TO_SOT_THT:TO-92_Inline', TO('EBC')], T220: ['Package_TO_SOT_THT:TO-220-3_Vertical', [['1', 0, 0, 'VI'], ['2', 2.54, 0, 'GND'], ['3', 5.08, 0, 'VO']]],
    DIP8: ['Package_DIP:DIP-8_W7.62mm', DIP(8)], DIP14: ['Package_DIP:DIP-14_W7.62mm', DIP(14)], DIP16: ['Package_DIP:DIP-16_W7.62mm', DIP(16)],
    SEG: ['Display_7Segment:7SegmentLED_LTS6760_LTS6780', ['E', 'D', 'CC', 'C', 'DP', 'B', 'A', 'CC', 'F', 'G'].map((f, k) => [String(k + 1), k < 5 ? 2.54 * k : 2.54 * (9 - k), k < 5 ? 15.24 : 0, f])],
};
let seq = 1;
function board(name, parts) {
    const nets = ['', ...new Set(parts.flatMap(([, , , n]) => Object.values(n)))], id = (n) => nets.indexOf(n);
    let x = 0, y = 0;
    const fps = parts.map(([kind, ref, value, pins]) => {
        const [lib, pads] = FP[kind], w = Math.max(...pads.map((p) => p[1])) + 9;
        if (x + w > 78) { x = 0; y += 25; }
        const at = [100 + x, 100 + y]; x += w;
        return `(footprint "${lib}" (layer "F.Cu") (uuid "t-${seq++}") (at ${at[0]} ${at[1]}) (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS")) (property "Value" "${value}" (at 0 3 0) (layer "F.Fab"))`
            + pads.map(([num, px, py, func]) => `(pad "${num}" thru_hole circle (at ${px} ${py}) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")${pins[num] ? ` (net ${id(pins[num])} "${pins[num]}")` : ''}${func ? ` (pinfunction "${func}")` : ''})`).join('\n') + ')';
    });
    const x1 = 185, y1 = 112 + y + 14;
    const edge = [[90, 88, x1, 88], [x1, 88, x1, y1], [x1, y1, 90, y1], [90, y1, 90, 88]].map(([a, b, c, d]) => `(gr_line (start ${a} ${b}) (end ${c} ${d}) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))`);
    const text = `(kicad_pcb (version 20241229) (generator "circuitsim-test") (general (thickness 1.6)) (paper "A4") (title_block (title "${name}"))\n${nets.map((n, i) => `(net ${i} "${n}")`).join('\n')}\n${fps.join('\n')}\n${edge.join('\n')})\n`;
    writeFileSync(join(out, `${name}.kicad_pcb`), text);
    writeFileSync(join(out, `${name}.circuitsim.js`), `window.KICAD_PCB = ${JSON.stringify(text)};\n`);
}
const T = (b, c, e) => ({ 1: e, 2: c, 3: b });         // ECB の並び
// 1. 2 石の点滅（電池 006P、GND という名前のネットが無い）
board('astable', [['BAT', 'BT1', '9V', { 1: 'Net-(BT1-+)', 2: 'Net-(BT1--)' }], ['SLIDE', 'SW1', 'POWER', { 2: 'Net-(BT1-+)', 3: 'VCC' }], ['R', 'R1', '1k', { 1: 'VCC', 2: 'Net-(D1-A)' }], ['LED', 'D1', 'RED', { 1: 'Net-(D1-K)', 2: 'Net-(D1-A)' }],
    ['R', 'R4', '1k', { 1: 'VCC', 2: 'Net-(D2-A)' }], ['LED', 'D2', 'GREEN', { 1: 'Net-(D2-K)', 2: 'Net-(D2-A)' }], ['R', 'R2', '47k', { 1: 'VCC', 2: 'Net-(Q1-B)' }], ['R', 'R3', '47k', { 1: 'VCC', 2: 'Net-(Q2-B)' }],
    ['CP', 'C1', '10u', { 1: 'Net-(D1-K)', 2: 'Net-(Q2-B)' }], ['CP', 'C2', '10u', { 1: 'Net-(D2-K)', 2: 'Net-(Q1-B)' }], ['NPN', 'Q1', '2SC1815', T('Net-(Q1-B)', 'Net-(D1-K)', 'Net-(BT1--)')], ['NPN', 'Q2', '2SC1815', T('Net-(Q2-B)', 'Net-(D2-K)', 'Net-(BT1--)')]]);
// 2. 555 と 4017 の流れる LED（+9V）
board('roulette', [['DIP8', 'U1', 'NE555P', { 1: G, 2: 'TRIG', 3: 'CLK', 4: '+9V', 6: 'TRIG', 7: 'DIS', 8: '+9V' }], ['R', 'R1', '1k', { 1: '+9V', 2: 'DIS' }], ['R', 'R2', '10k', { 1: 'DIS', 2: 'TRIG' }], ['CP', 'C1', '10u', { 1: 'TRIG', 2: G }], ['C', 'C2', '100n', { 1: '+9V', 2: G }],
    ['DIP16', 'U2', 'CD4017BE', { 16: '+9V', 8: G, 14: 'CLK', 13: G, 15: G, 3: 'Q0', 2: 'Q1', 4: 'Q2', 7: 'Q3', 10: 'Q4', 1: 'Q5', 5: 'Q6', 6: 'Q7', 9: 'Q8', 11: 'Q9' }],
    ...Array.from({ length: 10 }, (_, k) => ['LED', `D${k + 1}`, ['RED', 'YELLOW', 'GREEN', 'BLUE', 'WHITE'][k % 5], { 1: 'LEDK', 2: `Q${k}` }]), ['R', 'R3', '470', { 1: 'LEDK', 2: G }]]);
// 3. 明るさのスイッチとリレー（12 V → 7805）、足の並びが実物と違うトランジスタ
board('ldr_relay', [['BAT', 'BT1', '12V', { 1: '+12V', 2: G }], ['T220', 'U1', 'L7805CV', { 1: '+12V', 2: G, 3: '+5V' }], ['LDR', 'R1', 'GL5528', { 1: '+5V', 2: 'SENSE' }], ['R', 'R2', '2.2k', { 1: 'SENSE', 2: 'BASE' }], ['R', 'R5', '4.7k', { 1: 'SENSE', 2: G }],
    ['NPN2', 'Q1', '2SC1815', { 1: G, 2: 'BASE', 3: 'COIL' }], ['RELAY', 'K1', 'SRD-05VDC-SL-C', { 2: '+5V', 5: 'COIL', 1: '+5V', 3: 'LAMP' }], ['D', 'D1', '1N4007', { 1: '+5V', 2: 'COIL' }], ['R', 'R3', '330', { 1: 'LAMP', 2: 'LA' }], ['LED', 'D2', 'BLUE', { 1: G, 2: 'LA' }], ['BZ', 'BZ1', 'Buzzer', { 1: 'LAMP', 2: G }]]);
// 4. ボタンで数える 7 セグ（4518 + 4511、5 V、VCC という名前のネットだけ）
const S = ['A', 'B', 'C', 'D', 'E', 'F', 'G'], O = [13, 12, 11, 10, 9, 15, 14], P = { A: 7, B: 6, C: 4, D: 2, E: 1, F: 9, G: 10 };
board('counter7', [['PUSH', 'SW1', 'COUNT', { 1: 'VCC', 2: 'CK' }], ['R', 'R1', '10k', { 1: 'CK', 2: G }], ['DIP16', 'U1', 'CD4518BE', { 16: 'VCC', 8: G, 1: 'CK', 2: 'VCC', 7: G, 3: 'B0', 4: 'B1', 5: 'B2', 6: 'B3', 9: G, 10: G, 15: 'VCC' }],
    ['DIP16', 'U2', 'CD4511BE', { 16: 'VCC', 8: G, 7: 'B0', 1: 'B1', 2: 'B2', 6: 'B3', 3: 'VCC', 4: 'VCC', 5: G, ...Object.fromEntries(O.map((p, k) => [p, 'S' + S[k]])) }],
    ...S.map((s, k) => ['R', `R${k + 2}`, '330', { 1: 'S' + s, 2: 'L' + s }]), ['SEG', 'DS1', 'C-551SR', { 3: G, 8: G, ...Object.fromEntries(S.map((s) => [P[s], 'L' + s])) }]]);
console.log(`${out}: astable roulette ldr_relay counter7`);
