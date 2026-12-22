// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// パケット電力シミュレーション。
//
// 考え方
// - 時間を刻み（tick）で進める。1 刻みごとに、各素子を通ってノード間を移動する電荷を「パケット」とする。
//   パケット = 電流 × 刻み。刻みを 1/1000 にすれば 1 パケットの電荷も 1/1000 になる。
// - ノードは容量 C を持ち、溜まった電荷 q から電圧 V = q / C が決まる。電源ノードは電圧固定。
// - モデルは 2 つ。
//   集中定数（buildCircuit）: 1 本のネットを 1 ノードとみなす。刻み 10 ns など。回路全体の論理動作を見る。
//   伝搬（buildLineCircuit）: 配線を 1 セルごとのノードに分け、セル間をインダクタンスでつなぐ
//     （伝送線路の差分化）。1 セルの √(LC) を刻みに合わせるので、信号は 1 刻みでちょうど 1 セル進む。
//     配線はサンハヤトなどの一般的な FR-4 生基板（片面、厚さ 1.6 mm、銅箔 35 µm）を想定する。
//     1 セル = 10 ps で信号が進む距離（約 1.82 mm）= 画面のグリッド 1 マス。
// - 1 刻みの中の出来事は 1 回の板寄せで決める。
//     1. 配線: 刻みの始めの電圧で電流を更新してパケットを流す。配線は隣のセルとしかやり取りしないので、
//        信号は 1 刻みに 1 セルしか進まない（ここまで陰解法にすると 1 刻みで基板全体に情報が届いてしまう）。
//     2. 板寄せ: 配線以外の部品（抵抗・トランジスタ・スイッチ・LED）について、刻みの終わりの全ノード電圧を
//        同時に求める（後退オイラー法）。ノードごとに「C·(V − V0) = 刻みの間に流れ込む電荷」を二分法で解き、
//        全ノードを一斉に、解との差の omega 倍だけ動かす反復（減衰ヤコビ法）を、全ノードの電荷のつり合いの
//        残差（÷ C で電圧に換算）が tol 未満になるか、解き直しの幅が stepTol 未満になるまで繰り返す。
//        ゲート電圧も反復の中で動くので、部品どうしの相互作用は同じ刻みの中で反映される。
//        受け身の素子（電流が電圧差の向きに流れ、電圧差とともに増える）だけなので、反復は必ず収束する。
//     3. 求めた電圧で各部品のパケットを決め、まとめて電荷を確定する。電荷は反復の収束具合によらず厳密に保存。
// - 履歴は stride 刻みごとに残す（間のパケットは合計）。大規模回路で履歴が VRAM に収まらないときに間引く。
//
// 単位: 電圧 V、電流 mA、時間 ns、電荷 pC（= mA·ns）、抵抗 kΩ、容量 pF、インダクタンス µH（= kΩ·ns）、長さ mm
//
// 演算は WebGPU（WGSL）で行う。runCpu は同じ計算の JS 版で、試験と GPU 結果の照合に使う。
// ブラウザでは window.PacketSim、Node.js では module.exports として使う（file:// で動かすため ES module にしない）。
(function packetSimFactory(global) {
    'use strict';

    const TYPE = { RESISTOR: 0, NMOS: 1, SWITCH: 2, LINE: 3, DIODE: 4, PIN: 5 };   // PIN = IC の端子（新エンジンだけが扱う）

    // IC のモデル。中身は真理値表（LUT）と伝搬遅延だけ。端子ごとに簡単なアナログ特性を持つ（sim/engine.js の「IC」の説明）。
    //   inputs / outputs = パッド番号の並び。LUT の番地 = 入力のビット列（inputs の順に bit 0, 1, ...）、値 = 出力のビット列（outputs の順）
    //   elec = 端子の電気的特性（DEFAULTS のどれを使うか）
    const lutOf = (nIn, fn) => Uint32Array.from({ length: 1 << nIn }, (_, x) => fn(x));
    // 1 ゲートの IC（74LVC1G 系。足の番号は実物の SOT-23-5 と同じ: 1 = A、2 = B、3 = GND、4 = Y、5 = VCC。1 入力のものは 1 が空き、2 = A）
    // label = 画面で本体に出す名前。基板では 5 ピン一列のスルーホール（gen_pcb.py の GATE5）で代用する
    const gate2 = (label, fn) => ({ label, vcc: '5', gnd: '3', elec: 'cmosLVC', inputs: ['1', '2'], outputs: ['4'], lut: lutOf(2, (x) => fn(x & 1, x >> 1) & 1) });
    const gate1 = (label, fn) => ({ label, vcc: '5', gnd: '3', elec: 'cmosLVC', inputs: ['2'], outputs: ['4'], lut: lutOf(1, (x) => fn(x) & 1) });
    // IC の種類（sim/engine.js のシェーダーと同じ番号）
    const IC_KIND = { LUT: 0, LATCH: 1, ROM: 2, RAM: 3, OSC: 4, Z80: 5, FIFO: 6, SD: 7, XCV: 8, CF: 9, BUSM: 10, I88: 11, RAML: 12, POR: 13 };
    // 2 入力ゲート × 4 の 14 ピン（74HC00、74HC32）
    const quad = (label, fn) => ({ label, vcc: '14', gnd: '7', elec: 'cmosHC',
        inputs: ['1', '2', '4', '5', '9', '10', '12', '13'], outputs: ['3', '6', '8', '11'],
        lut: lutOf(8, (x) => [0, 1, 2, 3].reduce((o, g) => o | (fn((x >> (2 * g)) & 1, (x >> (2 * g + 1)) & 1) << g), 0)) });
    // 28 ピンのメモリ（28C256、62256）の足: A0〜A14、D0〜D7
    const MEM_ADDR = ['10', '9', '8', '7', '6', '5', '4', '3', '25', '24', '21', '23', '2', '26', '1'];
    const MEM_DATA = ['11', '12', '13', '15', '16', '17', '18', '19'];
    // Z80 の足: A0〜A15、D0〜D7
    const Z80_ADDR = ['30', '31', '32', '33', '34', '35', '36', '37', '38', '39', '40', '1', '2', '3', '4', '5'];
    const Z80_DATA = ['14', '15', '12', '8', '7', '9', '10', '13'];
    // Z80 の命令は sim/z80.js に定義がある（命令コード → 種類の表、逆アセンブル、状態の語の数）。先に読み込んでおく。
    // （Web Worker の中では読めないが、Worker で動かすのは Z80 の無い回路の照合だけなので、空の表で足りる）
    const Z80DEF = global.SimZ80 ?? (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? (require('./z80.js'), globalThis.SimZ80) : null);
    const Z80_OP = Z80DEF?.CLS ?? {};
    // 8088 の命令は sim/i8088.js に定義がある（先に読み込んでおく。無ければ 8088 は空の表になる）
    const I88DEF = global.SimI88 ?? (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? (require('./i8088.js'), globalThis.SimI88) : null);
    // バスにつながる装置（FT245RL、SD カード）の状態の大きさは sim/dev.js にある
    const DEV = global.SimDev ?? (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? (require('./dev.js'), globalThis.SimDev) : null);
    const z80OpTable = () => (Z80DEF ? Z80DEF.table() : new Uint32Array(1024));
    // 逆アセンブル: mem(番地) → バイト。返り値 { len, bytes（16 進の文字列）, text }
    function z80Disasm(mem, pc) {
        const d = Z80DEF.disasm(mem, pc);
        return { len: d.len, text: d.text, bytes: d.bytes.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ') };
    }
    // ROM に入れるプログラム（機械語）
    const Z80_PROGRAMS = {
        // LED を 1 個ずつ流す。値は RAM に置いて読み戻す（RAM の読み書きも通す）
        ledWave: [
            0x3e, 0x01,             // 0000  LD A,01h
            0xd3, 0x00,             // 0002  OUT (00h),A       ; LED に出す
            0x32, 0x00, 0x80,       // 0004  LD (8000h),A      ; RAM に書く
            0x3a, 0x00, 0x80,       // 0007  LD A,(8000h)      ; RAM から読み戻す
            0x07,                   // 000A  RLCA              ; 左へ 1 ビット回す
            0xc3, 0x02, 0x00,       // 000B  JP 0002h
        ],
        // 同じことを、実時間で目に見える間隔でやる。LED 1 個ぶん = 3 重の待ちループ 856,576 クロック × D（8 MHz で約 0.107 秒 × D）
        ledWaveSlow: [
            0x3e, 0x01,             // 0000  LD A,01h
            0xd3, 0x00,             // 0002  OUT (00h),A       ; LED に出す
            0x32, 0x00, 0x80,       // 0004  LD (8000h),A      ; RAM に書く
            0x3a, 0x00, 0x80,       // 0007  LD A,(8000h)      ; RAM から読み戻す
            0x07,                   // 000A  RLCA              ; 左へ 1 ビット回す
            0x16, 0x01,             // 000B  LD D,01h          ; 待ち: D × 256 × 256 回
            0x0e, 0x00,             // 000D  LD C,00h
            0x06, 0x00,             // 000F  LD B,00h
            0x10, 0xfe,             // 0011  DJNZ 0011h
            0x0d,                   // 0013  DEC C
            0x20, 0xf9,             // 0014  JR NZ,000Fh
            0x15,                   // 0016  DEC D
            0x20, 0xf4,             // 0017  JR NZ,000Dh
            0xc3, 0x02, 0x00,       // 0019  JP 0002h
        ],
    };
    // プログラムを ROM の表にする（長さを 2 の何乗かにそろえ、残りは FFh）
    const romImage = (bytes) => { const t = new Uint32Array(Math.max(256, 2 ** Math.ceil(Math.log2(bytes.length)))).fill(0xff); t.set(bytes); return t; };
    const IC_MODELS = {
        '74LVC1G34': gate1('BUF', (a) => a),
        '74LVC1G04': gate1('NOT', (a) => 1 - a),
        '74LVC1G08': gate2('AND', (a, b) => a & b),
        '74LVC1G32': gate2('OR', (a, b) => a | b),
        '74LVC1G00': gate2('NAND', (a, b) => 1 - (a & b)),
        '74LVC1G02': gate2('NOR', (a, b) => 1 - (a | b)),
        '74LVC1G86': gate2('XOR', (a, b) => a ^ b),
        '74LS00': {     // 2 入力 NAND × 4
            label: '74LS00', vcc: '14', gnd: '7', elec: 'ttlLS',
            inputs: ['1', '2', '4', '5', '9', '10', '12', '13'], outputs: ['3', '6', '8', '11'],
            lut: lutOf(8, (x) => [0, 1, 2, 3].reduce((o, g) => o | (((x >> (2 * g)) & 3) === 3 ? 0 : 1 << g), 0)),
        },
        '74HC00': quad('74HC00', (a, b) => 1 - (a & b)),
        '74HC32': quad('74HC32', (a, b) => a | b),
        '74HC08': quad('74HC08', (a, b) => a & b),
        // 74HC04: NOT × 6
        '74HC04': { label: '74HC04', vcc: '14', gnd: '7', elec: 'cmosHC', inputs: ['1', '3', '5', '9', '11', '13'], outputs: ['2', '4', '6', '8', '10', '12'], lut: lutOf(6, (x) => ~x & 63) },
        // 74HC138: 3 → 8 のデコーダー。入力 bit 0〜2 = A B C、3 = /G2A、4 = /G2B、5 = G1。出力 bit 0〜7 = /Y0〜/Y7（選ばれた 1 本だけ Low）
        '74HC138': { label: '74HC138', vcc: '16', gnd: '8', elec: 'cmosHC', inputs: ['1', '2', '3', '4', '5', '6'], outputs: ['15', '14', '13', '12', '11', '10', '9', '7'],
            lut: lutOf(6, (x) => ((x >> 3) === 4 ? ~(1 << (x & 7)) & 255 : 255)) },
        // 74LS の表の IC（足は 74HC と同じ。足の特性だけ TTL）
        '74LS32': { ...quad('74LS32', (a, b) => a | b), elec: 'ttlLS' },
        '74LS138': { label: '74LS138', vcc: '16', gnd: '8', elec: 'ttlLS', inputs: ['1', '2', '3', '4', '5', '6'], outputs: ['15', '14', '13', '12', '11', '10', '9', '7'],
            lut: lutOf(6, (x) => ((x >> 3) === 4 ? ~(1 << (x & 7)) & 255 : 255)) },
        // 74LS30: 8 入力 NAND
        '74LS30': { label: '74LS30', vcc: '14', gnd: '7', elec: 'ttlLS', inputs: ['1', '2', '3', '4', '5', '6', '11', '12'], outputs: ['8'], lut: lutOf(8, (x) => (x === 255 ? 0 : 1)) },
        // --- 中に状態を持つ IC（kind > 0）。中身は変数と表で持ち、電気的に扱うのは足だけ（sim/engine.js の「IC の種類」）
        // 74HC573: 8 ビットの素通しラッチ。入力 bit 0〜7 = D0〜D7、8 = LE、9 = /OE。出力 bit 0〜7 = Q0〜Q7（3 状態）
        '74HC573': {
            label: '74HC573', kind: IC_KIND.LATCH, vcc: '20', gnd: '10', elec: 'cmosHC', stateWords: 2,
            inputs: ['2', '3', '4', '5', '6', '7', '8', '9', '11', '1'], outputs: ['19', '18', '17', '16', '15', '14', '13', '12'],
            lut: Uint32Array.of(0),
        },
        // 74HC574: 8 ビットの D フリップフロップ。足の並びは 74HC573 と同じで、11 番が CLK（立ち上がりで取り込む）。lut[0] = ラッチの変種（0 素通し、1 縁で取り込む、2 バッファ）
        '74HC574': {
            label: '74HC574', kind: IC_KIND.LATCH, vcc: '20', gnd: '10', elec: 'cmosHC', stateWords: 2,
            inputs: ['2', '3', '4', '5', '6', '7', '8', '9', '11', '1'], outputs: ['19', '18', '17', '16', '15', '14', '13', '12'],
            lut: Uint32Array.of(1),
        },
        // 74HC541: 8 ビットの 3 状態バッファ。入力 bit 0〜7 = A0〜A7、9 = /G1、10 = /G2（両方 Low で出す）。出力 = Y0〜Y7
        '74HC541': {
            label: '74HC541', kind: IC_KIND.LATCH, vcc: '20', gnd: '10', elec: 'cmosHC', stateWords: 2,
            inputs: ['2', '3', '4', '5', '6', '7', '8', '9', null, '1', '19'], outputs: ['18', '17', '16', '15', '14', '13', '12', '11'],
            lut: Uint32Array.of(2),
        },
        '74AHC541': {
            label: '74AHC541', kind: IC_KIND.LATCH, vcc: '20', gnd: '10', elec: 'cmosHC', elecOver: { tpd: 6 }, stateWords: 2,
            inputs: ['2', '3', '4', '5', '6', '7', '8', '9', null, '1', '19'], outputs: ['18', '17', '16', '15', '14', '13', '12', '11'],
            lut: Uint32Array.of(2),
        },
        // 74HC245: 8 ビットの双方向バッファ。入力 bit 0〜7 = A0〜A7、8〜15 = B0〜B7、16 = DIR（High で A → B）、17 = /OE。出力 bit 0〜7 = A、8〜15 = B。中身は sim/dev.js
        '74HC245': {
            label: '74HC245', kind: IC_KIND.XCV, vcc: '20', gnd: '10', elec: 'cmosHC', stateWords: 0,
            inputs: ['2', '3', '4', '5', '6', '7', '8', '9', '18', '17', '16', '15', '14', '13', '12', '11', '1', '19'],
            outputs: ['2', '3', '4', '5', '6', '7', '8', '9', '18', '17', '16', '15', '14', '13', '12', '11'],
            bidir: ['2', '3', '4', '5', '6', '7', '8', '9', '18', '17', '16', '15', '14', '13', '12', '11'],
            lut: Uint32Array.of(0),
        },
        // CF カード（True IDE モード）。足の番号は 40 ピンの IDE（ATA）と同じ。IDE には電源の足が無いので、電源は 'VCC' という名前の足で受ける（基板の側で足す）。中身は sim/dev.js
        //   入力 bit 0〜7 = DD0〜DD7、8〜10 = DA0〜DA2、11 = /CS0、12 = /CS1、13 = /DIOR、14 = /DIOW、15 = /RESET。出力 = DD0〜DD7。
        //   カードの中の弱いプルアップ（500 kΩ）を入力に持たせてある: つながない入力は High になる。lut = [セクタの数, IDENTIFY の 256 語]、image = 中身
        'CFCARD': {
            label: 'CF', kind: IC_KIND.CF, vcc: 'VCC', gnd: '2', elec: 'cmosHC', elecOver: { tpd: 30, rClamp: 0, rIn: 500, vInOpen: 5 }, stateWords: DEV?.CF.WORDS ?? 32, bulk: true, imageAt: DEV?.CF.HEAD ?? 32,
            inputs: ['17', '15', '13', '11', '9', '7', '5', '3', '35', '33', '36', '37', '38', '25', '23', '1'],
            outputs: ['17', '15', '13', '11', '9', '7', '5', '3'], bidir: ['17', '15', '13', '11', '9', '7', '5', '3'],
            lut: DEV?.cfTable() ?? Uint32Array.of(0),
        },
        // バスサイクルを流す部品（8088 の最小モードの足とタイミング。命令は実行せず、台本どおりに I/O とメモリのサイクルを出す。配線の確認用）。中身と台本の書き方は sim/dev.js
        //   入力 bit 0 = CLK、1 = RESET、2 = READY、8〜15 = AD0〜AD7。出力 bit 0〜7 = AD0〜AD7、8〜19 = A8〜A19、20 = ALE、21 = /DEN、22 = DT/R#、23 = IO/M#、24 = /RD、25 = /WR。lut = 台本
        'BUS8088': {
            label: 'BUS 8088', kind: IC_KIND.BUSM, vcc: '40', gnd: '1', elec: 'cmosHC', elecOver: { tpd: 30, slew: 5 }, stateWords: DEV?.BUSM.WORDS ?? 16,
            inputs: ['19', '21', '22', null, null, null, null, null, '16', '15', '14', '13', '12', '11', '10', '9'],
            outputs: ['16', '15', '14', '13', '12', '11', '10', '9', '8', '7', '6', '5', '4', '3', '2', '39', '38', '37', '36', '35', '25', '26', '27', '28', '32', '29'],
            bidir: ['16', '15', '14', '13', '12', '11', '10', '9'],
            lut: Uint32Array.of(0, 0, 0, 0, 0),
        },
        // 8088（最小モード）。足の番号は実物の DIP40 と同じ。命令と、バスの足の動きは sim/i8088.js（精密版だけ）
        //   入力 bit 0 = CLK、1 = RESET、2 = READY、3 = INTR、4 = NMI、5 = /TEST、8〜15 = AD0〜AD7
        //   出力 bit 0〜7 = AD0〜AD7、8〜19 = A8〜A19、20 = ALE、21 = /DEN、22 = DT/R#、23 = IO/M#、24 = /RD、25 = /WR、26 = /INTA。lut = 命令コード → 種類
        '8088': {
            label: '8088', kind: IC_KIND.I88, vcc: '40', gnd: '1', elec: 'cmosHC', elecOver: { tpd: 30, slew: 5 }, stateWords: I88DEF?.STATE_WORDS ?? 96,
            inputs: ['19', '21', '22', '18', '17', '23', null, null, '16', '15', '14', '13', '12', '11', '10', '9'],
            outputs: ['16', '15', '14', '13', '12', '11', '10', '9', '8', '7', '6', '5', '4', '3', '2', '39', '38', '37', '36', '35', '25', '26', '27', '28', '32', '29', '24'],
            bidir: ['16', '15', '14', '13', '12', '11', '10', '9'],
            lut: I88DEF ? I88DEF.table() : Uint32Array.of(0),
        },
        // RAM（AS6C4008、512 KB、DIP32）: 入力 bit 0〜18 = A0〜A18、19 = /CE、20 = /OE、21 = /WE、22〜29 = DQ0〜DQ7。出力 = DQ0〜DQ7。中身は状態に 1 番地 1 語（画面は毎コマ読み戻さない）
        'AS6C4008-55PCN': {
            label: 'AS6C4008', kind: IC_KIND.RAML, vcc: '32', gnd: '16', elec: 'cmosHC', elecOver: { tpd: 55 }, stateWords: 524288, bulk: true,
            inputs: ['12', '11', '10', '9', '8', '7', '6', '5', '27', '26', '23', '25', '4', '28', '3', '31', '2', '30', '1', '22', '24', '29', '13', '14', '15', '17', '18', '19', '20', '21'],
            outputs: ['13', '14', '15', '17', '18', '19', '20', '21'], bidir: ['13', '14', '15', '17', '18', '19', '20', '21'],
            lut: Uint32Array.of(0),
        },
        // 秋月の FT245RL モジュール（AE-UM245R、DIP24）。中身は FT245RL と同じ。USB から電源をもらう形（基板の +5V とつながない）で使うときは、電源を 'VCC' という名前の足で受ける（基板の側で足す）
        //   入力 bit 0〜7 = DB0〜DB7、8 = RD#、9 = WR。出力 bit 0〜7 = DB0〜DB7、8 = RXF#、9 = TXE#
        'AKI-FT245': {
            label: 'FT245', kind: IC_KIND.FIFO, vcc: 'VCC', gnd: '24', elec: 'cmosHC', elecOver: { tpd: 50 }, stateWords: DEV?.FT.WORDS ?? 4360,
            inputs: ['1', '2', '3', '4', '5', '6', '7', '8', '12', '18'], outputs: ['1', '2', '3', '4', '5', '6', '7', '8', '23', '22'],
            bidir: ['1', '2', '3', '4', '5', '6', '7', '8'],
            lut: Uint32Array.of(0),
        },
        // FT245RL（USB の FIFO。足の番号は SSOP-28 の実物と同じにして、基板では 28 ピンの DIP で代用する）。中身は sim/dev.js
        //   入力 bit 0〜7 = D0〜D7、8 = RD#、9 = WR。出力 bit 0〜7 = D0〜D7、8 = RXF#、9 = TXE#
        'FT245RL': {
            label: 'FT245RL', kind: IC_KIND.FIFO, vcc: '20', gnd: '7', elec: 'cmosHC', elecOver: { tpd: 50 }, stateWords: DEV?.FT.WORDS ?? 4360,
            inputs: ['1', '5', '3', '11', '2', '9', '10', '6', '13', '14'], outputs: ['1', '5', '3', '11', '2', '9', '10', '6', '23', '22'],
            bidir: ['1', '5', '3', '11', '2', '9', '10', '6'],
            lut: Uint32Array.of(0),
        },
        // SD カード（SPI モード。足の番号はカードの端子と同じ: 1 = CS、2 = DI、3 = GND、4 = VDD、5 = CLK、7 = DO。基板では 8 ピンの DIP で代用する）
        //   入力 bit 0 = CS、1 = SCK、2 = MOSI。出力 bit 0 = MISO。lut[0] = ブロックの数。image = 中身（1 語 4 バイト。画面が入れる）
        'SDCARD': {
            label: 'SD', kind: IC_KIND.SD, vcc: '4', gnd: '3', elec: 'cmosHC', stateWords: DEV?.SD.WORDS ?? 16, bulk: true, imageAt: DEV?.SD.HEAD ?? 16,
            inputs: ['1', '5', '2'], outputs: ['7'],
            lut: Uint32Array.of(DEV?.SD.BLOCKS ?? 0),
        },
        // 1 kHz の方形波を出す 8 ピンの PIC（足は PIC12F と同じ: 1 = VDD、8 = VSS、2 = GP5）。中身は発振器と同じ
        'PIC_1kHz': {
            label: 'PIC 1 kHz', kind: IC_KIND.OSC, vcc: '1', gnd: '8', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 2, halfNs: 500000,
            inputs: [], outputs: ['2'], lut: Uint32Array.of(0),
        },
        // 電源投入のリセットを出す 8 ピンの PIC（足は PIC12F と同じ: 1 = VDD、8 = VSS、7 = GP0）。始めの halfNs [ns] の間だけ GP0 を High にする（8088 の RESET は High で有効）
        'PIC_RESET_50us': {
            label: 'PIC RESET', kind: IC_KIND.POR, vcc: '1', gnd: '8', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 4, halfNs: 50000,
            inputs: ['4'], outputs: ['7'], lut: Uint32Array.of(0),      // 4 = GP3（リセットのスイッチ。Low で押している）
        },
        // 電源投入のリセットと、タイマ割り込みを出す PIC（8088 のボードの U13 とそのまわり: PIC のパルス → 74HC74 → ダイオード → INTR、/INTA で 74HC74 を解除、をひとまとめにした部品）
        //   入力 bit 0 = GP3（リセットのスイッチ）、bit 1 = 8088 の /INTA（Low で割り込みの要求を下げる）。出力 bit 0 = RESET、bit 1 = INTR（High で要求）
        //   lut[0] = タイマの周期 [ns]。RESET を下げてから 1 周期後に最初の要求が立つ。RESET の間は要求を下げておく
        //   周期と起動の順番は仮の値（実機の PIC のファームが手元に無い。カーネルは 100 Hz を想定）
        'PIC_RESET_TIMER_10ms': {
            label: 'PIC RESET+TIMER', kind: IC_KIND.POR, vcc: '1', gnd: '8', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 8, halfNs: 50000,
            inputs: ['4', 'INTA'], outputs: ['7', 'INTR'], lut: Uint32Array.of(10000000),
        },
        // ROM（28C256）: 入力 bit 0〜14 = A0〜A14、15 = /CE、16 = /OE。出力 = D0〜D7（3 状態）。中身は lut（番地 → データ。長さは 2 の何乗か）
        '28C256': {
            label: '28C256', kind: IC_KIND.ROM, vcc: '28', gnd: '14', elec: 'cmosHC', elecOver: { tpd: 70 },
            inputs: [...MEM_ADDR, '20', '22'], outputs: MEM_DATA,
            lut: romImage(Z80_PROGRAMS.ledWave),
        },
        // RAM（62256）: 入力 bit 0〜14 = A0〜A14、15 = /CE、16 = /OE、17 = /WE、18〜25 = D0〜D7。出力 = D0〜D7（3 状態、入力と同じ足）
        // 中身は状態の配列に持つ（1 番地 = 1 語）。全部は持たず、ramWords 番地ぶんだけ（上のアドレスは折り返す）
        '62256': {
            label: '62256', kind: IC_KIND.RAM, vcc: '28', gnd: '14', elec: 'cmosHC', elecOver: { tpd: 55 }, stateWords: 32768,
            inputs: [...MEM_ADDR, '20', '22', '27', ...MEM_DATA], outputs: MEM_DATA, bidir: MEM_DATA,
            lut: Uint32Array.of(0),
        },
        // 発振器（缶）: 半周期 halfNs ごとに出力を反転する
        'OSC_4MHz': {
            label: '4 MHz', kind: IC_KIND.OSC, vcc: '14', gnd: '7', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 2, halfNs: 125,
            inputs: [], outputs: ['8'], lut: Uint32Array.of(0),
        },
        'OSC_8MHz': {
            label: '8 MHz', kind: IC_KIND.OSC, vcc: '14', gnd: '7', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 2, halfNs: 62.5,
            inputs: [], outputs: ['8'], lut: Uint32Array.of(0),
        },
        // 8 ピンの形の発振器（1 = EN、4 = GND、5 = 出力、8 = VCC）。4.9152 MHz（9.8304 MHz を 2 分周したあとの、8088 のクロック）
        'OSC8_4.9152MHz': {
            label: '4.9152 MHz', kind: IC_KIND.OSC, vcc: '8', gnd: '4', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 2, halfNs: 1000 / 4.9152 / 2,
            inputs: [], outputs: ['5'], lut: Uint32Array.of(0),
        },
        // Z80: クロックの縁ごとに進む状態機械。バスのタイミングは T ステートの半周期単位。命令は全部（sim/z80.js）。lut = 命令コード → 種類（4 ページ × 256）。
        //   入力 bit 0 = CLK、1 = /RESET、2 = /WAIT、3 = /INT、4 = /NMI、5 = /BUSREQ（見ているのは /RESET と /INT）、8〜15 = D0〜D7
        //   出力 bit 0〜15 = A0〜A15、16〜23 = D0〜D7、24 = /M1、25 = /MREQ、26 = /IORQ、27 = /RD、28 = /WR、29 = /RFSH、30 = /HALT、31 = /BUSACK
        'Z80': {
            label: 'Z80', kind: IC_KIND.Z80, vcc: '11', gnd: '29', elec: 'cmosHC', elecOver: { tpd: 25, slew: 5 }, stateWords: Z80DEF?.STATE_WORDS ?? 104,
            inputs: ['6', '26', '24', '16', '17', '25', null, null, ...Z80_DATA],
            outputs: [...Z80_ADDR, ...Z80_DATA, '27', '19', '20', '21', '22', '28', '18', '23'], bidir: Z80_DATA,
            lut: z80OpTable(),
        },
    };

    // 部品と配線のパラメータ（データシートの代表値を丸めたもの）
    const DEFAULTS = {
        vdd: 5,
        nmos: {                 // 2N7000
            vth: 2.1,           // しきい値電圧 [V]
            k: 170,             // 導通係数 [mA/V²]（Vgs=5V で Rds(on) ≈ 2 Ω 相当）
            cGate: 20,          // 入力容量 Ciss [pF]
            cDrain: 11,         // 出力容量 Coss [pF]
        },
        led: {                  // 5 mm の赤色 LED
            vf: 2.0,            // 順方向電圧 [V]（iRef のとき）
            iRef: 10,           // [mA]
            n: 2,               // 理想係数
            cj: 15,             // 接合容量 [pF]（アノード側に足す）
        },
        // 74LS シリーズの端子（データシートの代表値を丸めたもの。単位は V, mA, kΩ, ns, pF）
        ttlLS: {
            vth: 1.3, hyst: 0.1,        // 入力のしきい値（GND 端子が基準）と、その上下の不感帯
            tpd: 10, slew: 4,           // 伝搬遅延（入力が変わってから出力が動き出すまで）、出力が切り替わりきるまでの時間
            rHigh: 0.12, dropHigh: 1.5, // High 出力: VCC − 1.5 V から 120 Ω で押し出す（無負荷で約 3.5 V。吸い込みはしない）
            rLow: 0.03, dropLow: 0.1,   // Low 出力: GND + 0.1 V へ 30 Ω で引き込む（8 mA で約 0.35 V。押し出しはしない）
            rIn: 5, vInOpen: 1.6,       // 入力: GND + 1.6 V から 5 kΩ で電流が流れ出す（Low のとき約 0.25 mA。しきい値より上では流れない。つながないと 1.6 V = High に見える）
            iccH: 0.2, iccL: 0.6,       // 電源電流（出力 1 本あたり。High のとき / Low のとき）
            vMin: 2.0, vSpan: 1.5,      // 電源が vMin 以下で出力は止まり、vMin + vSpan 以上で全力になる
            tauRef: 5,                  // 電源端子の電圧をならす時定数（中身を通した帰還が発振しないように）
            cIn: 3, cOut: 5,            // 端子の容量
        },
        // 74LVC1G 系（CMOS、電源 5 V）の端子。項目の意味は ttlLS と同じ
        cmosLVC: {
            vth: 2.5, hyst: 0.2,        // 入力のしきい値は電源の半分
            tpd: 4, slew: 1.5,
            rHigh: 0.025, dropHigh: 0,  // 出力は電源いっぱいまで振れる（約 25 Ω）
            rLow: 0.025, dropLow: 0,
            bidir: true,                // 出力のトランジスタは両方向に流れる（電源より上へ振れた電圧も引き戻す）
            rIn: 1e5, vInOpen: 0,       // 入力に電流はほぼ流れない（100 MΩ）。つながない入力は決まらない（実物と同じく、つながないこと）
            rClamp: 0.02,               // 入力の保護ダイオード（GND − 0.5 V より下、電源 + 0.5 V より上で 20 Ω）
            iccH: 0.01, iccL: 0.01,
            vMin: 1.2, vSpan: 1.0,
            tauRef: 5,
            cIn: 4, cOut: 6,
            // 電源端子のそばのパスコン（IC の一部として持たせる仮のもの。コンデンサの部品はまだ無い）。
            // 容量 cVcc [pF] と直列抵抗 rEsr [kΩ]。電源端子 → rEsr → 容量だけの隠れた接点、の形で入れる。
            // パスコンが無いと、ゲート 32 個の電源電流が細い VDD の配線の中で共振して ±15 V 以上振れた。
            // 直列抵抗が無いと、電源投入のとき配線のコイル成分とパスコンが振動し続けた（電源端子が 2〜8 V）
            // 100 nF でも動くが、電源の内部抵抗 0.5 Ω で電源投入に 5 µs かかる。10 nF + 1 Ω なら 1.2 µs
            cVcc: 10000, rEsr: 0.001,
        },
        // 74HC 系（CMOS、電源 5 V）と、同じ足の特性で扱う IC（Z80、メモリ、発振器）。項目の意味は cmosLVC と同じ
        cmosHC: {
            vth: 2.5, hyst: 0.3,
            tpd: 9, slew: 3,
            rHigh: 0.05, dropHigh: 0,   // 出力は約 50 Ω
            rLow: 0.05, dropLow: 0,
            bidir: true,
            rIn: 1e5, vInOpen: 0,
            rClamp: 0.02,
            iccH: 0.01, iccL: 0.01,
            vMin: 1.5, vSpan: 1.5,      // 電源が 1.5 V 以下で出力は止まり、3 V 以上で全力
            tauRef: 5,
            cIn: 4, cOut: 6,
            cVcc: 10000, rEsr: 0.001,
        },
        solver: {
            // 板寄せの反復を止める残差 [V]。ノードごとの「C·(V − V0) − 流れ込む電荷」÷ C で、確定後の電圧の誤差そのもの。
            // 電圧の変化量で止めると、強い素子（オン抵抗 2 Ω など）が小さなずれを数百倍にして確定してしまう
            tol: 1e-5,
            // または、どのノードも解き直しの幅（今の電圧とノード単独の解の差）がこれ未満なら止める。
            // GPU（f32）では強い素子のノードの残差が丸めの限界で tol を下回れないことがあるため
            stepTol: 2e-6,
            maxSweeps: 1000,    // 板寄せの反復の上限（切り替わりの瞬間に数百回かかることがある）
            // 1 回の更新で解のどこまで進むか。1 だと、強い素子でつながった 2 ノードの電圧が毎回入れ替わる
            // 振動が残り、ずれた電圧でパケットを決めて発散する。0.5 ならこの振動は 1 回で消える
            omega: 0.5,
        },
        cStray: 2,              // 集中定数モードで各ネットに足す浮遊容量 [pF]
        // スイッチを押したときの抵抗 [kΩ]（= 100 Ω。実物は 0.1 Ω 程度）。
        // 伝搬モードではスイッチの両端が小さな容量の配線セルで、1 Ω だと両端が一緒に動く成分が
        // 板寄せ（減衰ヤコビ法）で 1 回に約 1/300 しか縮まず、毎刻み反復の上限に達する。
        // 100 Ω なら約 40 回で収まり、G1 の Low は 10 kΩ との分圧で約 50 mV（しきい値より十分低い）
        switchOn: 0.1,
        // 対称な回路は電源投入時にどちらへ倒れるか決まらないので、素子のばらつきとして Q2 のしきい値を少し上げる
        vthMismatch: { Q2: 0.05 },
        line: lineParams({      // 伝搬モードの配線（FR-4 片面基板）
            er: 4.4,            // FR-4 の比誘電率（1 GHz 付近）
            // 片面基板でグラウンド面がないので、電界の半分ほどは空気中。実効誘電率 ≈ (εr + 1) / 2
            tickNs: 0.01,       // 刻み 10 ps。この間に信号が進む距離を 1 セル（= グリッド 1 マス）にする
            // 特性インピーダンス [kΩ]。片面基板では帰り道の配線までの距離で決まる
            // （裏面全体がグラウンド面なら約 110 Ω、5 mm 離れた平行線なら約 280 Ω）。中間の 150 Ω とする
            z0: 0.15,
            // 損失は銅箔の直流抵抗 = 抵抗率 / (配線幅 × 銅箔厚)。幅 0.5 mm なら約 0.00096 Ω/mm。
            // 周波数で増える分（表皮効果。1 GHz で約 8 倍）は入れていない
            copperOhmMm: 1.68e-5,   // 銅の抵抗率 [Ω·mm]（1.68e-8 Ω·m）
            copperMm: 0.035,        // 銅箔の厚さ [mm]（35 µm）
            vddRiseNs: 1,       // 電源の立ち上がり時間（理想的な階段にすると開放端で 2 倍に跳ね返る）
        }),
    };

    // 比誘電率と刻みから、伝搬速度と 1 セルの長さを決める
    function lineParams(p) {
        const C_MM_PER_NS = 299.792458;              // 光速 [mm/ns]
        const eeff = p.eeff ?? (p.er + 1) / 2;
        const v = C_MM_PER_NS / Math.sqrt(eeff);     // [mm/ns]
        return { ...p, eeff, velocity: v, cellMm: v * p.tickNs };
    }

    function parseValue(v) {    // "10k" → 10（kΩ）
        const m = /^([\d.]+)\s*([kKmMR]?)/.exec(v ?? '');
        if (!m) return NaN;
        const x = parseFloat(m[1]);
        return { k: x, K: x, M: x * 1000, m: x * 1e-6, R: x / 1000, '': x / 1000 }[m[2]];
    }

    const libName = (fp) => fp.lib.split(':')[1] ?? fp.lib;
    const isConnector = (fp) => /PinHeader|Conn/i.test(fp.lib);

    // 部品（抵抗・NMOS・スイッチ）を素子にする。padNode(fp, pad) でパッドが属するノード番号を返す
    // 返り値 = IC の一覧 [{ ref, model, pins: [{ num, role, bit, node, elem }] }]（role: 0 入力, 1 出力, 2 電源, 3 GND。elem = 素子の番号）
    function addComponents(pcb, nodes, elements, switches, padNode, opt) {
        const ics = [];
        // 隠れた部品（IC のパスコン）は最後にまとめて足す。部品の番号を、集中定数の回路（パスコンの無い回路）とそろえるため
        // （画面は、伝搬の回路の部品の番号で、集中定数の計算の結果も読む）
        const hiddenParts = [];
        const gndRef = nodes.findIndex(n => n.fixed === 0);     // IC の端子の電流の「相手側」にする 0 V の固定ノード
        for (const fp of pcb.footprints) {
            const pad = (n) => fp.pads.find(p => p.num === n && padNode(fp, p) !== undefined);
            const byFunc = (f) => fp.pads.find(p => p.func === f);
            const lib = libName(fp);
            if (lib.startsWith('R_')) {
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR,
                    from: padNode(fp, pad('1')), to: padNode(fp, pad('2')), gate: 0, r: parseValue(fp.value) });
            } else if (/2N7000/i.test(fp.value) || lib.startsWith('TO-92')) {
                const d = padNode(fp, byFunc('D')), g = padNode(fp, byFunc('G')), s = padNode(fp, byFunc('S'));
                nodes[g].c += opt.nmos.cGate;
                nodes[d].c += opt.nmos.cDrain;
                elements.push({ ref: fp.ref, type: TYPE.NMOS, from: d, to: s, gate: g,
                    vth: opt.nmos.vth + (opt.vthMismatch?.[fp.ref] ?? 0), k: opt.nmos.k });
            } else if (lib.startsWith('LED_')) {
                const a = padNode(fp, byFunc('A')), k = padNode(fp, byFunc('K'));
                const nvt = opt.led.n * 0.025852;                       // n·kT/q [V]
                nodes[a].c += opt.led.cj;
                elements.push({ ref: fp.ref, type: TYPE.DIODE, from: a, to: k, gate: 0,
                    is: opt.led.iRef / Math.exp(opt.led.vf / nvt), nvt });
            } else if (lib.startsWith('SW_')) {
                switches.push(fp.ref);
                elements.push({ ref: fp.ref, type: TYPE.SWITCH,
                    from: padNode(fp, pad('1')), to: padNode(fp, pad('2')),
                    gate: switches.length - 1, r: opt.switchOn });   // gate = 操作ビット番号
            } else if (IC_MODELS[fp.value]) {
                // IC: 端子 1 本 = 素子 1 つ（端子の接点 → 0 V の固定ノード）。端子どうしは IC の中身を通して 1 刻み遅れでつながる
                const model = IC_MODELS[fp.value], el = { ...opt[model.elec], ...(model.elecOver ?? {}) };
                const ic = { ref: fp.ref, model: fp.value, lut: model.lut, elec: el, pins: [],
                    kind: model.kind ?? 0, stateWords: model.stateWords ?? 0, param: model.halfNs ?? 0,
                    bulk: !!model.bulk, image: model.image ?? null, imageAt: model.imageAt ?? 0 };
                // role 4 = 入力と出力を兼ねる足（データバス）。bit = 出力のビット番号 | 入力のビット番号 << 8
                const role = (num) => num === model.vcc ? 2 : num === model.gnd ? 3 : model.bidir?.includes(num) ? 4 : model.inputs.includes(num) ? 0 : model.outputs.includes(num) ? 1 : -1;
                for (const num of [...new Set(fp.pads.map(p => p.num))]) {
                    const r = role(num);
                    if (r < 0) continue;
                    const node = padNode(fp, pad(num));
                    const pin = { num, role: r, bit: r === 0 ? model.inputs.indexOf(num) : r === 1 ? model.outputs.indexOf(num)
                        : r === 4 ? model.outputs.indexOf(num) | (model.inputs.indexOf(num) << 8) : 0, node, elem: -1 };
                    if (node !== undefined) {
                        if (r <= 1 || r === 4) nodes[node].c += r === 0 ? el.cIn : el.cOut;
                        if (r === 2 && el.cVcc && nodes[node].fixed === null) {     // 電源端子のパスコン（電源が固定の回路では要らない）
                            nodes.push({ name: `${fp.ref}~decap`, net: nodes[node].net, c: el.cVcc, fixed: null, hidden: true });
                            hiddenParts.push({ ref: fp.ref, pin: num, decap: true, type: TYPE.RESISTOR, from: node, to: nodes.length - 1, gate: 0, r: el.rEsr });
                        }
                        pin.elem = elements.length;
                        elements.push({ ref: fp.ref, pin: num, type: TYPE.PIN, from: node, to: gndRef, gate: 0 });
                    }
                    ic.pins.push(pin);
                }
                ics.push(ic);
            }
        }
        elements.push(...hiddenParts);
        return ics;
    }

    // 集中定数モード: 1 ネット = 1 ノード
    function buildCircuit(pcb, opt = DEFAULTS) {
        const nodeNames = [...new Set(pcb.footprints.flatMap(f => f.pads.map(p => p.net)).filter(Boolean))].sort();
        const nodeIndex = Object.fromEntries(nodeNames.map((n, i) => [n, i]));
        const nodes = nodeNames.map(name => ({
            name, net: name, c: opt.cStray,
            fixed: name === '/VDD' ? opt.vdd : (name === '/GND' ? 0 : null),
        }));
        const elements = [], switches = [];
        const padNode = (fp, p) => p ? nodeIndex[p.net] : undefined;
        const ics = addComponents(pcb, nodes, elements, switches, padNode, opt);
        const probe = { Q: nodeIndex['/Q'], QN: nodeIndex['/QN'] };
        return { model: 'lumped', nodes, elements, switches, ics, nodeIndex, padNode, probe, riseNs: 0 };
    }

    // 伝搬モード: 配線を 1 セルごとのノードに分け、セル間を配線素子（L と損失抵抗）でつなぐ
    function buildLineCircuit(pcb, opt = DEFAULTS) {
        const L = opt.line;
        const v = L.cellMm / L.tickNs;                 // 伝搬速度 [mm/ns]
        const lPerMm = L.z0 / v;                       // [µH/mm]
        const cPerMm = 1 / (L.z0 * v);                 // [pF/mm]
        const cMin = cPerMm * L.cellMm;                // 短すぎる区間でも安定に回るよう下限を付ける
        const lMin = lPerMm * L.cellMm * 0.5;
        const key = (x, y) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;

        const nodes = [], elements = [], switches = [];
        const vertexNode = new Map();                  // 配線の要所（パッド・分岐・端）→ ノード番号
        const padKeys = new Set(pcb.footprints.flatMap(f => f.pads.map(p => key(p.ax, p.ay))));
        const newNode = (net, x, y) => { nodes.push({ name: `${net}@${x.toFixed(2)},${y.toFixed(2)}`, net, x, y, c: 0, fixed: null }); return nodes.length - 1; };

        const nets = [...new Set(pcb.tracks.map(t => t.net))].sort();
        for (const net of nets) {
            // 配線のグラフ
            const verts = new Map();
            const vert = (x, y) => {
                const k = key(x, y);
                if (!verts.has(k)) verts.set(k, { k, x, y, edges: [] });
                return verts.get(k);
            };
            for (const t of pcb.tracks.filter(t => t.net === net)) {
                const a = vert(t.x0, t.y0), b = vert(t.x1, t.y1);
                a.edges.push({ to: b, t }); b.edges.push({ to: a, t });
            }
            // 要所 = パッド・分岐・端。面が変わる点（ビア）も要所にする（配線 1 本は 1 つの面に描くため）
            const isKey = (v) => v.edges.length !== 2 || padKeys.has(v.k) || v.edges[0].t.layer !== v.edges[1].t.layer;
            const nodeOf = (v) => {
                if (!vertexNode.has(v.k)) vertexNode.set(v.k, newNode(net, v.x, v.y));
                return vertexNode.get(v.k);
            };
            // 要所から要所までの折れ線（チェーン）を、1 セル以上の長さで等分する
            const done = new Set();
            for (const start of verts.values()) {
                if (!isKey(start)) continue;
                for (const first of start.edges) {
                    if (done.has(first.t)) continue;
                    const pts = [{ x: start.x, y: start.y }];
                    let prev = start, cur = first;
                    let layer = cur.t.layer;
                    for (;;) {
                        done.add(cur.t);
                        const v2 = cur.to;
                        pts.push({ x: v2.x, y: v2.y });
                        if (isKey(v2)) break;
                        const nxt = v2.edges.find(e => e.t !== cur.t);
                        prev = v2; cur = nxt;
                    }
                    const end = cur.to;
                    const cum = [0];
                    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
                    const total = cum[cum.length - 1];
                    // opt.chains: セルに分けず、接点（パッド・分岐・端）から接点までを 1 本の配線素子にする（配線の容量はノードに足さない）
                    const n = opt.chains ? 1 : Math.max(1, Math.floor(total / L.cellMm + 1e-9));
                    const h = total / n;
                    const at = (s) => {   // 弧長 s の位置
                        let i = 1;
                        while (i < cum.length - 1 && cum[i] < s) i++;
                        const f = (s - cum[i - 1]) / Math.max(1e-12, cum[i] - cum[i - 1]);
                        return { x: pts[i - 1].x + f * (pts[i].x - pts[i - 1].x), y: pts[i - 1].y + f * (pts[i].y - pts[i - 1].y) };
                    };
                    const sub = (s0, s1) => {   // 弧長 s0〜s1 の折れ線
                        const out = [at(s0)];
                        for (let i = 1; i < cum.length - 1; i++) if (cum[i] > s0 + 1e-9 && cum[i] < s1 - 1e-9) out.push(pts[i]);
                        out.push(at(s1));
                        return out;
                    };
                    let a = nodeOf(start);
                    for (let i = 1; i <= n; i++) {
                        let b;
                        if (i === n) b = nodeOf(end);
                        else { const p = at(i * h); b = newNode(net, p.x, p.y); }
                        if (!opt.chains) { nodes[a].c += cPerMm * h / 2; nodes[b].c += cPerMm * h / 2; }
                        elements.push({ ref: `${net}~${elements.length}`, type: TYPE.LINE, from: a, to: b, gate: 0,
                            l: Math.max(lPerMm * h, lMin), r: L.copperOhmMm / (first.t.w * L.copperMm) / 1000 * h, len: h, pts: sub((i - 1) * h, i * h), layer });
                        a = b;
                    }
                }
            }
        }
        if (!opt.chains) for (const n of nodes) n.c = Math.max(n.c, cMin);

        // 電源: コネクタの VDD / GND パッドを電圧固定にする
        // opt.groundPlane で GND のベタがある基板では、配線の無い GND のパッドも、ベタを表す 0 V の固定ノード 1 個につなぐ
        const plane = opt.groundPlane && (pcb.zones ?? []).some(z => z.net === '/GND');
        let planeNode;
        const padNode = (fp, p) => {
            if (!p) return undefined;
            const k = vertexNode.get(key(p.ax, p.ay));
            if (k !== undefined || !plane || p.net !== '/GND') return k;
            if (planeNode === undefined) { planeNode = newNode('/GND', p.ax, p.ay); nodes[planeNode].fixed = 0; nodes[planeNode].name = '/GND@plane'; }
            return planeNode;
        };
        // opt.supplyR [kΩ] を渡すと、VDD のパッドは固定にせず、電源の内部抵抗 supplyR を通して 5 V の隠れた固定ノードにつなぐ
        // （ベンチ電源・ケーブル・バルクコンデンサの抵抗の代わり）。パスコンの多い基板で、電源投入のときの LC の振動を止める
        const supplyParts = [];
        for (const fp of pcb.footprints.filter(isConnector)) {
            for (const p of fp.pads) {
                const k = padNode(fp, p);
                if (k === undefined) continue;
                if (p.net === '/VDD' && opt.supplyR) {
                    nodes.push({ name: `${fp.ref}~supply`, net: '/VDD', c: 0, fixed: opt.vdd, hidden: true });
                    supplyParts.push({ ref: `${fp.ref}~supply`, type: TYPE.RESISTOR, from: nodes.length - 1, to: k, gate: 0, r: opt.supplyR });
                } else if (p.net === '/VDD') nodes[k].fixed = opt.vdd;
                if (p.net === '/GND') nodes[k].fixed = 0;
            }
        }
        // opt.groundPlane: GND のベタ（塗りつぶし）がある基板では、GND のパッドをすべて 0 V の固定にする。
        // ベタは配線よりずっと太い帰り道なので、GND の細い配線 1 本を遅延線として扱うより実物に近い（ベタそのものの計算は未実装）
        if (plane) {
            for (const fp of pcb.footprints) for (const p of fp.pads) {
                const k = padNode(fp, p);
                if (k !== undefined && p.net === '/GND') nodes[k].fixed = 0;
            }
        }
        const ics = addComponents(pcb, nodes, elements, switches, padNode, opt);
        elements.push(...supplyParts);

        // 表示用の代表ノード: Q / QN はトランジスタのドレイン。無ければ IC の端子、それも無ければそのネットのどれかのパッド
        const drainOf = (net) => {
            for (const fp of pcb.footprints) for (const p of fp.pads) if (p.net === net && p.func === 'D') return padNode(fp, p);
            for (const fp of pcb.footprints) if (IC_MODELS[fp.value]) for (const p of fp.pads) if (p.net === net && padNode(fp, p) !== undefined) return padNode(fp, p);
            for (const fp of pcb.footprints) for (const p of fp.pads) if (p.net === net && padNode(fp, p) !== undefined) return padNode(fp, p);
        };
        const nodeIndex = {};
        nodes.forEach((n, k) => { nodeIndex[n.name] = k; });
        return { model: 'line', nodes, elements, switches, ics, nodeIndex, padNode, probeNet: (name) => drainOf(`/${name}`) ?? drainOf(name),       // KiCad の基板そのままのネット名（頭に / が無い）も引ける
           
            probe: { Q: drainOf('/Q'), QN: drainOf('/QN') }, riseNs: L.vddRiseNs,
            line: { v, lPerMm, cPerMm, z0: L.z0 } };
    }

    // 操作（スイッチを押している区間）を刻みごとのビット列にする。events: [{ sw, from, to }]（ns）
    function controlBits(circuit, events, ticks, dt) {
        const bits = new Uint32Array(ticks);
        for (const ev of events) {
            const b = circuit.switches.indexOf(ev.sw);
            if (b < 0) continue;
            for (let t = Math.max(0, Math.floor(ev.from / dt)); t < Math.min(ticks, Math.ceil(ev.to / dt)); t++) bits[t] |= 1 << b;
        }
        return bits;
    }

    // 電源の立ち上がり（固定ノードの電圧に掛ける係数）
    const riseScale = (t, dt, rise) => rise > 0 ? Math.min(1, (t + 1) * dt / rise) : 1;

    const BISECT = 24;
    const DIODE_XMAX = 50;      // 指数の上限。これを超えたら接線で直線に延ばす（f32 のあふれ防止）

    // 部品（配線以外）の from → to の電流 [mA]。vg は NMOS のゲート電圧、pressed はスイッチ
    function elementCurrent(e, va, vb, vg, pressed) {
        if (e.type === TYPE.RESISTOR) return (va - vb) / e.r;
        if (e.type === TYPE.SWITCH) return pressed ? (va - vb) / e.r : 0;
        if (e.type === TYPE.DIODE) {
            const x = (va - vb) / e.nvt;
            if (x > DIODE_XMAX) return e.is * Math.exp(DIODE_XMAX) * (1 + x - DIODE_XMAX);
            return e.is * (Math.exp(x) - 1);
        }
        // NMOS（ドレインとソースは電圧の高い側をドレインとして扱う）
        const sign = va >= vb ? 1 : -1;
        const vhi = Math.max(va, vb), vlo = Math.min(va, vb);
        const vov = vg - vlo - e.vth, vds = vhi - vlo;
        if (vov <= 0) return 0;
        return sign * (vds < vov ? e.k * (vov * vds - vds * vds / 2) : e.k / 2 * vov * vov);
    }

    // 履歴を何刻みごとに残すか。履歴が budget バイトに収まるよう間引く（間のパケットは合計して残す）
    function chooseStride(circuit, ticks, budgetBytes) {
        const per = (circuit.nodes.length + circuit.elements.length) * 4;
        return Math.max(1, Math.ceil(ticks * per / budgetBytes));
    }

    // ---------------------------------------------------------------- CPU 版（WGSL と同じ手順）
    // 1 刻みの手順
    //   1. 配線: 刻みの始めの電圧で電流を更新し、パケットを流して確定する（隣のセルとしかやり取りしない）
    //   2. 板寄せ: 配線以外の部品について、刻みの終わりの全ノード電圧を同時に求める（後退オイラー法）。
    //      ノードごとに「C·(V − V0) = 刻みの間に流れ込む電荷」を二分法で解き、全ノードを一斉に更新する
    //      （非線形ヤコビ法）。変化が tol 未満になるか maxSweeps 回で止める。ゲート電圧も反復の中で動く
    //   3. 求めた電圧で各部品のパケットを決め、まとめて電荷を確定する（電荷は反復の収束によらず厳密に保存）
    // 結果: v[r * N + n] = 記録 r の終わりのノード電圧、q[r * E + e] = 記録 r の間のパケットの合計 [pC]
    //       （記録 1 つ = stride 刻み）
    function runCpu(circuit, ticks, dt, bits, opt = {}) {
        const stride = opt.stride ?? 1;
        const tol = opt.tol ?? DEFAULTS.solver.tol, maxSweeps = opt.maxSweeps ?? DEFAULTS.solver.maxSweeps;
        const omega = opt.omega ?? DEFAULTS.solver.omega, stepTol = opt.stepTol ?? DEFAULTS.solver.stepTol;
        const nodes = circuit.nodes, elems = circuit.elements;
        const N = nodes.length, E = elems.length, R = Math.ceil(ticks / stride);
        const C = nodes.map(n => n.c);
        const charge = new Float64Array(N);
        const current = new Float64Array(E);          // 配線素子の電流 [mA]
        const acc = new Float64Array(E);              // 記録 1 つ分のパケットの合計
        const out = { v: new Float32Array(R * N), q: new Float32Array(R * E), records: R, stride, maxSweepsUsed: 0 };
        const lines = [], parts = [];
        elems.forEach((e, k) => (e.type === TYPE.LINE ? lines : parts).push(k));
        // ノードにつながる部品（+1 = 流入側 to、-1 = 流出側 from）
        const adj = nodes.map(() => []);
        for (const k of parts) { adj[elems[k].from].push([k, -1]); adj[elems[k].to].push([k, 1]); }
        const solveNodes = nodes.map((n, k) => k).filter(k => nodes[k].fixed === null && adj[k].length);
        let cur = new Float64Array(N), nxt = new Float64Array(N);
        const base = new Float64Array(N);
        for (let t = 0; t < ticks; t++) {
            const scale = riseScale(t, dt, circuit.riseNs);
            const volt = (k) => nodes[k].fixed === null ? charge[k] / C[k] : nodes[k].fixed * scale;
            const pressed = (e) => (bits[t] >> e.gate) & 1;
            // 1. 配線
            for (let k = 0; k < N; k++) base[k] = volt(k);
            for (const k of lines) {
                const e = elems[k];
                current[k] += dt / e.l * (base[e.from] - base[e.to] - e.r * current[k]);
                const d = current[k] * dt;
                charge[e.from] -= d; charge[e.to] += d; acc[k] += d;
            }
            // 2. 板寄せ
            for (let k = 0; k < N; k++) { base[k] = volt(k); cur[k] = base[k]; nxt[k] = base[k]; }
            let sweeps = 0;
            for (; sweeps < maxSweeps; ) {
                let resid = 0, step = 0;
                for (const n of solveNodes) {
                    const V = (m, vn) => m === n ? vn : cur[m];
                    const inflow = (vn) => {
                        let s = 0;
                        for (const [k, sg] of adj[n]) {
                            const e = elems[k];
                            s += sg * elementCurrent(e, V(e.from, vn), V(e.to, vn), e.type === TYPE.NMOS ? V(e.gate, vn) : 0, pressed(e));
                        }
                        return s;
                    };
                    resid = Math.max(resid, Math.abs(cur[n] - base[n] - inflow(cur[n]) * dt / C[n]));
                    let lo = base[n], hi = base[n];
                    for (const [k] of adj[n]) {
                        const e = elems[k], m = e.from === n ? e.to : e.from;
                        lo = Math.min(lo, cur[m]); hi = Math.max(hi, cur[m]);
                    }
                    // 二分法の後、両端の値から直線補間して仕上げる（はさみうち法。二分法の分解能の限界を消す）
                    const G = (v) => C[n] * (v - base[n]) - inflow(v) * dt;
                    let glo = G(lo), ghi = G(hi);
                    for (let it = 0; it < BISECT && hi > lo; it++) {
                        const mid = (lo + hi) / 2, g = G(mid);
                        if (g > 0) { hi = mid; ghi = g; } else { lo = mid; glo = g; }
                    }
                    const sol = ghi > glo ? lo - glo * (hi - lo) / (ghi - glo) : (lo + hi) / 2;
                    step = Math.max(step, Math.abs(sol - cur[n]));
                    nxt[n] = cur[n] + omega * (sol - cur[n]);
                }
                sweeps++;
                if (resid < tol || step < stepTol) break;       // 今の電圧 cur で確定する
                [cur, nxt] = [nxt, cur];      // 解かないノードは両面とも base のまま
            }
            out.maxSweepsUsed = Math.max(out.maxSweepsUsed, sweeps);
            // 3. 部品のパケットを確定
            for (const k of parts) {
                const e = elems[k];
                const d = elementCurrent(e, cur[e.from], cur[e.to], e.type === TYPE.NMOS ? cur[e.gate] : 0, pressed(e)) * dt;
                charge[e.from] -= d; charge[e.to] += d; acc[k] += d;
            }
            if ((t + 1) % stride === 0 || t + 1 === ticks) {
                const r = Math.floor(t / stride);
                for (let k = 0; k < N; k++) out.v[r * N + k] = volt(k);
                for (let k = 0; k < E; k++) { out.q[r * E + k] = acc[k]; acc[k] = 0; }
            }
        }
        return out;
    }

    // ---------------------------------------------------------------- WebGPU
    // 1 ワークグループ（256 スレッド）が、1 回の dispatch の中で多数の刻みをループする。
    // パスの区切りは storageBarrier（ワークグループ内の実行と storage メモリの同期）。
    // 板寄せの反復回数は、全スレッドの最大の変化量をワークグループ共有メモリの atomicMax で集めて決める。
    const WG = 256;
    const WGSL = /* wgsl */ `
struct Params {
    nodeCount: u32, elemCount: u32, ticks: u32, tickBase: u32,
    ticksThis: u32, dt: f32, riseNs: f32, stride: u32,
    maxSweeps: u32, tol: f32, records: u32, omega: f32,
    stepTol: f32, solveStart: u32, solveCount: u32, _p2: u32,
}

@group(0) @binding(0) var<uniform> P: Params;
// [0, N): ノードの電荷 [pC]、[N, 3N): 板寄せの仮の電圧（2 面を交互に使う）、[3N]: 反復回数の最大
@group(0) @binding(1) var<storage, read_write> charge: array<f32>;
@group(0) @binding(2) var<storage, read> nodeInfo: array<vec2<f32>>;    // (容量 [pF]、固定電圧。容量 0 なら固定ノード)
@group(0) @binding(3) var<storage, read> elem: array<vec4<u32>>;        // 2 個で 1 素子: (type, from, to, gate)、(param0..3 を f32 として)
// [0, E): その段のパケット [pC]、[E, 2E): 配線素子の電流 [mA]、[2E, 3E): 記録 1 つ分のパケットの合計
@group(0) @binding(4) var<storage, read_write> work: array<f32>;
// [0..N]: 各ノードの開始位置、以降: ±(素子番号+1)（+ は流入）、最後に板寄せで解くノード（部品がつながる浮いたノード）の一覧
@group(0) @binding(5) var<storage, read> adj: array<i32>;
@group(0) @binding(6) var<storage, read_write> hist: array<f32>;        // 電圧履歴 (records*N) → パケット履歴 (records*E)
@group(0) @binding(7) var<storage, read> ctrl: array<u32>;              // この dispatch の刻みごとのスイッチ操作ビット（先頭 = tickBase）

var<private> scale: f32;
var<workgroup> wgMax: atomic<u32>;
var<workgroup> wgStep: atomic<u32>;
var<workgroup> wgFlag: u32;

fn isFixed(n: u32) -> bool { return nodeInfo[n].x <= 0.0; }
fn voltage(n: u32) -> f32 {
    let info = nodeInfo[n];
    if (info.x <= 0.0) { return info.y * scale; }
    return charge[n] / info.x;
}
fn tv(face: u32, n: u32) -> f32 { return charge[P.nodeCount * (1u + face) + n]; }

// 部品（配線以外）の from → to の電流 [mA]
fn partCurrent(kind: u32, p: vec4<f32>, va: f32, vb: f32, vg: f32, pressed: bool) -> f32 {
    if (kind == 0u) { return (va - vb) / p.x; }                              // 抵抗
    if (kind == 2u) { return select(0.0, (va - vb) / p.x, pressed); }        // スイッチ
    if (kind == 4u) {                                                        // LED（p.x = 飽和電流、p.y = n·kT/q）
        let x = (va - vb) / p.y;
        if (x > ${DIODE_XMAX}.0) { return p.x * exp(${DIODE_XMAX}.0) * (1.0 + x - ${DIODE_XMAX}.0); }
        return p.x * (exp(x) - 1.0);
    }
    let sgn = select(-1.0, 1.0, va >= vb);                                   // NMOS
    let vhi = max(va, vb);
    let vlo = min(va, vb);
    let vov = vg - vlo - p.x;
    let vds = vhi - vlo;
    if (vov <= 0.0) { return 0.0; }
    if (vds < vov) { return sgn * p.y * (vov * vds - vds * vds * 0.5); }
    return sgn * p.y * 0.5 * vov * vov;
}

// 素子 e の電流。ノード n の電圧だけ vn に置き換え、ほかは仮の電圧 face 面を使う（n = 0xffffffff なら置き換えなし）
fn currentAt(e: u32, t: u32, face: u32, n: u32, vn: f32) -> f32 {
    let h = elem[2u * e];
    let p = bitcast<vec4<f32>>(elem[2u * e + 1u]);
    let va = select(tv(face, h.y), vn, h.y == n);
    let vb = select(tv(face, h.z), vn, h.z == n);
    var vg = 0.0;
    if (h.x == 1u) { vg = select(tv(face, h.w), vn, h.w == n); }
    let pressed = ((ctrl[t - P.tickBase] >> h.w) & 1u) == 1u;
    return partCurrent(h.x, p, va, vb, vg, pressed);
}

// ノード n の電圧を vn としたときに、部品を通って流れ込む電流 [mA]
fn inflowAt(n: u32, t: u32, face: u32, vn: f32) -> f32 {
    var inflow = 0.0;
    for (var k = u32(adj[n]); k < u32(adj[n + 1u]); k++) {
        let a = adj[k];
        let e = u32(abs(a) - 1);
        if (elem[2u * e].x == 3u) { continue; }
        let i = currentAt(e, t, face, n, vn);
        if (a > 0) { inflow += i; } else { inflow -= i; }
    }
    return inflow;
}

// 電荷のつり合いの残差を電圧に換算したもの
fn residual(n: u32, t: u32, face: u32) -> f32 {
    let c = nodeInfo[n].x;
    let v = tv(face, n);
    return v - charge[n] / c - inflowAt(n, t, face, v) * P.dt / c;
}

// 板寄せの 1 回分（速い版）: ノードにつながる部品の情報と隣の電圧を先に手元に集めてから解く。
// 二分法の 1 回ごとに storage を読み直すと、GPU のメモリの待ち時間で極端に遅くなるため。
// 返り値: (解, 残差 [V])。部品が MAXDEG 個を超えるノードは solveNode / residual（遅い版）を使う
const MAXDEG = 12u;
struct Term { kind: u32, roles: u32, pressed: u32, sgn: f32, p: vec4<f32>, va: f32, vb: f32, vg: f32, _p: f32 }

fn solveFast(n: u32, t: u32, face: u32) -> vec2<f32> {
    var terms: array<Term, MAXDEG>;
    var cnt = 0u;
    let c = nodeInfo[n].x;
    let v0 = charge[n] / c;
    let vn0 = tv(face, n);
    var lo = v0;
    var hi = v0;
    for (var k = u32(adj[n]); k < u32(adj[n + 1u]); k++) {
        let a = adj[k];
        let e = u32(abs(a) - 1);
        let h = elem[2u * e];
        if (h.x == 3u) { continue; }
        if (cnt == MAXDEG) { return vec2<f32>(solveNode(n, t, face), residual(n, t, face)); }
        var tm: Term;
        tm.kind = h.x;
        tm.p = bitcast<vec4<f32>>(elem[2u * e + 1u]);
        tm.va = tv(face, h.y);
        tm.vb = tv(face, h.z);
        tm.vg = 0.0;
        var roles = select(0u, 1u, h.y == n) | select(0u, 2u, h.z == n);
        if (h.x == 1u) { tm.vg = tv(face, h.w); roles |= select(0u, 4u, h.w == n); }
        tm.roles = roles;
        tm.pressed = (ctrl[t - P.tickBase] >> h.w) & 1u;
        tm.sgn = select(-1.0, 1.0, a > 0);
        terms[cnt] = tm;
        cnt++;
        let m = select(h.y, h.z, h.y == n);
        lo = min(lo, tv(face, m));
        hi = max(hi, tv(face, m));
    }
    // G(v) = C·(v − V0) − 流れ込む電荷
    var gs: array<f32, 3>;
    var vs = array<f32, 3>(vn0, lo, hi);
    for (var j = 0u; j < 3u; j++) {
        var inflow = 0.0;
        for (var i = 0u; i < cnt; i++) {
            let tm = terms[i];
            let va = select(tm.va, vs[j], (tm.roles & 1u) != 0u);
            let vb = select(tm.vb, vs[j], (tm.roles & 2u) != 0u);
            let vg = select(tm.vg, vs[j], (tm.roles & 4u) != 0u);
            inflow += tm.sgn * partCurrent(tm.kind, tm.p, va, vb, vg, tm.pressed == 1u);
        }
        gs[j] = c * (vs[j] - v0) - inflow * P.dt;
    }
    let resid = gs[0] / c;
    var glo = gs[1];
    var ghi = gs[2];
    for (var it = 0u; it < ${BISECT}u; it++) {
        if (hi <= lo) { break; }
        let mid = 0.5 * (lo + hi);
        var inflow = 0.0;
        for (var i = 0u; i < cnt; i++) {
            let tm = terms[i];
            let va = select(tm.va, mid, (tm.roles & 1u) != 0u);
            let vb = select(tm.vb, mid, (tm.roles & 2u) != 0u);
            let vg = select(tm.vg, mid, (tm.roles & 4u) != 0u);
            inflow += tm.sgn * partCurrent(tm.kind, tm.p, va, vb, vg, tm.pressed == 1u);
        }
        let g = c * (mid - v0) - inflow * P.dt;
        if (g > 0.0) { hi = mid; ghi = g; } else { lo = mid; glo = g; }
    }
    var sol = 0.5 * (lo + hi);
    if (ghi > glo) { sol = clamp(lo - glo * (hi - lo) / (ghi - glo), lo, hi); }
    return vec2<f32>(sol, resid);
}

// 板寄せの 1 回分（遅い版）: ノード n の刻みの終わりの電圧を二分法で解く
fn solveNode(n: u32, t: u32, face: u32) -> f32 {
    let c = nodeInfo[n].x;
    let v0 = charge[n] / c;
    var lo = v0;
    var hi = v0;
    for (var k = u32(adj[n]); k < u32(adj[n + 1u]); k++) {
        let e = u32(abs(adj[k]) - 1);
        let h = elem[2u * e];
        if (h.x == 3u) { continue; }
        let m = select(h.y, h.z, h.y == n);
        lo = min(lo, tv(face, m));
        hi = max(hi, tv(face, m));
    }
    // 二分法の後、両端の値から直線補間して仕上げる（はさみうち法。二分法の分解能の限界を消す）
    var glo = c * (lo - v0) - inflowAt(n, t, face, lo) * P.dt;
    var ghi = c * (hi - v0) - inflowAt(n, t, face, hi) * P.dt;
    for (var it = 0u; it < ${BISECT}u; it++) {
        if (hi <= lo) { break; }
        let mid = 0.5 * (lo + hi);
        let g = c * (mid - v0) - inflowAt(n, t, face, mid) * P.dt;
        if (g > 0.0) { hi = mid; ghi = g; } else { lo = mid; glo = g; }
    }
    if (ghi > glo) { return clamp(lo - glo * (hi - lo) / (ghi - glo), lo, hi); }
    return 0.5 * (lo + hi);
}

// work[0, E) の出入りを電荷に足す
fn commitNode(n: u32) {
    if (isFixed(n)) { return; }
    var sum = 0.0;
    for (var k = u32(adj[n]); k < u32(adj[n + 1u]); k++) {
        let a = adj[k];
        if (a > 0) { sum += work[u32(a - 1)]; } else { sum -= work[u32(-a - 1)]; }
    }
    charge[n] += sum;
}

@compute @workgroup_size(${WG})
fn run(@builtin(local_invocation_index) lid: u32) {
    let N = P.nodeCount;
    let E = P.elemCount;
    for (var k = 0u; k < P.ticksThis; k++) {
        let t = P.tickBase + k;
        scale = 1.0;
        if (P.riseNs > 0.0) { scale = min(1.0, f32(t + 1u) * P.dt / P.riseNs); }

        // 1. 配線（刻みの始めの電圧）
        for (var e = lid; e < E; e += ${WG}u) {
            let h = elem[2u * e];
            if (h.x == 3u) {
                let p = bitcast<vec4<f32>>(elem[2u * e + 1u]);
                let i = work[E + e] + P.dt / p.x * (voltage(h.y) - voltage(h.z) - p.y * work[E + e]);
                work[E + e] = i;
                work[e] = i * P.dt;
                work[2u * E + e] += i * P.dt;
            } else { work[e] = 0.0; }
        }
        storageBarrier();
        for (var n = lid; n < N; n += ${WG}u) { commitNode(n); }
        storageBarrier();

        // 2. 板寄せ（仮の電圧を 2 面で交互に更新）。解くのは部品がつながる浮いたノードだけ
        for (var n = lid; n < N; n += ${WG}u) {
            let v = voltage(n);
            charge[N + n] = v;
            charge[2u * N + n] = v;
        }
        storageBarrier();
        var face = 0u;
        var sweeps = 0u;
        loop {
            var resid = 0.0;
            var step = 0.0;
            for (var i = lid; i < P.solveCount; i += ${WG}u) {
                let n = u32(adj[P.solveStart + i]);
                var v = tv(face, n);
                let sr = solveFast(n, t, face);
                resid = max(resid, abs(sr.y));
                let d = sr.x - v;
                step = max(step, abs(d));
                v = v + P.omega * d;
                charge[N * (2u - face) + n] = v;
            }
            atomicMax(&wgMax, bitcast<u32>(resid));
            atomicMax(&wgStep, bitcast<u32>(step));
            storageBarrier();
            workgroupBarrier();
            if (lid == 0u) {
                // 収束したら 0、まだなら 1
                let done = bitcast<f32>(atomicLoad(&wgMax)) < P.tol || bitcast<f32>(atomicLoad(&wgStep)) < P.stepTol;
                wgFlag = select(1u, 0u, done);
                atomicStore(&wgMax, 0u);
                atomicStore(&wgStep, 0u);
            }
            let more = workgroupUniformLoad(&wgFlag);
            sweeps++;
            if (more == 0u) { break; }                  // 今の面 face で確定する
            face = 1u - face;
            if (sweeps >= P.maxSweeps) { break; }
        }
        if (lid == 0u) { charge[3u * N] = max(charge[3u * N], f32(sweeps)); }

        // 3. 部品のパケットを確定
        for (var e = lid; e < E; e += ${WG}u) {
            if (elem[2u * e].x != 3u) {
                let d = currentAt(e, t, face, 0xffffffffu, 0.0) * P.dt;
                work[e] = d;
                work[2u * E + e] += d;
            } else { work[e] = 0.0; }
        }
        storageBarrier();
        for (var n = lid; n < N; n += ${WG}u) { commitNode(n); }
        storageBarrier();

        // 記録
        if ((t + 1u) % P.stride == 0u || t + 1u == P.ticks) {
            let r = (t / P.stride) % P.records;   // 常時計算では履歴はリング（バッチ計算では剰余は効かない）
            for (var n = lid; n < N; n += ${WG}u) { hist[r * N + n] = voltage(n); }
            for (var e = lid; e < E; e += ${WG}u) { hist[P.records * N + r * E + e] = work[2u * E + e]; work[2u * E + e] = 0.0; }
            storageBarrier();
        }
    }
}
`;

    async function initGpu() {
        if (!global.navigator?.gpu) throw new Error('このブラウザは WebGPU に対応していません');
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw new Error('WebGPU のアダプターを取得できません');
        const device = await adapter.requestDevice({
            requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
                maxBufferSize: adapter.limits.maxBufferSize },
        });
        const module = device.createShaderModule({ code: WGSL });
        const info = await module.getCompilationInfo();
        const errs = info.messages.filter(m => m.type === 'error');
        if (errs.length) throw new Error('WGSL: ' + errs.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
        const layout = device.createBindGroupLayout({
            entries: [
                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
                ...[1, 2, 3, 4, 5, 6, 7].map(b => ({
                    binding: b, visibility: GPUShaderStage.COMPUTE,
                    buffer: { type: [2, 3, 5, 7].includes(b) ? 'read-only-storage' : 'storage' },
                })),
            ],
        });
        const pipeline = device.createComputePipeline({
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module, entryPoint: 'run' },
        });
        return { device, layout, pipeline, adapterInfo: adapter.info, limits: adapter.limits };
    }

    const MAX_CHUNK = 20000;    // 1 回の dispatch でまとめる刻みの上限（ctrl バッファの大きさ）

    // GPU 上に回路の状態（電荷・配線の電流・履歴）を作る。状態は VRAM に置いたままにして、
    // dispatch(t0, n, bits) で続きを進める。records = 履歴の記録数（リング）
    function gpuState(gpu, circuit, dt, records, opt = {}) {
        const { device } = gpu;
        const stride = opt.stride ?? 1;
        const tol = opt.tol ?? DEFAULTS.solver.tol, maxSweeps = opt.maxSweeps ?? DEFAULTS.solver.maxSweeps;
        const omega = opt.omega ?? DEFAULTS.solver.omega, stepTol = opt.stepTol ?? DEFAULTS.solver.stepTol;
        const N = circuit.nodes.length, E = circuit.elements.length, R = records;
        const histBytes = R * (N + E) * 4;
        if (histBytes > gpu.limits.maxStorageBufferBindingSize) {
            throw new Error(`履歴が大きすぎます（${(histBytes / 2 ** 20).toFixed(0)} MB > ${(gpu.limits.maxStorageBufferBindingSize / 2 ** 20).toFixed(0)} MB）。記録の間引き（stride）を大きくしてください`);
        }
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange()).set(data);
            b.unmap();
            return b;
        };
        const S = GPUBufferUsage.STORAGE;

        const nodeInfo = new Float32Array(N * 2);
        circuit.nodes.forEach((n, k) => { nodeInfo[2 * k] = n.fixed === null ? n.c : 0; nodeInfo[2 * k + 1] = n.fixed ?? 0; });

        const elem = new Uint32Array(E * 8);
        const elemF = new Float32Array(elem.buffer);
        circuit.elements.forEach((e, k) => {
            elem.set([e.type, e.from, e.to, e.gate], k * 8);
            elemF.set(e.type === TYPE.NMOS ? [e.vth, e.k, 0, 0] : e.type === TYPE.LINE ? [e.l, e.r, 0, 0]
                : e.type === TYPE.DIODE ? [e.is, e.nvt, 0, 0] : [e.r, 0, 0, 0], k * 8 + 4);
        });

        const lists = circuit.nodes.map(() => []);
        circuit.elements.forEach((e, k) => { lists[e.from].push(-(k + 1)); lists[e.to].push(k + 1); });
        const solve = circuit.nodes.map((n, k) => k).filter(k => circuit.nodes[k].fixed === null
            && lists[k].some(a => circuit.elements[Math.abs(a) - 1].type !== TYPE.LINE));
        const adj = new Int32Array(N + 1 + E * 2 + solve.length);
        let pos = N + 1;
        lists.forEach((l, k) => { adj[k] = pos; adj.set(l, pos); pos += l.length; });
        adj[N] = pos;
        adj.set(solve, pos);

        const paramBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const histBuf = device.createBuffer({ size: histBytes, usage: S | GPUBufferUsage.COPY_SRC });
        const chargeBuf = buf(new Float32Array(3 * N + 1), S | GPUBufferUsage.COPY_SRC);
        const ctrlBuf = device.createBuffer({ size: MAX_CHUNK * 4, usage: S | GPUBufferUsage.COPY_DST });
        const buffers = [paramBuf, chargeBuf, buf(nodeInfo, S), buf(elem, S),
            buf(new Float32Array(3 * E), S), buf(adj, S), histBuf, ctrlBuf];
        const bindGroup = device.createBindGroup({
            layout: gpu.layout,
            entries: buffers.map((b, i) => ({ binding: i, resource: { buffer: b } })),
        });
        const params = new ArrayBuffer(64);
        const pu = new Uint32Array(params), pf = new Float32Array(params);

        // 刻み t0 から n 刻み進める（n <= MAX_CHUNK）。bits は n 個のスイッチ操作ビット。totalTicks は最後の記録を出す刻み
        function dispatch(t0, n, bits, totalTicks = 0xffffffff) {
            pu[0] = N; pu[1] = E; pu[2] = totalTicks; pu[3] = t0; pu[4] = n;
            pf[5] = dt; pf[6] = circuit.riseNs; pu[7] = stride; pu[8] = maxSweeps; pf[9] = tol; pu[10] = R; pf[11] = omega; pf[12] = stepTol; pu[13] = pos; pu[14] = solve.length;
            device.queue.writeBuffer(paramBuf, 0, params);
            device.queue.writeBuffer(ctrlBuf, 0, bits, 0, n);
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(gpu.pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(1);
            pass.end();
            device.queue.submit([enc.finish()]);
        }

        // 履歴の記録 r0 から count 個（リング上で連続している範囲）と、反復回数の最大を読み戻す
        async function read(r0, count) {
            const vb = count * N * 4, qb = count * E * 4;
            const rd = device.createBuffer({ size: vb + qb + 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(histBuf, r0 * N * 4, rd, 0, vb);
            enc.copyBufferToBuffer(histBuf, (R * N + r0 * E) * 4, rd, vb, qb);
            enc.copyBufferToBuffer(chargeBuf, 3 * N * 4, rd, vb + qb, 4);
            device.queue.submit([enc.finish()]);
            await rd.mapAsync(GPUMapMode.READ);
            const all = new Float32Array(rd.getMappedRange().slice(0));
            rd.unmap();
            rd.destroy();
            return { v: all.subarray(0, count * N), q: all.subarray(count * N, count * (N + E)), maxSweepsUsed: all[count * (N + E)] };
        }

        const destroy = () => buffers.forEach(b => b.destroy());
        return { N, E, R, stride, dispatch, read, destroy };
    }

    // バッチ計算: ticks 刻みを全部回して、全記録を返す（試験・照合用）
    async function runGpu(gpu, circuit, ticks, dt, bits, opt = {}) {
        const { device } = gpu;
        const stride = opt.stride ?? 1;
        const R = Math.ceil(ticks / stride);
        const st = gpuState(gpu, circuit, dt, R, opt);

        // 刻みをまとめて 1 回の dispatch で回す。板寄せの反復回数は刻みによって大きく変わるので、
        // 1 回の処理時間を測って targetMs 前後になるようにまとめる数を調整する
        // （Windows は 1 回の GPU 処理が約 2 秒を超えるとデバイスを落とす）
        const targetMs = opt.targetMs ?? 100;
        let chunk = opt.chunk ?? 32;
        // スイッチの状態が変わる刻みでは反復回数が急に何十倍にもなるので、まとめる区切りをそこに合わせ、
        // 変わった直後は少ない数からまとめ直す（前の区間の速さのまま大きくまとめるとデバイスが落ちる）
        const edges = [];
        for (let t = 1; t < ticks; t++) if (bits[t] !== bits[t - 1]) edges.push(t);
        let ei = 0;
        for (let t0 = 0, n = 0; t0 < ticks; t0 += n) {
            while (ei < edges.length && edges[ei] <= t0) {
                if (edges[ei] === t0 && !opt.chunk) chunk = Math.min(chunk, 8);
                ei++;
            }
            n = Math.min(chunk, MAX_CHUNK, ticks - t0, (edges[ei] ?? ticks) - t0);
            const ts = performance.now();
            st.dispatch(t0, n, bits.subarray(t0, t0 + n), ticks);
            if (opt.chunk) continue;                       // まとめる数を固定する指定なら待たない
            await device.queue.onSubmittedWorkDone();
            const ms = Math.max(0.5, performance.now() - ts);
            opt.onProgress?.((t0 + n) / ticks);
            chunk = Math.max(1, Math.min(MAX_CHUNK, Math.round(n * Math.min(4, targetMs / ms))));
        }
        const r = await st.read(0, R);
        st.destroy();
        return { ...r, records: R, stride };
    }

    // 常時計算: 回路の状態を VRAM に置いたまま、呼ばれるたびに続きを進める。
    // CPU から渡すのはスイッチの押下状態だけ、読み戻すのは最後の刻みの記録（電圧とパケット）だけ。
    // 1 回の advance は budgetMs 前後で終わる刻み数に抑える（それより多く頼まれたら残りは次回に回す）
    function createGpuLive(gpu, circuit, dt, opt = {}) {
        const RING = 64;
        const st = gpuState(gpu, circuit, dt, RING, { ...opt, stride: 1 });
        const budgetMs = opt.budgetMs ?? 30;
        const ctrl = new Uint32Array(MAX_CHUNK);
        let tick = 0, cap = 8, lastBits = 0;
        return {
            get tick() { return tick; },
            // n 刻み進めたいが、実際に進めた刻み数と最後の刻みの記録を返す
            async advance(n, bits) {
                if (bits !== lastBits) cap = Math.min(cap, 8);   // スイッチが変わった直後は反復が増えるので少なく
                lastBits = bits;
                n = Math.max(1, Math.min(n, cap, MAX_CHUNK));
                ctrl.fill(bits, 0, n);
                const ts = performance.now();
                st.dispatch(tick, n, ctrl);
                tick += n;
                const r = await st.read((tick - 1) % RING, 1);
                const ms = Math.max(0.5, performance.now() - ts);
                cap = Math.max(1, Math.min(MAX_CHUNK, Math.round(n * Math.min(2, budgetMs / ms))));
                return { ticks: n, tick, v: r.v, q: r.q, maxSweepsUsed: r.maxSweepsUsed };
            },
            destroy: st.destroy,
        };
    }

    // 2 つの結果の最大差（電圧 [V]、パケット [pC]）
    function compare(a, b) {
        let dv = 0, dq = 0;
        for (let i = 0; i < a.v.length; i++) dv = Math.max(dv, Math.abs(a.v[i] - b.v[i]));
        for (let i = 0; i < a.q.length; i++) dq = Math.max(dq, Math.abs(a.q[i] - b.q[i]));
        return { dv, dq };
    }

    const api = { TYPE, DEFAULTS, IC_MODELS, IC_KIND, Z80_OP, Z80_PROGRAMS, romImage, z80Disasm, lineParams, parseValue, buildCircuit, buildLineCircuit, controlBits, chooseStride,
        runCpu, initGpu, runGpu, createGpuLive, compare, WGSL,
        // Web Worker で同じコードを動かすためのソース（file:// では Worker 用のファイルを読めないので Blob にする）
        source: `(${packetSimFactory.toString()})(self);` };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else global.PacketSim = api;
})(typeof window !== 'undefined' ? window : globalThis);
