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

    // 個別部品のデータ（sim/parts_db.js）と、74 / 4000 の表と状態機械（sim/logic_db.js）。先に読み込んでおく
    const PARTS = global.SimParts ?? (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? (require('./parts_db.js'), globalThis.SimParts) : null);
    const LOGIC = global.SimLogic ?? (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? (require('./logic_db.js'), globalThis.SimLogic) : null);

    // PIN = IC の端子（新エンジンだけが扱う）。6〜9 はアナログの素子（新エンジンの集中定数の版だけが扱う。式は sim/engine.js の TYPE の説明）
    const TYPE = { RESISTOR: 0, NMOS: 1, SWITCH: 2, LINE: 3, DIODE: 4, PIN: 5, CAP: 6, VSRC: 7, OPGM: 8, OPOUT: 9, BJT: 10, PMOS: 11, CONTACT: 12 };

    // IC のモデル。中身は真理値表（LUT）と伝搬遅延だけ。端子ごとに簡単なアナログ特性を持つ（sim/engine.js の「IC」の説明）。
    //   inputs / outputs = パッド番号の並び。LUT の番地 = 入力のビット列（inputs の順に bit 0, 1, ...）、値 = 出力のビット列（outputs の順）
    //   elec = 端子の電気的特性（DEFAULTS のどれを使うか）
    const lutOf = (nIn, fn) => Uint32Array.from({ length: 1 << nIn }, (_, x) => fn(x));
    // 1 ゲートの IC（74LVC1G 系。足の番号は実物の SOT-23-5 と同じ: 1 = A、2 = B、3 = GND、4 = Y、5 = VCC。1 入力のものは 1 が空き、2 = A）
    // label = 画面で本体に出す名前。基板では 5 ピン一列のスルーホール（gen_pcb.py の GATE5）で代用する
    const gate2 = (label, fn) => ({ label, vcc: '5', gnd: '3', elec: 'cmosLVC', inputs: ['1', '2'], outputs: ['4'], lut: lutOf(2, (x) => fn(x & 1, x >> 1) & 1) });
    const gate1 = (label, fn) => ({ label, vcc: '5', gnd: '3', elec: 'cmosLVC', inputs: ['2'], outputs: ['4'], lut: lutOf(1, (x) => fn(x) & 1) });
    // IC の種類（sim/engine.js のシェーダーと同じ番号）
    const IC_KIND = { LUT: 0, LATCH: 1, ROM: 2, RAM: 3, OSC: 4, Z80: 5, FIFO: 6, SD: 7, XCV: 8, CF: 9, BUSM: 10, I88: 11, RAML: 12, POR: 13, AVR: 14, SEQ: 15, TMR: 16, COMP: 17, RELAY: 18 };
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
    // ATmega328P の命令と周辺は sim/avr.js にある
    const AVRDEF = global.SimAvr ?? (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? (require('./avr.js'), globalThis.SimAvr) : null);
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
        // 74HC74: D フリップフロップ × 2（/CLR と /PRE は非同期）。lut[0] = 3（sim/engine.js の icLatch）。高速版（sim/proc.js）は未対応
        '74HC74': {
            label: '74HC74', kind: IC_KIND.LATCH, vcc: '14', gnd: '7', elec: 'cmosHC', stateWords: 2,
            inputs: ['2', '3', '1', '4', '12', '11', '13', '10'], outputs: ['5', '6', '9', '8'],
            lut: Uint32Array.of(3),
        },
        // 74LS161: 4 ビットの同期カウンター（/CLR は非同期、/LOAD は同期）。lut[0] = 4。高速版は未対応
        '74LS161': {
            label: '74LS161', kind: IC_KIND.LATCH, vcc: '16', gnd: '8', elec: 'ttlLS', stateWords: 2,
            inputs: ['3', '4', '5', '6', '2', '1', '9', '7', '10'], outputs: ['14', '13', '12', '11', '15'],
            lut: Uint32Array.of(4),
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
        // ATmega328P（DIP28）。命令と周辺は sim/avr.js。クロック（16 MHz）は中で数える（水晶の足は回路に載せない）
        //   入力 bit 0〜7 = PB0〜PB7、8〜14 = PC0〜PC6（PC6 = /RESET）、16〜23 = PD0〜PD7。出力も同じ並び（/RESET の足は入力だけ）。lut = 解読した命令 + 元の機械語（SimAvr.flash）
        'ATMEGA328P-PU': {
            label: 'ATmega328P', part: 'ATmega328P-PU', kind: IC_KIND.AVR, vcc: '7', gnd: '8', elec: 'cmosHC', elecOver: { tpd: 10, slew: 5, rHigh: 0.03, rLow: 0.025, cVcc: 0 }, stateWords: AVRDEF?.WORDS ?? 64, bulk: false,
            inputs: ['14', '15', '16', '17', '18', '19', null, null, '23', '24', '25', '26', '27', '28', '1', null, '2', '3', '4', '5', '6', '11', '12', '13'],
            outputs: ['14', '15', '16', '17', '18', '19', null, null, '23', '24', '25', '26', '27', '28', null, null, '2', '3', '4', '5', '6', '11', '12', '13'],
            bidir: ['14', '15', '16', '17', '18', '19', '23', '24', '25', '26', '27', '28', '2', '3', '4', '5', '6', '11', '12', '13'],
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

    // ---------------------------------------------------------------- 74 ロジック（表の IC）
    // 機能ごとに 1 回だけ足の並びと働きを書き、HC・HCT・LS の 3 系列を作る（すでにあるキーは書き換えない）。
    // groups = [[入力の足の並び, 出力の足], ...]（入力は groups の順に bit 0 から並ぶ）。働き f(入力のビットの配列) → 0 / 1
    const ALL = (v) => (v.every(b => b) ? 1 : 0), ANY = (v) => (v.some(b => b) ? 1 : 0);
    const F74 = { AND: ALL, NAND: (v) => 1 - ALL(v), OR: ANY, NOR: (v) => 1 - ANY(v), XOR: (v) => v[0] ^ v[1], NOT: (v) => 1 - v[0], BUF: (v) => v[0] };
    const P74 = {
        QUAD: [[['1', '2'], '3'], [['4', '5'], '6'], [['9', '10'], '8'], [['12', '13'], '11']],
        NOR02: [[['2', '3'], '1'], [['5', '6'], '4'], [['8', '9'], '10'], [['11', '12'], '13']],
        HEX: [['1', '2'], ['3', '4'], ['5', '6'], ['9', '8'], ['11', '10'], ['13', '12']].map(([a, y]) => [[a], y]),
        TRI3: [[['1', '2', '13'], '12'], [['3', '4', '5'], '6'], [['9', '10', '11'], '8']],
        DUAL4: [[['1', '2', '4', '5'], '6'], [['9', '10', '12', '13'], '8']],
        OCT8: [[['1', '2', '3', '4', '5', '6', '11', '12'], '8']],
    };
    const gates74 = (groups, f) => {
        const inputs = groups.flatMap(g => g[0]), outputs = groups.map(g => g[1]);
        return { vcc: '14', gnd: '7', inputs, outputs, lut: lutOf(inputs.length, (x) => {
            let o = 0, b = 0;
            groups.forEach(([ins], k) => { o |= f(ins.map((_, i) => (x >> (b + i)) & 1)) << k; b += ins.length; });
            return o;
        }) };
    };
    const bitsOf = (x, at, n) => (x >> at) & ((1 << n) - 1);
    const LOGIC74 = {
        '00': gates74(P74.QUAD, F74.NAND), '02': gates74(P74.NOR02, F74.NOR), '04': gates74(P74.HEX, F74.NOT), '08': gates74(P74.QUAD, F74.AND),
        '10': gates74(P74.TRI3, F74.NAND), '11': gates74(P74.TRI3, F74.AND), '20': gates74(P74.DUAL4, F74.NAND), '21': gates74(P74.DUAL4, F74.AND),
        '27': gates74(P74.TRI3, F74.NOR), '30': gates74(P74.OCT8, F74.NAND), '32': gates74(P74.QUAD, F74.OR), '86': gates74(P74.QUAD, F74.XOR),
        // シュミットトリガ（14、132）: 不感帯を広げて、しきい値の上下の幅（ヒステリシス）の代わりにする
        '14': { ...gates74(P74.HEX, F74.NOT), schmitt: true }, '132': { ...gates74(P74.QUAD, F74.NAND), schmitt: true },
        // 138: 3 → 8 のデコーダー（入力 bit 0〜2 = A B C、3 = /G2A、4 = /G2B、5 = G1）
        '138': { vcc: '16', gnd: '8', inputs: ['1', '2', '3', '4', '5', '6'], outputs: ['15', '14', '13', '12', '11', '10', '9', '7'],
            lut: lutOf(6, (x) => ((x >> 3) === 4 ? ~(1 << (x & 7)) & 255 : 255)) },
        // 139: 2 → 4 のデコーダー × 2（入力 = 1A 1B 1/G 2A 2B 2/G。出力 = 1Y0〜1Y3、2Y0〜2Y3）
        '139': { vcc: '16', gnd: '8', inputs: ['2', '3', '1', '14', '13', '15'], outputs: ['4', '5', '6', '7', '12', '11', '10', '9'],
            lut: lutOf(6, (x) => [0, 1].reduce((o, h) => { const s = bitsOf(x, 3 * h, 3); return o | ((s & 4 ? 15 : ~(1 << (s & 3)) & 15) << (4 * h)); }, 0)) },
        // 151: 8 → 1 のセレクター（入力 = D0〜D7、A B C、/G。出力 = Y、W（Y の反転））
        '151': { vcc: '16', gnd: '8', inputs: ['4', '3', '2', '1', '15', '14', '13', '12', '11', '10', '9', '7'], outputs: ['5', '6'],
            lut: lutOf(12, (x) => { const y = x & 2048 ? 0 : (x >> bitsOf(x, 8, 3)) & 1; return y | ((1 - y) << 1); }) },
        // 153: 4 → 1 のセレクター × 2（入力 = 1C0〜1C3、2C0〜2C3、A B、1/G 2/G。出力 = 1Y 2Y）
        '153': { vcc: '16', gnd: '8', inputs: ['6', '5', '4', '3', '10', '11', '12', '13', '14', '2', '1', '15'], outputs: ['7', '9'],
            lut: lutOf(12, (x) => { const s = bitsOf(x, 8, 2); return [0, 1].reduce((o, h) => o | ((x >> (10 + h)) & 1 ? 0 : ((x >> (4 * h + s)) & 1) << h), 0); }) },
        // 157 / 158: 2 → 1 のセレクター × 4（入力 = 1A〜4A、1B〜4B、S、/G。出力 = 1Y〜4Y。158 は反転して出す）
        '157': { vcc: '16', gnd: '8', inputs: ['2', '5', '11', '14', '3', '6', '10', '13', '1', '15'], outputs: ['4', '7', '9', '12'],
            lut: lutOf(10, (x) => (x & 512 ? 0 : bitsOf(x, x & 256 ? 4 : 0, 4))) },
        '158': { vcc: '16', gnd: '8', inputs: ['2', '5', '11', '14', '3', '6', '10', '13', '1', '15'], outputs: ['4', '7', '9', '12'],
            lut: lutOf(10, (x) => (x & 512 ? 15 : ~bitsOf(x, x & 256 ? 4 : 0, 4) & 15)) },
        // 283: 4 ビットの全加算器（入力 = A1〜A4、B1〜B4、C0。出力 = Σ1〜Σ4、C4）
        '283': { vcc: '16', gnd: '8', inputs: ['5', '3', '14', '12', '6', '2', '15', '11', '7'], outputs: ['4', '1', '13', '10', '9'],
            lut: lutOf(9, (x) => bitsOf(x, 0, 4) + bitsOf(x, 4, 4) + ((x >> 8) & 1)) },
    };
    // 状態を持つもの、出力を切れるもの、オープンコレクタなど（sim/logic_db.js）
    const fromDb = (d) => ({ vcc: d.vcc, gnd: d.gnd, inputs: d.inputs, outputs: d.outputs, lut: d.lut, ...(d.seq ? { kind: IC_KIND.SEQ, variant: d.variant, stateWords: 3 } : {}),
        ...(d.oc ? { oc: true } : {}), ...(d.schmitt ? { schmitt: true } : {}), ...(d.contacts ? { contacts: d.contacts, swOhm: d.swOhm } : {}), ...(d.over ? { over: d.over } : {}) });
    for (const [n, d] of Object.entries(LOGIC?.T74 ?? {})) LOGIC74[n] ??= fromDb(d);
    // 系列の足の特性。代表の型番は東芝（TC74HC / TC74HCT）。東芝は LS の TTL を作っていないので、LS は TI の型番
    const FAMILY74 = {
        HC: { elec: 'cmosHC', part: (n) => `TC74HC${n}AP` },
        HCT: { elec: 'cmosHC', over: { vth: 1.4, hyst: 0.2 }, part: (n) => `TC74HCT${n}AP` },
        LS: { elec: 'ttlLS', part: (n) => `SN74LS${n}N` },
    };
    for (const [n, def] of Object.entries(LOGIC74)) for (const [fam, F] of Object.entries(FAMILY74)) {
        const key = `74${fam}${n}`;
        const { schmitt, over: own, ...rest } = def;
        const over = { ...(F.over ?? {}), ...(own ?? {}), ...(schmitt ? { hyst: fam === 'LS' ? 0.4 : 0.45 } : {}) };
        if (IC_MODELS[key]) { IC_MODELS[key].part ??= F.part(n); continue; }
        IC_MODELS[key] = { label: key, ...rest, elec: F.elec, ...(Object.keys(over).length ? { elecOver: over } : {}), part: F.part(n) };
    }
    // 代表の型番が無いもの（状態を持つ 74 など）にも付ける
    for (const [k, M] of Object.entries(IC_MODELS)) {
        const m = /^74(HCT?|LS|AHC)(\d+)$/.exec(k);
        if (m && !M.part) M.part = m[1] === 'LS' ? `SN74LS${m[2]}N` : m[1] === 'AHC' ? `TC74VHC${m[2]}F` : `TC74${m[1]}${m[2]}AP`;
    }
    IC_MODELS.Z80.part = 'TMPZ84C00AP';
    // 4000 シリーズ（CMOS、3〜18 V。しきい値は電源の半分。5 V では出力が弱く、LED は数 mA しか光らない）
    for (const [n, d] of Object.entries(LOGIC?.T40 ?? {})) {
        const { schmitt, over, ...rest } = fromDb(d);
        IC_MODELS[n] ??= { label: n, ...rest, elec: 'cmos4000', elecOver: { ...(over ?? {}), ...(schmitt ? { hyst: 0.6 } : {}) }, part: `TC${n}BP` };
    }
    // 555 / 556（inputs = TRIG、THR、/RESET、CTRL を 1 個ぶんずつ。outputs = OUT、DIS）。CTRL の分圧の抵抗 3 本（rDiv [kΩ]）は、本物の抵抗として回路に入れる
    const timer = (label, units, vcc, gnd, elec, rDiv) => ({ label, kind: IC_KIND.TMR, vcc, gnd, elec, inputs: units.flatMap(u => u.slice(0, 4)), outputs: units.flatMap(u => u.slice(4)), units, rDiv, lut: Uint32Array.of(units.length), stateWords: 1 });
    const T555 = [['2', '6', '4', '5', '3', '7']], T556 = [['6', '2', '4', '3', '5', '1'], ['8', '12', '10', '11', '9', '13']];
    Object.assign(IC_MODELS, {
        NE555: timer('NE555', T555, '8', '1', 'bip555', 5), LMC555: timer('LMC555', T555, '8', '1', 'cmos555', 100),
        NE556: timer('NE556', T556, '14', '7', 'bip555', 5), ICM7556: timer('ICM7556', T556, '14', '7', 'cmos555', 100),
        // コンパレーター（出力は引き込むだけ）。inputs = +、− を 1 回路ぶんずつ
        LM393: { label: 'LM393', kind: IC_KIND.COMP, vcc: '8', gnd: '4', elec: 'comp', oc: true, inputs: ['3', '2', '5', '6'], outputs: ['1', '7'], lut: Uint32Array.of(2), stateWords: 1 },
        LM339: { label: 'LM339', kind: IC_KIND.COMP, vcc: '3', gnd: '12', elec: 'comp', oc: true, inputs: ['5', '4', '7', '6', '9', '8', '11', '10'], outputs: ['2', '1', '14', '13'], lut: Uint32Array.of(4), stateWords: 1 },
        LM311: { label: 'LM311', kind: IC_KIND.COMP, vcc: '8', gnd: '4', elec: 'comp', oc: true, inputs: ['2', '3'], outputs: ['7'], lut: Uint32Array.of(1), stateWords: 1 },
        // ダーリントンのアレイ（電源の足は無い。入力が約 1.4 V を超えると、出力を引き込む）
        ULN2003: { label: 'ULN2003', vcc: '-', gnd: '8', elec: 'uln', oc: true, inputs: ['1', '2', '3', '4', '5', '6', '7'], outputs: ['16', '15', '14', '13', '12', '11', '10'], lut: lutOf(7, (x) => ~x & 127) },
        ULN2803: { label: 'ULN2803', vcc: '-', gnd: '9', elec: 'uln', oc: true, inputs: ['1', '2', '3', '4', '5', '6', '7', '8'], outputs: ['18', '17', '16', '15', '14', '13', '12', '11'], lut: lutOf(8, (x) => ~x & 255) },
    });

    // ---------------------------------------------------------------- オペアンプ（アナログ。真理値表ではなく、素子の組で表す）
    // 1 回路 = 隠れた接点 1 つ（位相補償の容量 cc）+ 入力段（gm、頭打ちの電流）+ 出力段（電源の内側に収め、出力抵抗で引く）+ 中の接点を電源の外へ出さないダイオード 2 本。
    // データシートの値から: gm = 2π·GBW·cc、頭打ちの電流 = スルーレート·cc、Ro = 利得 ÷ gm。入力の電流、入力の電圧の範囲、雑音、消費電流は入れていない
    const DUAL8 = [{ inP: '3', inN: '2', out: '1' }, { inP: '5', inN: '6', out: '7' }];
    const QUAD14 = [{ inP: '3', inN: '2', out: '1' }, { inP: '5', inN: '6', out: '7' }, { inP: '10', inN: '9', out: '8' }, { inP: '12', inN: '13', out: '14' }];
    const opamp = (label, part, units, vcc, gnd, op) => ({ label, part, analog: 'opamp', vcc, gnd, units, op: { cc: 10, ...op } });
    const OPAMPS = {
        // a0 = 直流の利得、gbw [Hz]、sr [V/µs]、dHi / dLo = 出力が電源から離れる電圧 [V]（軽い負荷）、rout [Ω]
        'TA75558P': opamp('4558', 'TA75558P', DUAL8, '8', '4', { a0: 1e5, gbw: 3e6, sr: 1, dHi: 1.5, dLo: 1.5, rout: 75 }),
        'TA75072P': opamp('TL072', 'TA75072P', DUAL8, '8', '4', { a0: 2e5, gbw: 3e6, sr: 13, dHi: 1.5, dLo: 1.5, rout: 100 }),
        'TA75358P': opamp('LM358', 'TA75358P', DUAL8, '8', '4', { a0: 1e5, gbw: 0.7e6, sr: 0.3, dHi: 1.5, dLo: 0.02, rout: 100 }),
        'LMV358': opamp('LMV358', 'LMV358', DUAL8, '8', '4', { a0: 1e5, gbw: 1e6, sr: 1, dHi: 0.02, dLo: 0.02, rout: 60 }),       // 電源いっぱいまで振れる（Uno の 13 番の LED のバッファ）
        'NE5532P': opamp('NE5532', 'NE5532P', DUAL8, '8', '4', { a0: 1e5, gbw: 10e6, sr: 9, dHi: 1.2, dLo: 1.2, rout: 30 }),
        'TA75902P': opamp('LM324', 'TA75902P', QUAD14, '4', '11', { a0: 1e5, gbw: 0.7e6, sr: 0.3, dHi: 1.5, dLo: 0.02, rout: 100 }),
        'TA75074P': opamp('TL074', 'TA75074P', QUAD14, '4', '11', { a0: 2e5, gbw: 3e6, sr: 13, dHi: 1.5, dLo: 1.5, rout: 100 }),
    };
    Object.assign(IC_MODELS, OPAMPS);
    // ダイオード（値で選ぶ。フットプリントの名前が D_ のもの。1 = カソード、2 = アノード）。is [mA]、n = 理想係数、cj [pF]
    const DIODES = {
        '1S1588': { label: '1S1588', is: 3.3e-6, n: 1.9, cj: 4 },         // 小信号のシリコン（1N4148 と同等。代表は東芝）
        '1N4001': { label: '1N4001', is: 5e-6, n: 1.9, cj: 15 },          // 整流用（逆接続の保護など）
        '1N60': { label: '1N60', is: 6e-4, n: 1.3, cj: 1 },               // ゲルマニウム（順方向 1 mA で約 0.25 V）
    };

    // ---------------------------------------------------------------- 互換品の別名
    // 基板の部品の値（型番）から、モデルを引く。製造元の頭字（TC、SN、MC、CD、HD など）とパッケージの末尾（AP、N、E など）は見ない。
    // 74 の系列は、同じ系列のモデルが無ければ近い系列の足の特性で代える（速い系列は伝搬遅延だけ短くする）
    const SERIES74 = {
        HC: ['HC'], HCU: ['HC'], AC: ['HC', { tpd: 5 }], AHC: ['HC', { tpd: 5 }], VHC: ['HC', { tpd: 5 }],
        HCT: ['HCT'], ACT: ['HCT', { tpd: 5 }], AHCT: ['HCT', { tpd: 5 }], VHCT: ['HCT', { tpd: 5 }],
        LS: ['LS'], '': ['LS'], ALS: ['LS', { tpd: 7 }], S: ['LS', { tpd: 4 }], F: ['LS', { tpd: 4 }], AS: ['LS', { tpd: 3 }],
    };
    const ELEC_OF = { HC: 'cmosHC', HCT: 'cmosHC', LS: 'ttlLS' };
    // 74 以外の別名（正規表現 → モデルのキー）
    const ALIASES = [
        [/^(TMP)?Z84C00|^Z0?8400|^Z80A?(CPU)?$|^LH0080/, 'Z80'],
        [/^[PDCM]?80C?88(-\d)?$|^TMP80C88/, '8088'],
        [/^(AT|X|CAT|M)?28C256/, '28C256'],
        [/^(HM|UM|KM|SRM|LH5?|CY|IS)?62256|^TC55257/, '62256'],
        [/^AS6C4008/, 'AS6C4008-55PCN'],
        [/^FT245R/, 'FT245RL'],
        [/^(NE|LM|SE|SA|NA|MC1|UA|NJM|TA7|KA|XR|CA|UPC|HA17|SN)?555(?!\d)|^LM555|^MC1455|^TA7555|^UPC1555/, 'NE555'], [/^(LMC|TLC|ICM7|CSS|GLC|TS|XRL|NJU7)555|^ICM7555|^TLC551/, 'LMC555'],
        [/^(NE|LM|SE|SA|NA|MC3|UA|NJM|KA|XR)?556(?!\d)|^MC3456/, 'NE556'], [/^(LMC|TLC|ICM7|TS)556|^ICM7556|^TLC552/, 'ICM7556'],
        [/^(LM|NJM|KIA|BA10|UPC|KA)?(393|2903)(?!\d)|^LM293(?!\d)|^TA75393|^NJM2403/, 'LM393'], [/^(LM|NJM|KIA|BA10|UPC|KA)?(339|2901|239)(?!\d)|^TA75339/, 'LM339'], [/^(LM|NJM|KA)?311(?!\d)|^LM211/, 'LM311'],
        [/^(ULN|ULQ|MC1|TD62|NCV1)?(2003|1413)(?!\d)|^TD62003|^TBD62003|^TPL7407|^SN7546[89]/, 'ULN2003'], [/^(ULN|ULQ)?2803|^TD62083|^TBD62083/, 'ULN2803'],
        [/^TA75558|^(NJM|JRC|RC|BA|UPC|KIA|MC|LA|NJU)?4558/, 'TA75558P'],
        [/^TA75072|^(TL|LF|NJM|KIA)07?2|^LF353|^TL082/, 'TA75072P'],
        [/^TA75358|^(LM|NJM|KIA|BA10|UPC)?358|^(LM|NJM)?2904/, 'TA75358P'],
        [/^LMV358/, 'LMV358'],
        [/^(NE|SA|NJM)5532/, 'NE5532P'],
        [/^TA75902|^(LM|NJM|KIA|BA10|UPC)?324|^(LM|NJM)?2902/, 'TA75902P'],
        [/^TA75074|^(TL|LF|NJM)07?4|^LF347|^TL084/, 'TA75074P'],
    ];
    const DIODE_ALIASES = [[/^1S1588|^1N4148|^1N914|^1SS133|^1S2473|^1S1555/, '1S1588'], [/^1N400[1-7]/, '1N4001'], [/^1N60|^1N34|^OA9[01]|^1S34/, '1N60']];
    const diodeOf = (value) => { const v = String(value ?? '').toUpperCase().replace(/\s+/g, ''); if (DIODES[v]) return DIODES[v]; for (const [re, k] of DIODE_ALIASES) if (re.test(v)) return DIODES[k]; return PARTS?.diodeOf(value) ?? DIODES['1S1588']; };
    const aliasNote = new Map();     // 値 → どのモデルで代えたか（画面の説明用）
    function modelOf(value) {
        if (value == null) return undefined;
        if (IC_MODELS[value]) return IC_MODELS[value];
        const v = String(value).toUpperCase().replace(/\s+/g, '');
        if (IC_MODELS[v]) return (IC_MODELS[value] = IC_MODELS[v]);
        for (const [re, key] of ALIASES) if (re.test(v)) { aliasNote.set(value, key); return (IC_MODELS[value] = IC_MODELS[key]); }
        const n40 = LOGIC?.num4000(value);
        if (n40) { aliasNote.set(value, n40); return (IC_MODELS[value] = IC_MODELS[n40]); }
        const m = /^[A-Z]{0,4}(?:74|54)([A-Z]{0,4}?)(\d{2,4})(?:[A-Z][A-Z0-9-]*)?$/.exec(v);
        if (!m || !SERIES74[m[1]]) return undefined;
        const [fam, faster] = SERIES74[m[1]];
        // 同じ系列 → 近い系列（HC / HCT / LS の順）の順に探す。系列が違うものは足の特性だけ付け替える
        for (const f of [fam, ...['HC', 'HCT', 'LS'].filter(x => x !== fam)]) {
            const base = IC_MODELS[`74${f}${m[2]}`];
            if (!base) continue;
            const key = `74${f}${m[2]}`;
            if (f === fam && !faster) { aliasNote.set(value, key); return (IC_MODELS[value] = base); }
            const over = { ...(base.elecOver ?? {}), ...(f !== fam ? FAMILY74[fam].over ?? {} : {}), ...(faster ?? {}) };
            aliasNote.set(value, `${key}${f !== fam ? `（足は 74${fam} の特性）` : ''}${faster ? `（伝搬遅延 ${faster.tpd} ns）` : ''}`);
            return (IC_MODELS[value] = { ...base, elec: ELEC_OF[fam], elecOver: over });
        }
        return undefined;
    }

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
        // 4000 シリーズ（CMOS）。vthR > 0 なら、しきい値を電源の電圧に比例させる（vth と hyst は 5 V のときの値）
        cmos4000: { vth: 2.5, vthR: 0.5, hyst: 0.3, tpd: 60, slew: 40, rHigh: 0.4, dropHigh: 0, rLow: 0.4, dropLow: 0, bidir: true, rIn: 1e5, vInOpen: 0, rClamp: 0.02,
            iccH: 0.001, iccL: 0.001, vMin: 1.5, vSpan: 1.5, tauRef: 5, cIn: 5, cOut: 6, cVcc: 10000, rEsr: 0.001 },
        // 555（バイポーラ）: 出力は 200 mA 級。High は電源より約 1.4 V 低い。DIS は引き込むだけ
        bip555: { vth: 2.5, hyst: 0.1, tpd: 100, slew: 50, rHigh: 0.01, dropHigh: 1.4, rLow: 0.01, dropLow: 0.05, rIn: 1e5, vInOpen: 0, iccH: 5, iccL: 5, vMin: 2, vSpan: 1, tauRef: 5, cIn: 5, cOut: 10 },
        cmos555: { vth: 2.5, hyst: 0.1, tpd: 100, slew: 30, rHigh: 0.1, dropHigh: 0, rLow: 0.03, dropLow: 0, bidir: true, rIn: 1e5, vInOpen: 0, iccH: 0.1, iccL: 0.1, vMin: 1, vSpan: 0.5, tauRef: 5, cIn: 5, cOut: 10 },
        comp: { vth: 2.5, hyst: 0.1, tpd: 1000, slew: 50, rHigh: 0.03, dropHigh: 0, rLow: 0.03, dropLow: 0.05, rIn: 1e5, vInOpen: 0, iccH: 0.5, iccL: 0.5, vMin: 1.5, vSpan: 0.5, tauRef: 5, cIn: 5, cOut: 10 },
        uln: { vth: 1.4, hyst: 0.1, tpd: 250, slew: 50, rHigh: 0.01, dropHigh: 0, rLow: 0.002, dropLow: 0.75, rIn: 4, vInOpen: 0, iccH: 0, iccL: 0, vMin: -1, vSpan: 0.5, tauRef: 5, cIn: 15, cOut: 10 },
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

    function parseValue(v) {    // "10k" → 10（kΩ）。"2k2"、"4R7" の書き方も読む
        const s = String(v ?? '').replace(/[ΩΩ]|ohm/gi, '').trim();
        const r = /^(\d+)([kKMR])(\d+)$/.exec(s);
        const m = r ? [null, `${r[1]}.${r[3]}`, r[2]] : /^([\d.]+)\s*([kKmMR]?)/.exec(s);
        if (!m) return NaN;
        const x = parseFloat(m[1]);
        return { k: x, K: x, M: x * 1000, m: x * 1e-6, R: x / 1000, '': x / 1000 }[m[2]];
    }
    // コンデンサの値 → pF。"100n"、"0.1u"、"4.7µF"、"47p"、"1n5"、"2u2"。単位が無ければ 1 未満は µF、1 以上は pF とみなす
    function parseCap(v) {
        const s = String(v ?? '').replace(/F$|F\b/i, '').replace(/μ|µ/g, 'u').trim();
        const k = { p: 1, n: 1e3, u: 1e6, m: 1e9 };
        const code = /^(\d\d)([1-6])$/.exec(s);        // 本体の 3 桁の表示。"104" = 10 × 10^4 pF = 0.1 µF（3 桁目が 0 の "100"、"220" は pF のまま）
        if (code) return code[1] * 10 ** code[2];
        const r = /^(\d+)([pnum])(\d+)/.exec(s);
        if (r) return parseFloat(`${r[1]}.${r[3]}`) * k[r[2]];
        const m = /^([\d.]+)\s*([pnum]?)/i.exec(s);
        if (!m) return NaN;
        const x = parseFloat(m[1]);
        return m[2] ? x * k[m[2].toLowerCase()] : (x < 1 ? x * 1e6 : x);
    }
    // 可変抵抗の値（"B100k"、"A500K"、"100k"）と、つまみの位置（0〜1、1 番の足 → 3 番の足）から、2 本の抵抗 [kΩ] を出す。A カーブは真ん中で約 15 %
    function potParts(value, pos) {
        const s = String(value ?? '').trim();
        const taper = /^[AC](?=\d)/i.test(s) ? s[0].toUpperCase() : 'B';
        const total = parseValue(s.replace(/^[ABC](?=\d)/i, ''));
        const x = Math.min(1, Math.max(0, pos));
        const r = taper === 'A' ? (Math.exp(3.47 * x) - 1) / (Math.exp(3.47) - 1) : taper === 'C' ? 1 - (Math.exp(3.47 * (1 - x)) - 1) / (Math.exp(3.47) - 1) : x;
        const min = 0.05;       // 端の抵抗（50 Ω）。0 にすると、粗い刻みで単精度の行列が解けなくなる
        return { total, r1: Math.max(min, total * r), r2: Math.max(min, total * (1 - r)) };
    }

    // LED の n·kT/q [V]。青や白（3 V 前後）は、なだらかにする: 実物もそうで、計算の式（50 倍から先は直線）の中にも収まる
    const ledNvt = (vf, opt) => Math.max(opt.led.n * 0.025852, vf / 45);
    const libName = (fp) => fp.lib.split(':')[1] ?? fp.lib;
    const isConnector = (fp) => /PinHeader|Conn/i.test(fp.lib);

    // 部品 1 個が、計算の何になるか（画面の説明 ui/boards.js、アドオンの対応部品の一覧 tools/export_catalog.js も、これを使う）
    //   cap pot sensor diode bridge opamp resistor bjt fet nmos led rgb seg7 switch relay opto load reg ic cpu connector unsupported、nc = 計算に要らない（置いてあるだけ）
    function kindOf(fp) {
        const lib = libName(fp), full = String(fp.lib ?? ''), v = String(fp.value ?? '').toUpperCase().replace(/\s+/g, '');
        if (fp.src) return 'source';
        if (fp.reg) return 'reg';
        if (/^外した:/.test(fp.value)) return /PinHeader|Conn/i.test(full) ? 'connector' : 'unsupported';
        if (/^(C_|CP_)/.test(lib)) return 'cap';
        if (/^Potentiometer/i.test(lib)) return 'pot';
        const two = new Set(fp.pads.map(p => p.num)).size === 2;
        if (two && PARTS?.sensorOf(/^R_(Axial|\d|MELF|Array)/.test(lib) ? '' : fp.value, full)) return 'sensor';
        if (/Diode_Bridge/i.test(full)) return 'bridge';
        if (/^D_/.test(lib)) return 'diode';
        const M = modelOf(fp.value);
        if (M?.analog === 'opamp') return 'opamp';
        if (/^R_/.test(lib)) return 'resistor';
        const three = /TO-|SOT-|SC-\d|TSOT|TO_/i.test(lib) || fp.pads.some(p => /^[BCEGDS]\d?$/.test(p.func ?? ''));
        if (three && PARTS) {
            if (/2N7000/.test(v) || PARTS.fetOf(v)?.base) return 'nmos';
            if (PARTS.bjtOf(v)) return 'bjt';
            if (PARTS.fetOf(v)) return 'fet';
        } else if (/2N7000/.test(v)) return 'nmos';
        if (/^LED_/.test(lib)) return fp.pads.filter(p => /^[RGB][AK]$/i.test(p.func ?? '')).length >= 3 ? 'rgb' : fp.pads.length > 3 && !/_\d+_/.test(lib) ? 'unsupported' : 'led';
        if (PARTS?.seg7Of(fp.value, full, fp.pads)) return 'seg7';
        if (/^SW_/.test(lib)) return 'switch';
        if (PARTS?.relayOf(fp.value, full, fp.pads)) return 'relay';
        if (fp.pads.length >= 4 && fp.pads.length <= 8 && /DIP|SO|SMDIP/i.test(lib) && PARTS?.optoOf(fp.value)) return 'opto';
        if (M) return M.kind && M.kind !== IC_KIND.SEQ && M.kind < IC_KIND.TMR ? 'cpu' : 'ic';
        if (two && PARTS?.loadOf(fp.value, full)) return 'load';
        if (/Jack|PinHeader|PinSocket|Conn|Connector|TerminalBlock|TestPoint|MountingHole|Fiducial|Logo|Jumper|Battery|Screw|Heatsink/i.test(full)) return 'connector';
        return 'unsupported';
    }
    // スイッチの中の「1 組」。[{ name = 操作の名前（参照。2 組以上あれば参照.番号）, pins = [共通, 押したときの相手, 離しているときの相手], slide }]
    function switchUnits(fp) {
        const lib = libName(fp), v = String(fp.value ?? ''), nums = [...new Set(fp.pads.map(p => p.num))].filter(n => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b), n = nums.length;
        const slide = /Slide|Toggle|SPDT|DPDT|DIP|Rocker|SS-?12|CuK_(OS|JS)|_E-?Switch_EG/i.test(lib + ' ' + v);
        if (/DIP/i.test(lib) && n >= 4) return Array.from({ length: n / 2 }, (_, k) => ({ name: `${fp.ref}.${k + 1}`, label: `${v || fp.ref} ${k + 1}`, pins: [String(k + 1), String(n - k)], slide: true }));
        if (slide && n >= 3) return Array.from({ length: n >= 6 ? 2 : 1 }, (_, k) => ({ name: k ? `${fp.ref}.${k + 1}` : fp.ref, label: k ? `${v} ${k + 1}` : v, pins: [String(3 * k + 2), String(3 * k + 3), String(3 * k + 1)], slide: true }));
        return [{ name: fp.ref, label: v, pins: ['1', '2'], slide }];
    }

    // 部品（抵抗・NMOS・スイッチ）を素子にする。padNode(fp, pad) でパッドが属するノード番号を返す
    // 返り値 = IC の一覧 [{ ref, model, pins: [{ num, role, bit, node, elem }] }]（role: 0 入力, 1 出力, 2 電源, 3 GND。elem = 素子の番号）
    function addComponents(pcb, nodes, elements, switches, padNode, opt) {
        const ics = [];
        // 隠れた部品（IC のパスコン）は最後にまとめて足す。部品の番号を、集中定数の回路（パスコンの無い回路）とそろえるため
        // （画面は、伝搬の回路の部品の番号で、集中定数の計算の結果も読む）
        const hiddenParts = [];
        const gndRef = nodes.findIndex(n => n.fixed === 0);     // IC の端子の電流の「相手側」にする 0 V の固定ノード
        const hidden = (fp, tag, c) => { nodes.push({ name: `${fp.ref}~${tag}`, net: `${fp.ref}~${tag}`, c, fixed: null, hidden: true }); return nodes.length - 1; };
        // バイポーラトランジスタ 1 個 = 素子 3 つ（エバース・モルの輸送の形）: コレクタ → エミッタの電流（BJT。ベースの電圧で決まる）と、ベース → エミッタ、ベース → コレクタのダイオード。
        // この順に続けて置く（DK 法の版は、うしろの 2 つのダイオードの電流から、はじめの 1 つの電流を出す）。ばらつき = 参照の名前で決まる ±4 %（対称な発振回路が、どちらかへ倒れて動き出すため）
        const bjtElems = (fp, c, b, e, pol, is, hfe) => {
            let h = 7; for (const ch of fp.ref) h = (h * 31 + ch.charCodeAt(0)) % 997;
            const I = is * (1 + 0.08 * (h / 997 - 0.5)), nvt = 0.025852, s = pol === 'N' ? 1 : -1;
            const D = (x, i) => ({ ref: fp.ref, type: TYPE.DIODE, from: s > 0 ? b : x, to: s > 0 ? x : b, gate: 0, is: i, nvt });
            elements.push({ ref: fp.ref, type: TYPE.BJT, from: c, to: e, gate: b, p: [I, nvt, s] }, D(e, I / hfe), D(c, I / 4));
            nodes[b].c += 10; nodes[c].c += 5;
        };
        const addBjt = (fp, d) => {
            const t = PARTS.pinOf(fp, ['C', 'B', 'E'], d.pins), ok = (p) => p?.net;
            if (!ok(t.B) && !ok(t.C) || !ok(t.E) && !ok(t.C)) return;
            const n = (p, tag) => (ok(p) ? padNode(fp, p) : hidden(fp, tag, 5));      // つないでいない足は、浮いた接点にする
            const c = n(t.C, 'c'), e = n(t.E, 'e');
            let b = n(t.B, 'b');
            if (d.r1) {             // 抵抗入り
                const bi = hidden(fp, 'bi', 5);
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: b, to: bi, gate: 0, r: d.r1 });
                if (d.r2) elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: bi, to: e, gate: 0, r: d.r2 });
                b = bi;
            }
            if (d.dar) {            // ダーリントン: 1 段目のエミッタが 2 段目のベース
                const m = hidden(fp, 'm', 20), h2 = Math.min(100, Math.sqrt(d.hfe));
                bjtElems(fp, c, b, m, d.pol, d.is / 10, d.hfe / h2);
                bjtElems(fp, c, m, e, d.pol, d.is, h2);
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: m, to: e, gate: 0, r: 10 });
            } else bjtElems(fp, c, b, e, d.pol, d.is, d.hfe);
        };
        for (const fp of pcb.footprints) {
            const pad = (n) => fp.pads.find(p => p.num === n && padNode(fp, p) !== undefined);
            const byFunc = (f) => fp.pads.find(p => p.func === f);
            const lib = libName(fp), what = kindOf(fp);
            const bare = (...ps) => ps.some(p => !p || !p.net);      // ネットの無い足（つないでいない）があるか
            if (fp.src) {
                // 外から当てる道具（直流の電源、正弦波の発生器）。足 '+' と '-'。src = { dc [V], amp [V], freq [Hz], r [kΩ] }
                const s = fp.src;
                elements.push({ ref: fp.ref, type: TYPE.VSRC, from: padNode(fp, pad('+')), to: padNode(fp, pad('-')), gate: 0, p: [s.r ?? 0.001, s.dc ?? 0, s.amp ?? 0, s.freq ?? 0] });
            } else if (what === 'cap') {
                if (bare(pad('1'), pad('2'))) continue;
                elements.push({ ref: fp.ref, type: TYPE.CAP, from: padNode(fp, pad('1')), to: padNode(fp, pad('2')), gate: 0, p: [parseCap(fp.value)] });
            } else if (what === 'pot') {
                if (bare(pad('2')) || bare(pad('1')) && bare(pad('3'))) continue;
                const { r1, r2 } = potParts(fp.value, opt.pots?.[fp.ref] ?? 0.5);
                if (!bare(pad('1'))) elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: padNode(fp, pad('1')), to: padNode(fp, pad('2')), gate: 0, r: r1, pot: 1 });
                if (!bare(pad('3'))) elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: padNode(fp, pad('2')), to: padNode(fp, pad('3')), gate: 0, r: r2, pot: 2 });
            } else if (what === 'sensor') {
                if (bare(pad('1'), pad('2'))) continue;
                const S = PARTS.sensorOf(fp.value, fp.lib);
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: padNode(fp, pad('1')), to: padNode(fp, pad('2')), gate: 0, r: PARTS.sensorR(S, opt.pots?.[fp.ref] ?? S.pos), pot: 3 });
            } else if (what === 'diode') {
                const d = diodeOf(fp.value), nvt = d.n * 0.025852;
                const pa = byFunc('A') ?? pad('2'), pk = byFunc('K') ?? pad('1');
                if (bare(pa, pk)) continue;
                const a = padNode(fp, pa), k = padNode(fp, pk);
                if (a !== undefined) nodes[a].c += d.cj;
                elements.push({ ref: fp.ref, type: TYPE.DIODE, from: a, to: k, gate: 0, is: d.is, nvt });
                // ツェナー: 逆向きに、小さなダイオードと「ツェナー電圧の電池」を直列にする（カソード → 隠れた接点 → アノード）
                if (d.vz) {
                    const x = hidden(fp, 'z', d.cj);
                    hiddenParts.push({ ref: fp.ref, type: TYPE.DIODE, from: k, to: x, gate: 0, is: 1e-6, nvt: 0.03 }, { ref: fp.ref, type: TYPE.VSRC, from: x, to: a, gate: 0, p: [d.rz, d.vz - 0.46, 0, 0], inner: true });
                }
            } else if (what === 'bridge') {
                const P = (re) => fp.pads.find(p => re.test(String(p.func ?? '')) && p.net), plus = P(/^\+/), minus = P(/^-/), ac = fp.pads.filter(p => p !== plus && p !== minus && p.net);
                if (bare(plus, minus) || ac.length < 2) continue;
                for (const q of ac.slice(0, 2)) elements.push({ ref: fp.ref, type: TYPE.DIODE, from: padNode(fp, q), to: padNode(fp, plus), gate: 0, is: 5e-6, nvt: 1.9 * 0.025852 }, { ref: fp.ref, type: TYPE.DIODE, from: padNode(fp, minus), to: padNode(fp, q), gate: 0, is: 5e-6, nvt: 1.9 * 0.025852 });
            } else if (what === 'bjt') {
                addBjt(fp, PARTS.bjtOf(fp.value));
            } else if (what === 'fet') {
                const d = PARTS.fetOf(fp.value), t = PARTS.pinOf(fp, ['D', 'G', 'S'], d.pins);
                if (bare(t.D, t.G, t.S)) continue;
                const nd = padNode(fp, t.D), ng = padNode(fp, t.G), ns = padNode(fp, t.S), N = d.pol === 'N';
                nodes[ng].c += d.ciss; nodes[nd].c += d.ciss / 4;
                if (N) elements.push({ ref: fp.ref, type: TYPE.NMOS, from: nd, to: ns, gate: ng, vth: d.vth + (opt.vthMismatch?.[fp.ref] ?? 0), k: d.k, pad: ['D', 'S'] });
                else elements.push({ ref: fp.ref, type: TYPE.PMOS, from: nd, to: ns, gate: ng, p: [d.vth, d.k] });
                if (d.jfet) elements.push({ ref: fp.ref, type: TYPE.DIODE, from: ng, to: ns, gate: 0, is: 1e-11, nvt: 0.026 });
                if (d.body) elements.push({ ref: fp.ref, type: TYPE.DIODE, from: N ? ns : nd, to: N ? nd : ns, gate: 0, is: 1e-8, nvt: 0.03 });
            } else if (what === 'opto') {
                const d = PARTS.optoOf(fp.value), A = pad(d.a), K = pad(d.k), C = pad(d.c), E = pad(d.e);
                if (bare(A, K)) continue;
                const light = { ref: fp.ref, type: TYPE.DIODE, from: padNode(fp, A), to: padNode(fp, K), gate: 0, is: 1e-10, nvt: 0.047 };
                elements.push(light);
                if (bare(C, E)) continue;
                // 受光側 = ベースの足が無いトランジスタ。LED の電流 × 変換効率 ÷ hFE を、コレクタからベースへ流し込む
                const b = hidden(fp, 'b', 20);
                light.xfer = [padNode(fp, C), b, d.ctr / 200];
                bjtElems(fp, padNode(fp, C), b, padNode(fp, E), 'N', 1e-11, 200);
            } else if (what === 'relay') {
                const d = PARTS.relayOf(fp.value, fp.lib, fp.pads), [A, Bp] = d.coil.map(pad);
                if (bare(A, Bp)) continue;
                const na = padNode(fp, A), nb = padNode(fp, Bp), at = ics.length;
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: na, to: nb, gate: 0, r: d.coilK });
                ics.push({ ref: fp.ref, model: d.label, lut: Uint32Array.of(0), elec: opt.cmosHC, kind: IC_KIND.RELAY, stateWords: 1, param: d.volt, bulk: false, image: null, imageAt: 0,
                    pins: [{ num: d.coil[0], role: 0, bit: 0, node: na, elem: -1 }, { num: d.coil[1], role: 0, bit: 1, node: nb, elem: -1 }] });
                for (const [p, q, kind] of d.contacts) if (!bare(pad(p), pad(q))) elements.push({ ref: fp.ref, type: TYPE.CONTACT, from: padNode(fp, pad(p)), to: padNode(fp, pad(q)), gate: 0, p: [0.0002, at, kind === 'NO' ? 0 : 1] });
            } else if (what === 'load') {
                const d = PARTS.loadOf(fp.value, fp.lib), [P, Q] = fp.pads.filter((p, i, a) => p.net && a.findIndex(q => q.net === p.net) === i);
                if (bare(P, Q)) continue;
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: padNode(fp, P), to: padNode(fp, Q), gate: 0, r: d.r });
                if (d.c) elements.push({ ref: fp.ref, type: TYPE.CAP, from: padNode(fp, P), to: padNode(fp, Q), gate: 0, p: [d.c] });
            } else if (what === 'seg7') {
                const d = PARTS.seg7Of(fp.value, fp.lib, fp.pads), com = d.com.map(pad).find(p => p?.net);
                if (!com) continue;
                const vf = PARTS.ledOf(fp.value)?.vf ?? opt.led.vf, nvt = ledNvt(vf, opt);
                for (const [s, num] of Object.entries(d.segs)) {
                    const p = pad(num);
                    if (!p?.net) continue;
                    const n = padNode(fp, p), c = padNode(fp, com), [a, k] = d.ca ? [c, n] : [n, c];
                    nodes[a].c += opt.led.cj;
                    elements.push({ ref: fp.ref, led: `${fp.ref}.${s}`, type: TYPE.DIODE, from: a, to: k, gate: 0, is: opt.led.iRef / Math.exp(vf / nvt), nvt });
                }
            } else if (what === 'rgb') {
                const f = (re) => fp.pads.find(p => p.net && re.test(String(p.func ?? '').toUpperCase())), A = f(/^A$|^CA$|COM.*A/), K = f(/^K$|^CC$|^CK$|COM.*K/);
                for (const [c, vf] of [['R', 2.0], ['G', 3.0], ['B', 3.1]]) {
                    const pa = f(new RegExp(`^${c}A$`)) ?? A, pk = f(new RegExp(`^${c}K$`)) ?? K;
                    if (!pa || !pk) continue;
                    const a = padNode(fp, pa), k = padNode(fp, pk), nvt = ledNvt(vf, opt);
                    nodes[a].c += opt.led.cj;
                    elements.push({ ref: fp.ref, led: `${fp.ref}.${c}`, type: TYPE.DIODE, from: a, to: k, gate: 0, is: opt.led.iRef / Math.exp(vf / nvt), nvt });
                }
            } else if (what === 'reg') {
                // 3 本足のレギュレーター: 「出したい電圧」の隠れた接点と、オペアンプの出力段。入力が足りなければ、落ちの分だけ低い電圧になる。電流は入力の足から取る
                const { vin, out, ref, v, drop } = fp.reg;
                if (bare(vin, out, ref)) continue;
                const x = hidden(fp, 'ref', 100), n0 = padNode(fp, ref);
                hiddenParts.push({ ref: fp.ref, type: TYPE.VSRC, from: x, to: n0, gate: 0, p: [0.001, v, 0, 0], inner: true },
                    { ref: fp.ref, type: TYPE.OPOUT, from: padNode(fp, out), to: padNode(fp, vin), gate: x, d: gndRef, p: [0.0005, drop, 0] });
            } else if (what === 'nc') {
                /* 載せない */
            } else if (what === 'opamp') {
                const M = modelOf(fp.value), o = M.op;
                const vp = padNode(fp, pad(M.vcc)), vn = padNode(fp, pad(M.gnd));
                const gm = 2 * Math.PI * o.gbw * 1e-9 * o.cc, isl = o.sr * 1e-3 * o.cc;
                M.units.forEach((u, k) => {
                    const ip = padNode(fp, pad(u.inP)), im = padNode(fp, pad(u.inN)), out = padNode(fp, pad(u.out));
                    if ([vp, vn, ip, im, out].some(x => x === undefined)) return;
                    nodes.push({ name: `${fp.ref}~op${k + 1}`, net: `${fp.ref}~op${k + 1}`, c: o.cc, fixed: null, hidden: true });
                    const x = nodes.length - 1;
                    hiddenParts.push(
                        { ref: fp.ref, unit: k + 1, type: TYPE.OPGM, from: x, to: vn, gate: ip, d: im, p: [o.a0 / gm, gm, isl] },
                        { ref: fp.ref, unit: k + 1, type: TYPE.OPOUT, from: out, to: vp, gate: x, d: vn, p: [o.rout / 1000, o.dHi, o.dLo] },
                        { ref: fp.ref, unit: k + 1, type: TYPE.DIODE, from: x, to: vp, gate: 0, is: 1e-9, nvt: 0.026 },
                        { ref: fp.ref, unit: k + 1, type: TYPE.DIODE, from: vn, to: x, gate: 0, is: 1e-9, nvt: 0.026 });
                    nodes[ip].c += 5; nodes[im].c += 5; nodes[out].c += 5;      // 端子の容量
                });
            } else if (what === 'resistor') {
                if (bare(pad('1'), pad('2'))) continue;
                elements.push({ ref: fp.ref, type: TYPE.RESISTOR,
                    from: padNode(fp, pad('1')), to: padNode(fp, pad('2')), gate: 0, r: parseValue(fp.value) });
            } else if (what === 'nmos') {
                const t = PARTS ? PARTS.pinOf(fp, ['D', 'G', 'S'], PARTS.fetOf(fp.value)?.pins ?? 'SGD') : { D: byFunc('D'), G: byFunc('G'), S: byFunc('S') };
                if (bare(t.D, t.G, t.S)) continue;
                const d = padNode(fp, t.D), g = padNode(fp, t.G), s = padNode(fp, t.S);
                nodes[g].c += opt.nmos.cGate;
                nodes[d].c += opt.nmos.cDrain;
                elements.push({ ref: fp.ref, type: TYPE.NMOS, from: d, to: s, gate: g,
                    vth: opt.nmos.vth + (opt.vthMismatch?.[fp.ref] ?? 0), k: opt.nmos.k });
            } else if (what === 'led') {
                const pa = byFunc('A') ?? pad('2'), pk = byFunc('K') ?? pad('1');
                if (bare(pa, pk)) continue;
                const a = padNode(fp, pa), k = padNode(fp, pk), vf = PARTS?.ledOf(fp.value)?.vf ?? opt.led.vf;
                const nvt = ledNvt(vf, opt);                       // n·kT/q [V]
                nodes[a].c += opt.led.cj;
                elements.push({ ref: fp.ref, type: TYPE.DIODE, from: a, to: k, gate: 0,
                    is: opt.led.iRef / Math.exp(vf / nvt), nvt });
            } else if (what === 'switch') {
                // units = [[名前, 足, 足, 離したときにつながる足], ...]。gate = 操作ビット番号
                for (const u of switchUnits(fp)) {
                    if (u.pins.filter(n => pad(n)?.net).length < 2) continue;
                    switches.push(u.name);
                    const [a, b, nc] = u.pins.map(n => padNode(fp, pad(n)));
                    if (a !== undefined && b !== undefined) elements.push({ ref: fp.ref, sw: u.name, type: TYPE.SWITCH, from: a, to: b, gate: switches.length - 1, r: opt.switchOn });
                    if (a !== undefined && nc !== undefined) elements.push({ ref: fp.ref, sw: u.name, type: TYPE.SWITCH, from: a, to: nc, gate: switches.length - 1, r: opt.switchOn, nc: 1 });
                }
            } else if (what === 'ic' || what === 'cpu') {
                // IC: 端子 1 本 = 素子 1 つ（端子の接点 → 0 V の固定ノード）。端子どうしは IC の中身を通して 1 刻み遅れでつながる
                const model = modelOf(fp.value), el = { ...opt[model.elec], ...(model.elecOver ?? {}), oc: model.oc ? 1 : 0 };
                if (model.elec === 'cmos4000') { const q = 5 / Math.max(3, opt.supply ?? 5); el.rHigh *= q; el.rLow *= q; }      // 4000 の出力は、電源の電圧が高いほど強い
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
                for (const [p, q, bit] of model.contacts ?? []) if (!bare(pad(p), pad(q))) elements.push({ ref: fp.ref, type: TYPE.CONTACT, from: padNode(fp, pad(p)), to: padNode(fp, pad(q)), gate: 0, p: [model.swOhm, ics.length, bit] });
                if (model.kind === IC_KIND.TMR) for (const u of model.units) {       // CTRL の分圧（電源 → 5 kΩ → CTRL → 10 kΩ → GND）
                    const cv = padNode(fp, pad(u[3])), v = padNode(fp, pad(model.vcc)), g = padNode(fp, pad(model.gnd));
                    if (cv === undefined || v === undefined || g === undefined) continue;
                    elements.push({ ref: fp.ref, type: TYPE.RESISTOR, from: v, to: cv, gate: 0, r: model.rDiv }, { ref: fp.ref, type: TYPE.RESISTOR, from: cv, to: g, gate: 0, r: 2 * model.rDiv });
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
                            l: Math.max(lPerMm * h, lMin), r: L.copperOhmMm / (first.t.w * L.copperMm) / 1000 * h, len: h, w: first.t.w, pts: sub((i - 1) * h, i * h), layer });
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
        // opt.loosePads（ファイルから開いた、手で引いた基板）: 線の端がパッドのちょうど真ん中に無いときも落ちないようにする。
        // 同じネットで、パッドの範囲の中に端のある配線の点につなぐ。それも無ければ（線を引いていない、ベタでつながる）、パッドだけの接点を作る
        const looseNode = new Map();
        let vertexList = null;
        const nearVertex = (p) => {
            vertexList ??= [...vertexNode.entries()].map(([kk, n]) => ({ n, x: nodes[n].x, y: nodes[n].y }));
            const r = Math.max(p.w ?? 0, p.h ?? 0) / 2 + 0.05;
            let best, bd = r;
            for (const v of vertexList) {
                if (nodes[v.n].net !== p.net) continue;
                const d = Math.hypot(v.x - p.ax, v.y - p.ay);
                if (d <= bd) { bd = d; best = v.n; }
            }
            return best;
        };
        const padNode = (fp, p) => {
            if (!p) return undefined;
            const k = vertexNode.get(key(p.ax, p.ay));
            if (k !== undefined) return k;
            if (plane && p.net === '/GND') {
                if (planeNode === undefined) { planeNode = newNode('/GND', p.ax, p.ay); nodes[planeNode].fixed = 0; nodes[planeNode].name = '/GND@plane'; }
                return planeNode;
            }
            if (!opt.loosePads || !p.net) return undefined;
            const kk = key(p.ax, p.ay);
            if (!looseNode.has(kk)) looseNode.set(kk, nearVertex(p) ?? newNode(p.net, p.ax, p.ay));
            return looseNode.get(kk);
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
            for (const fp of pcb.footprints) if (modelOf(fp.value)) for (const p of fp.pads) if (p.net === net && padNode(fp, p) !== undefined) return padNode(fp, p);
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

    // ---------------------------------------------------------------- 組み込みの置き換えの表（KiCad の基板の部品 → 計算のモデル）
    // 値の名前の別名（ALIASES、74 の系列）で決まらない部品を、フットプリントと足の名前まで見て決める。ファイルから開いた基板に当てる（ui/boards.js）。
    // KiCad のアドオンは、この表でも決まらない部品だけを Claude Code に頼む（表は tools/export_catalog.js が catalog.json に書き出す。core.py が同じ決まりで読む）。
    // 足すときは、match（値とフットプリントの正規表現の文字列。Python でもそのまま読める書き方）と to（モデルの名前、または osc = 発振器を周波数から作る）
    // 決まりの形: name、value（値の正規表現）、lib（フットプリントの正規表現）、funcs（要る足の名前）、pinNet（{ 足: ネットの正規表現 }）のどれにも合えば当てる。
    //   to: モデルの名前（値を差し替える）か 'osc'（発振器を周波数と足の名前から作る）
    //   sim: 計算のときだけ別の部品に置き換える（絵は元のまま）。'drop' = 載せない、'short' = 足 a と b の間を r [Ω] の抵抗に、'cap' = コンデンサとして載せる、
    //        'reg' = 出力の足と GND の間を、値の電圧の電源にする（出力が基板の電源のネットなら載せない）、'pullup' = 足 pins を r [Ω] で電源の足 vcc へ
    //        'xtal' = 水晶。論理ゲートの入力と出力の間にあれば、その周波数の発振素子として入力の側を動かす。マイコンに付いたもの、周波数の読めないものは載せない
    //   why: 画面に出す理由（英語。訳は ui/i18n.js の辞書）
    const PART_SUBSTITUTES = [
        { name: 'osc', lib: '^Oscillator:|Oscillator_DIP|_Oscillator', value: '^\\d+(\\.\\d+)?\\s*MHZ$', funcs: ['OUT'], to: 'osc',
          why: 'Oscillator can: square wave at the frequency in its value' },
        { name: 'cf', value: '^(CF.?CARD|COMPACT.?FLASH)', to: 'CFCARD', why: 'CompactFlash card (True IDE, 40-pin)' },
        { name: 'pic-reset', value: '^PIC1[026]F', pinNet: { 7: 'RESET' }, to: 'PIC_RESET_50us',
          why: 'PIC whose pin 7 drives RESET: simulated as a 50 µs power-on reset (its program is not run)' },
        { name: 'pmos-switch', value: '^(FDN340P|FDN358P|AO3401|SI2301|DMG2305|BSS84|NTR4101P|DMP)', funcs: ['G', 'S', 'D'], sim: 'short', a: 'D', b: 'S', r: 0.1,
          why: 'P-channel MOSFET power switch, assumed on (0.1 Ω between drain and source)' },
        { name: 'inductor', lib: '(^|:)(L_|Inductor|Ferrite|FB_)', sim: 'short', a: '1', b: '2', r: 0.5, why: 'Inductor or ferrite bead, simulated as 0.5 Ω' },
        { name: 'fuse', lib: '(^|:)Fuse', sim: 'short', a: '1', b: '2', r: 0.15, why: 'Fuse, simulated as 0.15 Ω' },
        { name: 'cap', lib: 'CAP|Capacitor', value: '^\\d+(\\.\\d+)?[PNUµM]F?([-_/]?\\d+V)?$', sim: 'cap', why: 'Capacitor (by its value)' },
        { name: 'reg', value: '^(NCP1117|LM1117|AMS1117|LD1117|TLV1117|LT1117|LP2985|LP2950|LP2992|MCP1700|MCP1702|XC6206|HT7[1-5]\\d\\d|(LM|L|UA|MC|NJM|TA|KA|KIA|UPC)?78[LMN]?\\d\\d|(LM|TA)?48[LM]?0\\d|LM317|LD33|TA48)', sim: 'reg',
          why: 'Voltage regulator, simulated as an ideal supply at its output voltage' },
        { name: 'crystal', lib: '^Crystal:|Crystal_|Resonator', sim: 'xtal',
          why: 'Crystal: built-in oscillator at the frequency in its value when connected across a logic gate; not simulated next to an MCU (it counts its clock internally)' },
        { name: 'usb-uart-16u2', value: '^ATMEGA(8|16|32)U2', sim: 'pullup', pins: ['PD3', 'PD4', 'PD5'], vcc: 'VCC', r: 50,
          why: 'USB-serial bridge: not simulated. Its idle pins (TXD, RX/TX LEDs) are held high; the console connects to the MCU UART directly' },
        { name: 'usb-uart', value: '^(CH34[01]|FT232R|CP210[24]|PL2303)', sim: 'drop',
          why: 'USB-serial bridge: not simulated; the console connects to the MCU UART directly' },
        { name: 'cpld', value: '^(XC95|XC2C|EPM\\d|ATF15|LC4)', sim: 'drop', why: 'Programmable logic (CPLD): no model of its contents' },
    ];
    // 部品 1 個に表を当てる。戻り値 = { value?, sim?, why, rule } か null。発振器は、足の名前（OUT、VCC、GND）と周波数から、モデルを作って IC_MODELS に入れる
    function substitute(fp) {
        const v = String(fp.value ?? '').toUpperCase().replace(/\s+/g, ''), lib = String(fp.lib ?? '');
        if (modelOf(fp.value)) return null;                 // 値の名前で決まるものは、そのまま
        const funcs = new Set(fp.pads.map(p => String(p.func ?? '').toUpperCase().replace(/_\d+$/, '')));
        for (const r of PART_SUBSTITUTES) {
            if (r.value && !new RegExp(r.value).test(v)) continue;
            if (r.lib && !new RegExp(r.lib, 'i').test(lib)) continue;
            if (r.funcs && !r.funcs.every(f => funcs.has(f))) continue;
            if (r.pinNet && !Object.entries(r.pinNet).every(([n, re]) => fp.pads.some(p => p.num === n && new RegExp(re, 'i').test(p.net ?? '')))) continue;
            if (r.sim) return { sim: r, why: r.why, rule: r.name };
            if (r.to !== 'osc') return { value: r.to, why: r.why, rule: r.name };
            const mhz = parseFloat(v), pin = (re) => fp.pads.find(p => re.test(String(p.func ?? '')))?.num;
            const out = pin(/^OUT/i), vcc = pin(/^V(CC|DD)|^\+/i), gnd = pin(/^(GND|VSS)/i);
            if (!(mhz > 0) || !out || !vcc || !gnd) continue;
            const key = `OSC_${mhz}MHz_${vcc}_${gnd}_${out}`;
            IC_MODELS[key] ??= { label: `${mhz} MHz`, kind: IC_KIND.OSC, vcc, gnd, elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 2, halfNs: 1000 / mhz / 2,
                inputs: [], outputs: [out], lut: Uint32Array.of(0) };
            return { value: key, why: r.why, rule: r.name };
        }
        return null;
    }
    // 水晶 → 組み込みの発振素子。水晶の片側がゲートの入力、反対側が同じゲートの出力（直接か、抵抗 1 本を通して）につながっているとき、
    // 入力の側のネットを、値の周波数の方形波で動かす（発振の立ち上がりと、ゲートの中間の電圧での増幅は計算しない）。
    // 発振素子の電源と GND の足は、相手のゲートの足と同じ場所に置く（配線の遅延ありの回路は、足を場所で引くため）。相手がいなければ載せない
    function crystalOsc(fp, supply, pcb) {
        const m = /(\d+(?:\.\d+)?)\s*([kM])(?:Hz)?/i.exec(String(fp.value ?? ''));
        const mhz = m ? parseFloat(m[1]) * (m[2].toLowerCase() === 'k' ? 1e-3 : 1) : NaN;
        const ends = fp.pads.filter(p => p.net && p.net !== supply && p.net !== '/GND');
        if (!(mhz > 0) || !pcb || ends.length !== 2) return [];
        const joined = (a, b) => a === b || pcb.footprints.some(q => /^R_/.test(libName(q)) && q.pads.some(p => p.net === a) && q.pads.some(p => p.net === b));
        for (const [a, b] of [ends, [ends[1], ends[0]]]) for (const ic of pcb.footprints) {
            const M = modelOf(ic.value);
            if (!M || M.analog || (M.kind ?? IC_KIND.LUT) !== IC_KIND.LUT) continue;
            const pin = (num) => ic.pads.find(p => p.num === num), vcc = pin(M.vcc), gnd = pin(M.gnd);
            if (!vcc?.net || !gnd?.net || !M.inputs.some(n => pin(n)?.net === a.net) || !M.outputs.some(n => pin(n)?.net && joined(pin(n).net, b.net))) continue;
            const key = `XTAL_${mhz}MHz`;
            IC_MODELS[key] ??= { label: `${mhz} MHz`, kind: IC_KIND.OSC, vcc: 'V', gnd: 'G', elec: 'cmosHC', elecOver: { tpd: 0 }, stateWords: 2, halfNs: 1000 / mhz / 2,
                inputs: [], outputs: ['1'], lut: Uint32Array.of(0) };
            return [{ ref: fp.ref, value: key, lib: 'CircuitSim:Crystal_osc', x: fp.x, y: fp.y, rot: fp.rot,
                      pads: [{ ...a, num: '1', func: '' }, { ...vcc, num: 'V', func: '' }, { ...gnd, num: 'G', func: '' }] }];
        }
        return [];
    }
    // 3 本足のレギュレーター: { vin, out, ref = GND か ADJ の足, v = 出力（ref から測った電圧）, drop = 落ち }。足は名前で、無ければ TO-92 / TO-220 の並びで
    function regOf(fp) {
        const val = String(fp.value ?? '').toUpperCase().replace(/\s+/g, ''), pin = (re) => fp.pads.find(p => re.test(String(p.func ?? '')) && p.net), num = (n) => fp.pads.find(p => p.num === n);
        const adj = /317|ADJ|1117[A-Z]*$/.test(val) && !/\d\.\d|-?(33|50|18)$/.test(val), s78 = /78[A-Z]?\D?(\d\d)/.exec(val), ldo = !/78|317/.test(val);
        const m = /[-_](\d+(?:\.\d+)?)|(\d+\.\d+)|(\d)V(\d)?/.exec(val);
        const raw = s78 ? +s78[1] : m ? parseFloat(m[1] ?? m[2] ?? `${m[3]}.${m[4] ?? 0}`) : NaN, v = adj ? 1.25 : raw >= 10 && ldo && /33|50|18|25/.test(String(raw)) ? raw / 10 : raw;
        const small = /TO-92/i.test(fp.lib), order = small ? { out: '1', ref: '2', vin: '3' } : { vin: '1', ref: '2', out: '3' };
        const vin = pin(/^(VIN|VI|IN)$/i) ?? num(order.vin), out = pin(/^(VOUT|VO|OUT)$/i) ?? num(order.out), ref = pin(/^(GND|VSS|ADJ|ADJ\/GND|GND\/ADJ)$/i) ?? num(order.ref);
        return v > 0 && vin?.net && out?.net && ref?.net ? { vin, out, ref, v, drop: ldo ? 0.3 : 1.7 } : null;
    }
    // 計算のときの置き換え（決まりの sim）。戻り値 = 計算に載せる部品の配列（空 = 載せない）。ネットの名前をそろえたあとに呼ぶ（supply = 基板の電源のネット）
    // pcb = 基板（'xtal' が、水晶の相手のゲートを探すのに使う）
    function simReplace(fp, r, supply = '/VDD', pcb = null) {
        const byName = (n) => fp.pads.find(p => p.num === n) ?? fp.pads.find(p => String(p.func ?? '').toUpperCase().replace(/_\d+$/, '') === n.toUpperCase());
        const res = (ref, ohm, a, b) => (a && b && a.net && b.net ? [{ ref, value: String(ohm), lib: 'CircuitSim:R_subst', x: fp.x, y: fp.y, rot: 0, pads: [{ ...a, num: '1', func: '' }, { ...b, num: '2', func: '' }] }] : []);
        if (r.sim === 'drop') return [];
        if (r.sim === 'xtal') return crystalOsc(fp, supply, pcb);
        if (r.sim === 'short') return res(fp.ref, r.r, byName(r.a), byName(r.b));
        if (r.sim === 'cap') return [{ ...fp, lib: 'CircuitSim:C_subst' }];
        if (r.sim === 'pullup') { const vcc = byName(r.vcc); return r.pins.flatMap((n, i) => res(`${fp.ref}~${n}`, r.r, byName(n), vcc)); }
        if (r.sim === 'reg') {
            // 個別部品の基板（supply = null）: 入力の足から電流を取り、入力が足りなければ出力も下がる
            if (!supply) { const reg = regOf(fp); return reg ? [{ ...fp, reg }] : []; }
            const m = /(\d+(?:\.\d+)?)\s*V?$|-(\d+(?:\.\d+)?)/i.exec(String(fp.value).replace(/_.*$/, ''));
            const volt = m ? parseFloat(m[1] ?? m[2]) : NaN;
            const pin = (re) => fp.pads.find(p => re.test(String(p.func ?? '')));
            const out = pin(/^(VOUT|VO|OUT)$/i), gnd = pin(/^(GND|VSS)$/i);
            const s78 = /^(LM|L|UA|MC)?78L?(\d\d)/i.exec(String(fp.value)), v = s78 ? parseInt(s78[2], 10) : volt;     // 7805 → 5 V
            if (!out || !gnd || !(v > 0) || !out.net || out.net === supply) return [];
            return [{ ref: fp.ref, value: `${v} V`, lib: 'CircuitSim:Instrument', x: fp.x, y: fp.y, rot: 0,
                      pads: [{ ...out, num: '+', func: '' }, { ...gnd, num: '-', func: '' }], src: { dc: v, amp: 0, freq: 0, r: 0.0005 } }];
        }
        return [fp];
    }

    const api = { TYPE, DEFAULTS, IC_MODELS, IC_KIND, modelOf, kindOf, switchUnits, regOf, PART_SUBSTITUTES, substitute, simReplace, ALIASES_SRC: ALIASES.map(([re, k]) => [re.source, k]), SERIES74_KEYS: Object.keys(SERIES74), aliasNote, OPAMPS, DIODES, diodeOf, parseCap, potParts, Z80_OP, Z80_PROGRAMS, romImage, z80Disasm, lineParams, parseValue, buildCircuit, buildLineCircuit, controlBits, chooseStride,
        runCpu, initGpu, runGpu, createGpuLive, compare, WGSL,
        // Web Worker で同じコードを動かすためのソース（file:// では Worker 用のファイルを読めないので Blob にする）
        source: `(${packetSimFactory.toString()})(self);` };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else global.PacketSim = api;
})(typeof window !== 'undefined' ? window : globalThis);
