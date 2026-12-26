// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 工作でよく使う個別部品のデータ（トランジスタ、FET、ダイオード、LED、センサー、リレー、フォトカプラ、鳴り物、7 セグ、電池）。
// ここには「型番 → 数値」だけを書く。素子への展開は sim/packet_sim.js の addComponents、式は sim/dk.js と sim/engine.js。
// 数値はデータシートの代表値を丸めたもの（温度、ばらつき、耐圧、許容損失は入れていない = 壊れる使い方をしても壊れない）。
// pins = 実物の足の並び（1, 2, 3 番が何か）。基板の足の名前（pinfunction）と違えば、画面で知らせる。KiCad のライブラリとは tools/check_pinout.py で照合する。
// 単位: 電流 mA、電圧 V、抵抗 kΩ、容量 pF
(function partsDbFactory(global) {
    'use strict';
    const up = (v) => String(v ?? '').toUpperCase().replace(/\s+/g, '');
    const find = (list, v) => list.find((d) => d.re.test(v));

    // ---------------------------------------------------------------- バイポーラトランジスタ
    // [型番の正規表現, 名前, 極性, 足 1〜3, hFE, 飽和電流 Is [mA], ほか]
    //   is: 小信号 1e-11（1 mA で 0.65 V）、中くらい 1e-10、大電力 1e-9
    //   dar = ダーリントン（中で 2 段。hfe は 2 段の積）、r1 / r2 = 内蔵の抵抗 [kΩ]（デジタルトランジスタ）
    const B = (re, name, pol, pins, hfe, is = 1e-11, x = {}) => ({ re: new RegExp('^(' + re + ')'), name, pol, pins, hfe, is, ...x });
    const BJT = [
        // --- 日本の定番
        B('(2S)?C1815|KSC1815|KTC1815|C1815', '2SC1815', 'N', 'ECB', 200, 1e-11, { rank: { O: 100, Y: 180, GR: 300, BL: 500 } }),
        B('(2S)?A1015|KSA1015|KTA1015', '2SA1015', 'P', 'ECB', 200, 1e-11, { rank: { O: 100, Y: 180, GR: 300 } }),
        B('(2S)?C945', '2SC945', 'N', 'ECB', 200), B('(2S)?A733', '2SA733', 'P', 'ECB', 200),
        B('(2S)?C2120', '2SC2120', 'N', 'ECB', 200, 5e-11), B('(2S)?A950', '2SA950', 'P', 'ECB', 200, 5e-11),
        B('(2S)?C2458', '2SC2458', 'N', 'ECB', 200), B('(2S)?A1048', '2SA1048', 'P', 'ECB', 200),
        B('(2S)?C2240', '2SC2240', 'N', 'ECB', 300), B('(2S)?A970', '2SA970', 'P', 'ECB', 300),
        B('(2S)?C3422', '2SC3422', 'N', 'ECB', 160, 1e-9), B('(2S)?D882', '2SD882', 'N', 'ECB', 160, 1e-9), B('(2S)?B772', '2SB772', 'P', 'ECB', 160, 1e-9),
        B('(2S)?C2655', '2SC2655', 'N', 'ECB', 150, 1e-10), B('(2S)?A1020', '2SA1020', 'P', 'ECB', 150, 1e-10),
        B('(2S)?C4213', '2SC4213', 'N', 'BEC', 600), B('(2S)?C2712', '2SC2712', 'N', 'BEC', 200), B('(2S)?A1162', '2SA1162', 'P', 'BEC', 200),
        // --- 世界の定番（リード）
        B('(PN|MPS|KSP|FN|P)2222|2N2222.*(TO-?92|TA)', 'PN2222', 'N', 'EBC', 200, 3e-11), B('2N2222|2N2219', '2N2222', 'N', 'EBC', 200, 3e-11),
        B('(PN|MPS|KSP)2907|2N2907', '2N2907', 'P', 'EBC', 200, 3e-11),
        B('2N3904|3904$', '2N3904', 'N', 'EBC', 200), B('2N3906|2N3905|3906$', '2N3906', 'P', 'EBC', 200),
        B('2N4401', '2N4401', 'N', 'EBC', 200, 3e-11), B('2N4403', '2N4403', 'P', 'EBC', 200, 3e-11),
        B('2N5551', '2N5551', 'N', 'EBC', 120), B('2N5401', '2N5401', 'P', 'EBC', 120), B('2N5088|2N5089', '2N5088', 'N', 'EBC', 400), B('2N5087', '2N5087', 'P', 'EBC', 400),
        B('BC54[6-9]|BC550|BC23[7-9]', 'BC547', 'N', 'CBE', 290, 1e-11, { rank: { A: 180, B: 290, C: 520 } }), B('BC55[6-9]|BC560|BC30[7-9]', 'BC557', 'P', 'CBE', 290, 1e-11, { rank: { A: 180, B: 290, C: 520 } }),
        B('BC33[78]', 'BC337', 'N', 'CBE', 250, 5e-11), B('BC32[78]', 'BC327', 'P', 'CBE', 250, 5e-11),
        B('BC10[789]', 'BC107', 'N', 'EBC', 290),
        B('S8050|SS8050.*TO-?92', 'S8050', 'N', 'EBC', 200, 5e-11), B('S8550|SS8550.*TO-?92', 'S8550', 'P', 'EBC', 200, 5e-11),
        B('(S|SS)9012', 'S9012', 'P', 'EBC', 180, 3e-11), B('(S|SS)9013', 'S9013', 'N', 'EBC', 180, 3e-11), B('(S|SS)9014', 'S9014', 'N', 'EBC', 280), B('(S|SS)9015', 'S9015', 'P', 'EBC', 280),
        B('(S|SS)9018', 'S9018', 'N', 'EBC', 100), B('MPSA42', 'MPSA42', 'N', 'EBC', 80), B('MPSA92', 'MPSA92', 'P', 'EBC', 80),
        B('MPSA0[56]', 'MPSA06', 'N', 'EBC', 150, 3e-11), B('MPSA5[56]', 'MPSA56', 'P', 'EBC', 150, 3e-11),
        // --- 中くらい・大電力
        B('BD13[579]', 'BD139', 'N', 'ECB', 100, 1e-10), B('BD1(36|38|40)', 'BD140', 'P', 'ECB', 100, 1e-10),
        B('TIP29|TIP31', 'TIP31', 'N', 'BCE', 50, 1e-9), B('TIP30|TIP32', 'TIP32', 'P', 'BCE', 50, 1e-9),
        B('TIP41', 'TIP41', 'N', 'BCE', 50, 3e-9), B('TIP42', 'TIP42', 'P', 'BCE', 50, 3e-9),
        B('2N3055|MJ15003', '2N3055', 'N', 'BEC', 50, 1e-8), B('MJ2955', 'MJ2955', 'P', 'BEC', 50, 1e-8), B('TIP3055', 'TIP3055', 'N', 'BCE', 50, 1e-8), B('TIP2955', 'TIP2955', 'P', 'BCE', 50, 1e-8),
        B('MJE1300[3579]', 'MJE13003', 'N', 'BCE', 20, 1e-10),
        // --- ダーリントン
        B('TIP12[012]', 'TIP122', 'N', 'BCE', 2000, 1e-9, { dar: true }), B('TIP12[567]', 'TIP127', 'P', 'BCE', 2000, 1e-9, { dar: true }),
        B('MPSA1[34]', 'MPSA13', 'N', 'EBC', 10000, 1e-11, { dar: true }), B('BC517', 'BC517', 'N', 'CBE', 30000, 1e-11, { dar: true }), B('BC516', 'BC516', 'P', 'CBE', 30000, 1e-11, { dar: true }),
        B('BD679|BD681', 'BD679', 'N', 'ECB', 2000, 1e-10, { dar: true }), B('BD680|BD682', 'BD680', 'P', 'ECB', 2000, 1e-10, { dar: true }),
        // --- 表面実装（SOT-23: 1 = B、2 = E、3 = C）
        B('MMBT2222|PMBT2222|SMBT2222|KST2222', 'MMBT2222', 'N', 'BEC', 200, 3e-11), B('MMBT2907|PMBT2907', 'MMBT2907', 'P', 'BEC', 200, 3e-11),
        B('MMBT3904|PMBT3904|SMBT3904', 'MMBT3904', 'N', 'BEC', 200), B('MMBT3906|PMBT3906|SMBT3906', 'MMBT3906', 'P', 'BEC', 200),
        B('MMBT5551', 'MMBT5551', 'N', 'BEC', 120), B('MMBT5401', 'MMBT5401', 'P', 'BEC', 120), B('MMBTA42', 'MMBTA42', 'N', 'BEC', 80), B('MMBTA92', 'MMBTA92', 'P', 'BEC', 80),
        B('BC84[6-9]|BC850', 'BC847', 'N', 'BEC', 290, 1e-11, { rank: { A: 180, B: 290, C: 520 } }), B('BC85[6-9]|BC860', 'BC857', 'P', 'BEC', 290, 1e-11, { rank: { A: 180, B: 290, C: 520 } }),
        B('BC81[78]', 'BC817', 'N', 'BEC', 250, 5e-11), B('BC80[78]', 'BC807', 'P', 'BEC', 250, 5e-11),
        B('SS8050', 'SS8050', 'N', 'BEC', 200, 5e-11), B('SS8550', 'SS8550', 'P', 'BEC', 200, 5e-11),
        // --- 抵抗入り（デジタルトランジスタ）。r1 = ベースに直列、r2 = ベースとエミッタの間
        ...[['113Z', 1, 10], ['114E', 10, 10], ['114Y', 10, 47], ['114T', 10, 0], ['123E', 2.2, 2.2], ['123J', 2.2, 47], ['123Y', 2.2, 10], ['124E', 22, 22], ['124X', 22, 47], ['143E', 4.7, 4.7], ['143Z', 4.7, 47], ['143X', 4.7, 10], ['143T', 4.7, 0], ['144E', 47, 47], ['144W', 47, 22], ['115E', 100, 100]]
            .flatMap(([n, r1, r2]) => [B(`DTC${n}|DTD${n}`, `DTC${n}`, 'N', 'BEC', 200, 1e-11, { r1, r2 }), B(`DTA${n}|DTB${n}`, `DTA${n}`, 'P', 'BEC', 200, 1e-11, { r1, r2 })]),
        ...[[1, 4.7, 4.7], [2, 10, 10], [3, 22, 22], [4, 47, 47], [5, 2.2, 47], [6, 4.7, 47]]
            .flatMap(([n, r1, r2]) => [B(`RN140${n}`, `RN140${n}`, 'N', 'BEC', 200, 1e-11, { r1, r2 }), B(`RN240${n}`, `RN240${n}`, 'P', 'BEC', 200, 1e-11, { r1, r2 })]),
        // --- 型番を決めていない記号（KiCad の Q_NPN_BCE、NPN など）。足の並びは基板のとおり
        B('Q_NPN|NPN', 'NPN', 'N', null, 200), B('Q_PNP|PNP', 'PNP', 'P', null, 200),
    ];

    // ---------------------------------------------------------------- MOSFET と JFET
    // [型番, 名前, 'N' / 'P', 足 1〜3, しきい値 [V], k [mA/V²], 入力容量 [pF]]。k = 1 ÷ (Rds(on) × (Vgs − しきい値))。寄生ダイオード（ソース → ドレイン）が入る
    const k = (ohm, vgs, vth) => 1000 / (ohm * (vgs - vth));
    const F = (re, name, pol, pins, vth, ohm, vgs, ciss, x = {}) => ({ re: new RegExp('^(' + re + ')'), name, pol, pins, vth, k: x.k ?? k(ohm, vgs, vth), ciss, body: true, ...x });
    const FET = [
        // N チャネル、小信号（2N7000 と 2N7002 は sim/packet_sim.js の DEFAULTS.nmos。ここには足の並びだけのために置く）
        F('2N7000', '2N7000', 'N', 'SGD', 2.1, 2, 5, 20, { k: 170, base: true }), F('2N7002|NX7002|T2N7002|DMN6[17]|MMBF170', '2N7002', 'N', 'GSD', 2.1, 2, 5, 20, { k: 170, base: true }),
        F('BS170', 'BS170', 'N', 'DGS', 2.1, 2, 5, 24), F('BSS138|BSN20|BSS123', 'BSS138', 'N', 'GSD', 1.3, 2, 5, 27), F('2SK4017', '2SK4017', 'N', 'GDS', 1.8, 0.09, 5, 730),
        F('(2S)?K1062', '2SK1062', 'N', 'GSD', 2, 0.8, 5, 55), F('(2S)?K2232', '2SK2232', 'N', 'GDS', 1.4, 0.05, 5, 1000), F('(2S)?K2796', '2SK2796', 'N', 'GDS', 1.5, 0.15, 5, 180),
        F('2SK3019', '2SK3019', 'N', 'GSD', 1.2, 5, 4, 13),
        F('AO3400|DMN3404|DMG3404|DMG3402|DMN30', 'AO3400A', 'N', 'GSD', 1.0, 0.027, 4.5, 630), F('SI2302|TSM2302|DMG2302|DMN20', 'SI2302', 'N', 'GSD', 0.9, 0.05, 4.5, 300), F('IRLML6244|IRLML0030|IRLML2502', 'IRLML6244', 'N', 'GSD', 0.9, 0.024, 4.5, 700),
        // N チャネル、パワー（IRL = 5 V で開く、IRF = 10 V 必要。3.3 V や 5 V では開ききらないのが見える）
        F('IRLZ44|IRLIZ44', 'IRLZ44N', 'N', 'GDS', 1.6, 0.025, 5, 1700), F('IRLZ34', 'IRLZ34N', 'N', 'GDS', 1.6, 0.046, 5, 880), F('IRLZ24', 'IRLZ24', 'N', 'GDS', 1.6, 0.08, 5, 480), F('IRLB8721', 'IRLB8721', 'N', 'GDS', 1.8, 0.016, 4.5, 1077), F('IRLB3034', 'IRLB3034', 'N', 'GDS', 1.8, 0.002, 4.5, 10300), F('IRL540', 'IRL540N', 'N', 'GDS', 1.6, 0.053, 5, 1800), F('IRL520', 'IRL520N', 'N', 'GDS', 1.6, 0.22, 5, 440),
        F('IRFZ44', 'IRFZ44N', 'N', 'GDS', 3.2, 0.0175, 10, 1470), F('IRF540', 'IRF540N', 'N', 'GDS', 3.2, 0.044, 10, 1960), F('IRF530', 'IRF530N', 'N', 'GDS', 3.2, 0.09, 10, 920), F('IRF520', 'IRF520N', 'N', 'GDS', 3.2, 0.2, 10, 330), F('IRF510', 'IRF510', 'N', 'GDS', 3.2, 0.54, 10, 180),
        F('IRF3205', 'IRF3205', 'N', 'GDS', 3.2, 0.008, 10, 3247), F('IRF740', 'IRF740', 'N', 'GDS', 3.2, 0.55, 10, 1400), F('IRF840', 'IRF840', 'N', 'GDS', 3.2, 0.85, 10, 1300), F('IRF1404', 'IRF1404', 'N', 'GDS', 3.2, 0.004, 10, 5669), F('BUZ11', 'BUZ11', 'N', 'GDS', 3, 0.04, 10, 1500),
        // P チャネル（値は大きさで書く）
        F('BS250', 'BS250', 'P', 'DGS', 2.5, 9, 10, 60), F('BSS84', 'BSS84', 'P', 'GSD', 1.7, 8, 5, 30), F('AO3401|DMP3099|DMG23|DMP30', 'AO3401A', 'P', 'GSD', 0.9, 0.06, 4.5, 650), F('SI2301|TSM2301|DMG2301|DMP20', 'SI2301', 'P', 'GSD', 0.9, 0.1, 4.5, 400),
        F('IRLML640[12]|IRLML6402', 'IRLML6402', 'P', 'GSD', 0.8, 0.065, 4.5, 633), F('IRLML5203|IRLML9301', 'IRLML5203', 'P', 'GSD', 1.8, 0.1, 10, 510), F('FDN340P|FDN358P|NTR4101P|NTR2101P', 'FDN340P', 'P', 'GSD', 0.8, 0.07, 4.5, 779),
        F('IRF9540', 'IRF9540N', 'P', 'GDS', 3.2, 0.117, 10, 1300), F('IRF9520', 'IRF9520', 'P', 'GDS', 3.2, 0.48, 10, 350), F('IRF9530', 'IRF9530', 'P', 'GDS', 3.2, 0.2, 10, 760), F('IRF9Z34', 'IRF9Z34N', 'P', 'GDS', 3.2, 0.1, 10, 620), F('IRF9Z24', 'IRF9Z24', 'P', 'GDS', 3.2, 0.175, 10, 350), F('IRF4905', 'IRF4905', 'P', 'GDS', 3.2, 0.02, 10, 3400), F('FQP27P06', 'FQP27P06', 'P', 'GDS', 3.2, 0.07, 10, 1100), F('(2S)?J377', '2SJ377', 'P', 'GDS', 1.4, 0.19, 5, 630),
        // N チャネルの JFET（しきい値がマイナス。k = 2·Idss ÷ Vp²）。ゲートのダイオードが入る
        F('(2S)?K170|LSK170', '2SK170', 'N', 'DGS', -0.45, 0, 0, 30, { k: 2 * 6 / 0.45 ** 2, body: false, jfet: true }), F('(2S)?K30(?!\\d)|(2S)?K30A', '2SK30A', 'N', 'SGD', -1.2, 0, 0, 8, { k: 2 * 2 / 1.2 ** 2, body: false, jfet: true }),
        F('(2S)?K208', '2SK208', 'N', 'DSG', -1.2, 0, 0, 8, { k: 2 * 2 / 1.2 ** 2, body: false, jfet: true }), F('J201|MMBFJ201', 'J201', 'N', 'DSG', -0.7, 0, 0, 5, { k: 2 * 0.6 / 0.7 ** 2, body: false, jfet: true }),
        F('2N5457|2N5458', '2N5457', 'N', 'DSG', -1.8, 0, 0, 5, { k: 2 * 3 / 1.8 ** 2, body: false, jfet: true }), F('2N5484|2N5485|2N5486', '2N5485', 'N', 'DSG', -2.2, 0, 0, 5, { k: 2 * 7 / 2.2 ** 2, body: false, jfet: true }), F('2N3819', '2N3819', 'N', 'DGS', -3, 0, 0, 8, { k: 2 * 10 / 9, body: false, jfet: true }),
        // 型番を決めていない記号
        F('Q_NMOS|NMOS', 'NMOS', 'N', null, 1.6, 0.1, 5, 200), F('Q_PMOS|PMOS', 'PMOS', 'P', null, 1.6, 0.1, 5, 200),
    ];

    // ---------------------------------------------------------------- ダイオード
    // is [mA]、n = 理想係数、cj [pF]、vz = ツェナー電圧、rz [kΩ]
    const D = (re, name, is, n, cj, x = {}) => ({ re: new RegExp('^(' + re + ')'), label: name, is, n, cj, ...x });
    const DIODE = [
        D('1S1588|1N4148|1N4448|1N914|1SS133|1SS178|1S2473|1S2076|1S1555|LL4148|BAV21|BAS16|BAV19|BAV20', '1S1588', 3.3e-6, 1.9, 4),
        D('1N400[1-7]|1N5391|S1[A-M]$|M7$|US1M|SM400\\d|10E[1-9]|10DDA\\d+', '1N4001', 5e-6, 1.9, 15), D('1N540\\d|S3[A-M]$|P600', '1N5408', 2e-5, 1.9, 40), D('UF400\\d|FR10\\d|HER10\\d|1N493\\d|BA159', 'UF4007', 5e-6, 1.9, 12), D('6A\\d+|10A\\d+', '6A10', 5e-5, 1.9, 80),
        // ショットキー（1 A で 0.45 V、小信号のものは 1 mA で 0.25〜0.3 V）
        D('1N581[789]|SB1[2-6]0|SR1[2-6]0|SS1[2-6]|MBR1[2-6]0|MBRS1[2-6]0|B5819|11EQS\\d+|1S4|SK1[2-6]|RB160|CUS0[2-9]', '1N5819', 3e-3, 1.2, 60), D('1N582[012]|SB[35]\\d0|SR[35]\\d0|SS[35][2-6]|MBR[37]45|MBR20\\d+|SK3[2-6]|31DQ0\\d', '1N5822', 2e-2, 1.15, 150),
        D('BAT85|BAT8[1-6]|BAT4[1-6]|BAT54|1N571[12]|1SS106|1SS108|1SS154|SD10[13]|BAS70|RB751|BAT60', 'BAT43', 1e-4, 1.15, 8),
        D('1N60|1N34|1N270|OA9[0-5]|OA47|1K60|1S34|AA11\\d', '1N60', 6e-4, 1.3, 1),
    ];
    // ツェナー: 型番 → 電圧。1N47xx（1 W）と 1N52xx（0.5 W）は表、BZX などは型番の中の電圧を読む
    const Z47 = [3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1, 10, 11, 12, 13, 15, 16, 18, 20, 22, 24, 27, 30, 33, 36, 39, 43, 47, 51, 56, 62, 68, 75, 82, 91, 100];
    const Z52 = [2.4, 2.5, 2.7, 2.8, 3, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6, 6.2, 6.8, 7.5, 8.2, 8.7, 9.1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 27, 28, 30, 33, 36, 39, 43, 47, 51];
    function zenerVolt(v) {
        let m = /^(?:1N|MMSZ|BZT52-)?47([2-6]\d)A?/.exec(v);
        if (m && /^1N47/.test(v) && +m[1] >= 28 && +m[1] <= 64) return Z47[+m[1] - 28];
        m = /^(?:1N|MMSZ|MMBZ)52(\d\d)/.exec(v);
        if (m && +m[1] >= 21 && +m[1] <= 62) return Z52[+m[1] - 21];
        // BZX55C5V1、BZX79-C12、BZT52C3V3、RD5.1E、HZ5.1、GDZ5V1、ZENER_5.1V …: 系列の名前を取り除いた残りの、はじめの電圧
        m = /^(?:BZ[XTVY]\d\d|GDZJ?|HZ|RD|UDZS?|MTZJ?|DZ|ZD|D?_?ZENER|ZPD|ZPY|MM3Z|TZX|05Z|02CZ)[-_/]*[ABC]?(\d{1,2})(?:[V.](\d{1,2}))?/.exec(v);
        if (m) return parseFloat(`${m[1]}.${m[2] || 0}`);
        m = /^(\d{1,2})(?:\.(\d+))?V(\d*)(ZENER|Z|$)/.exec(v);                 // 値に電圧だけを書いたもの（5.1V、5V1）。フットプリントが D_ のときだけ呼ばれる
        if (m) return parseFloat(`${m[1]}.${m[2] || m[3] || 0}`);
        return null;
    }
    function diodeOf(value) {
        const v = up(value), d = find(DIODE, v);
        if (d) return d;
        const vz = zenerVolt(v);
        // 5 V あたりがいちばん「角」が立ち、低い電圧ほどなだらか = 直列抵抗が大きい
        if (vz > 0 && vz < 110) return { label: `ツェナー ${vz} V`, is: 3.3e-6, n: 1.9, cj: 50, vz, rz: vz < 4 ? 0.03 : vz < 5 ? 0.015 : 0.005 };
        return null;
    }

    // ---------------------------------------------------------------- LED。色 → 順方向電圧（10 mA のとき）と、画面の色
    const LED = [
        [/IR|INFRA|赤外/, { label: '赤外線', vf: 1.25, on: 'violet-300', off: 'slate-300' }],
        [/BLUE|青|(^|[^A-Z])BLU?($|[^A-Z])/, { label: '青', vf: 3.1, on: 'blue-500', off: 'blue-200' }], [/WHITE|白|(^|[^A-Z])WHT?($|[^A-Z])/, { label: '白', vf: 3.1, on: 'yellow-50', off: 'slate-100' }],
        [/PURE.?GREEN|EMERALD|純緑/, { label: '純緑', vf: 3.0, on: 'emerald-400', off: 'emerald-100' }], [/YELLOW.?GREEN|黄緑/, { label: '黄緑', vf: 2.1, on: 'lime-400', off: 'lime-200' }], [/GREEN|緑|(^|[^A-Z])GRN?($|[^A-Z])/, { label: '緑', vf: 2.1, on: 'green-400', off: 'emerald-200' }],
        [/YELLOW|黄|(^|[^A-Z])YEL?($|[^A-Z])/, { label: '黄', vf: 2.0, on: 'yellow-400', off: 'amber-100' }], [/ORANGE|AMBER|橙/, { label: '橙', vf: 2.0, on: 'orange-400', off: 'orange-200' }], [/PINK|PURPLE|UV|VIOLET|紫|桃/, { label: '紫', vf: 3.2, on: 'fuchsia-400', off: 'fuchsia-200' }],
        [/RED|赤/, { label: '赤', vf: 2.0, on: 'red-500', off: 'rose-300' }],
    ];
    const ledOf = (value) => LED.find(([re]) => re.test(up(value)))?.[1] ?? null;

    // ---------------------------------------------------------------- 抵抗が変わるセンサー（画面のつまみで動かす。0 = 左端、1 = 右端。間は対数）
    const SENSOR = [
        { re: /^GL55|^MI527|^MI5|^LDR|^CDS|PHOTORES|^GM55|^VT\d|^NSL|光/, lib: /LDR|PhotoRes|R_Photo/i, label: '明るさ', at0: 1000, at1: 0.5, pos: 0.5 },      // 暗い 1 MΩ → 明るい 0.5 kΩ
        { re: /THERMISTOR|^NTC|^MF52|^103(AT|JT|F)|^SEMITEC|温度|サーミスタ/, lib: /Thermistor|R_NTC|NTC/i, label: '温度', at0: 33, at1: 1.7, pos: 0.36 },        // 10 kΩ @ 25 ℃、B = 3950: 0 ℃ で 33 kΩ、70 ℃ で 1.7 kΩ
        { re: /^FSR|圧力/, lib: /FSR/i, label: '力', at0: 1000, at1: 0.3, pos: 0.2 },
    ];
    function sensorOf(value, lib) {
        const v = up(value), s = SENSOR.find((x) => x.re.test(v)) ?? SENSOR.find((x) => x.lib.test(String(lib ?? '')));
        return s ?? null;
    }
    const sensorR = (s, pos) => s.at0 * (s.at1 / s.at0) ** Math.min(1, Math.max(0, pos));

    // ---------------------------------------------------------------- 鳴り物、モーター、電球（抵抗として流れる電流だけを見る。音や回転そのものは計算しない）
    const LOAD = [
        { re: /圧電|PIEZO|^PKM|^PS12|^SPT|^PASSIVE/, lib: /Piezo|PS1240|PKM/i, label: '圧電ブザー（他励）', r: 1, c: 15000 },
        { re: /SPEAKER|スピーカ|^SP\d|^\d+(OHM|Ω)/, lib: /Speaker/i, label: 'スピーカー', r: 0.008 },
        { re: /BUZZ|^SFM|^UDB|^PB\d|^HXD|^TMB|^MCKPI|ブザー/, lib: /Buzzer|Beeper/i, label: 'ブザー（自励）', r: 0.2 },
        { re: /MOTOR|^FA-?130|^RE-?280|モータ/, lib: /Motor/i, label: 'DC モーター', r: 0.015 },
        { re: /^LAMP|BULB|豆電球/, lib: /^Lamp|Bulb/i, label: '電球', r: 0.01 },
        { re: /SOLENOID|ソレノイド/, lib: /Solenoid/i, label: 'ソレノイド', r: 0.02 },
    ];
    // 名前の無い 2 本足だけ（コネクタに MOTOR と書いたものも、ここに入る）
    const loadOf = (value, lib) => { const v = up(value); return LOAD.find((x) => x.lib.test(String(lib ?? '').split(':').pop())) ?? LOAD.find((x) => x.re.test(v)) ?? null; };

    // ---------------------------------------------------------------- リレー。coil = コイルの 2 本、contacts = [[共通, 接点, 'NO' か 'NC'], ...]、ohm = 5 V 品のコイルの抵抗（電圧の 2 乗に比例させる）
    const RELAY = [
        { re: /SRD|^JQC-?3F|^T73|^HK4100|SONGLE/, lib: /SANYOU_SRD|SRD_?Series|Songle/i, label: 'SRD', coil: ['2', '5'], contacts: [['1', '3', 'NO'], ['1', '4', 'NC']], ohm: 0.07 },
        { re: /^G5V-?1(?!\d)/, lib: /G5V-1(?!\d)/i, label: 'G5V-1', coil: ['2', '9'], contacts: [['5', '10', 'NO'], ['5', '1', 'NC'], ['6', '10', 'NO'], ['6', '1', 'NC']], ohm: 0.167 },
        { re: /^G5V-?2|^HFD2|^TQ2|^G6[KSH]|^DS2Y/, lib: /G5V-2|HFD2|DPDT_Omron_G5V/i, label: 'G5V-2', coil: ['1', '16'], contacts: [['4', '8', 'NO'], ['4', '6', 'NC'], ['13', '9', 'NO'], ['13', '11', 'NC']], ohm: 0.05 },
        { re: /^G5LE/, lib: /G5LE/i, label: 'G5LE-1', coil: ['2', '5'], contacts: [['1', '3', 'NO'], ['1', '4', 'NC']], ohm: 0.063 },
        { re: /./, lib: /Relay/i, label: 'リレー', coil: ['A1', 'A2'], contacts: [['11', '14', 'NO'], ['11', '12', 'NC'], ['21', '24', 'NO'], ['21', '22', 'NC'], ['13', '14', 'NO']], ohm: 0.1 },
    ];
    function relayOf(value, lib, pads = []) {
        const v = up(value), l = String(lib ?? ''), has = (n) => pads.some((p) => p.num === n);
        if (!/Relay/i.test(l) && !RELAY.slice(0, 4).some((x) => x.re.test(v))) return null;
        const R = has('A1') && has('A2') ? RELAY[4] : RELAY.slice(0, 4).find((x) => x.re.test(v)) ?? RELAY.slice(0, 4).find((x) => x.lib.test(l));
        if (!R || !R.coil.every(has)) return null;
        const m = /(?:^|[^\d])0?(3|5|6|9|12|24|48)\s*V?(?:DC)?(?:[^\d]|$)/.exec(v.replace(/^[A-Z]+\d*[A-Z]*-?\d*(?=-|_|\s)/, '')) ?? /-0?(3|5|6|9|12|24|48)/.exec(v);
        const volt = m ? +m[1] : 5;
        return { ...R, volt, coilK: R.ohm * (volt / 5) ** 2, contacts: R.contacts.filter(([a, b]) => has(a) && has(b)) };
    }

    // ---------------------------------------------------------------- フォトカプラ。a / k = LED、c / e = 受光側、ctr = 変換効率
    const OPTO = [
        { re: /^(PC|LTV|EL|TLP|K|CT|KPC|HCPL-?|SFH6)?(817|357|1010|785|781|621|521|627|123|627|281|185|290|291|385)(?!\d)/, label: 'PC817', a: '1', k: '2', e: '3', c: '4', ctr: 1 },
        { re: /^4N(25|26|27|28|35|36|37)|^CNY17|^MCT2|^IL1/, label: '4N35', a: '1', k: '2', e: '4', c: '5', ctr: 0.7 },
    ];
    const optoOf = (value) => find(OPTO, up(value)) ?? null;

    // ---------------------------------------------------------------- 7 セグメント LED。足の名前（A〜G、DP、CC / CA）で決める。名前が無ければ、型番の表
    const SEG7 = [
        // 中央の上下（3 番と 8 番）が共通の 10 ピン。いちばん多い並び
        { re: /5161A|5161B|C-?551|A-?551|C-?56|A-?56|LTS-?(4|5|6)|OSL1056|OSL4|SL-?1255|D1[4-9]?8|5611|5621|HDSP-?5|SM4205/, pins: { 1: 'E', 2: 'D', 3: 'COM', 4: 'C', 5: 'DP', 6: 'B', 7: 'A', 8: 'COM', 9: 'F', 10: 'G' } },
        { re: /HDSP-?(7|A)|LTS-?3/, pins: { 1: 'COM', 2: 'F', 3: 'G', 4: 'E', 5: 'D', 6: 'COM', 7: 'DP', 8: 'C', 9: 'B', 10: 'A' } },
    ];
    // 戻り値 { segs: { A: 足, ... }, com: [足...], ca: アノード共通か } か null
    function seg7Of(value, lib, pads) {
        const v = up(value), l = String(lib ?? '');
        if (!/7.?SEG|Display_7Segment/i.test(l + ' ' + v) && !SEG7.some((x) => x.re.test(v))) return null;
        const nm = (p) => String(p.func ?? '').toUpperCase().replace(/[.\s~{}]|_\d+$/g, '');
        const segs = {}, com = [];
        let ca = null;
        for (const p of pads) {
            const f = nm(p);
            if (/^[A-G]$|^DP$/.test(f)) segs[f] ??= p.num;
            else if (/^(CA|ANODE)/.test(f)) { ca = true; com.push(p.num); } else if (/^(CC|CK|CATHODE)/.test(f)) { ca = false; com.push(p.num); }
        }
        if (Object.keys(segs).length < 7) {
            const T = SEG7.find((x) => x.re.test(v)) ?? (pads.length >= 10 ? SEG7[0] : null);
            if (!T) return null;
            com.length = 0;
            for (const [n, s] of Object.entries(T.pins)) if (s === 'COM') com.push(n); else segs[s] = n;
        }
        ca ??= /5161B|5621B|5611B|A-?551|A-?56|(LTS|OSL)[-\d]*.*(CA|A$)|ANODE|HDSP-?[57A]\d*[01]$/.test(v);
        return { segs, com, ca };
    }

    // ---------------------------------------------------------------- 電池と電源。値 → 電圧（読めなければ null）
    const CELLS = [[/CR20(16|25|32)|CR1\d{3}|CR2(?!\d)|CR123/, 3], [/LR44|SR44|AG13/, 1.5], [/6F22|6LR61|006P|PP3/, 9], [/18650|14500|LI-?ION|LIPO|リチウム/, 3.7], [/NI-?MH|ENELOOP/, 1.2], [/23A|A23/, 12]];
    function voltOf(value) {
        const v = up(value);
        const m = /(\d+(?:\.\d+)?)V(\d)?/.exec(v);
        if (m) return m[2] && !m[1].includes('.') ? parseFloat(`${m[1]}.${m[2]}`) : parseFloat(m[1]);
        const c = CELLS.find(([re]) => re.test(v));
        const n = /(\d)\s*X|X\s*(\d)|(\d)本/.exec(v);
        if (c) return c[1] * (n && !/CR|9V|006P/.test(v) ? +(n[1] ?? n[2] ?? n[3]) : 1);
        if (/(^|[^A-Z]|X)(AAA?|UM-?[34]|単[1-4])/.test(v)) return 1.5 * (n ? +(n[1] ?? n[2] ?? n[3]) : 1);
        return null;
    }

    // 足の名前（B / C / E、G / D / S）→ パッド。基板の pinfunction が無ければ、型番の足の並びで
    function pinOf(fp, names, pins) {
        const nm = (p) => String(p.func ?? '').toUpperCase().replace(/_?\d+$/, '');
        const out = {};
        for (const n of names) out[n] = fp.pads.find((p) => nm(p) === n && p.net) ?? fp.pads.find((p) => nm(p) === n);
        if (names.some((n) => out[n])) return out;
        if (pins) names.forEach((n) => { const i = pins.indexOf(n); out[n] = i < 0 ? undefined : fp.pads.find((p) => p.num === String(i + 1)); });
        return out;
    }
    // 基板の足の並びが、型番の実物と違うとき、その説明（無ければ null）。実物の並びが分かっているリード部品だけ
    function pinoutNote(fp) {
        const lib = String(fp.lib ?? ''), v = up(fp.value), d = find(BJT, v) ?? find(FET, v);
        if (!d?.pins || !/TO-(92|126|220|247|3P)/i.test(lib) || /_(DCB|BCE|CBE|EBC|ECB)/.test(lib)) return null;
        const nm = (n) => String(fp.pads.find((p) => p.num === n)?.func ?? '').toUpperCase().replace(/_?\d+$/, '');
        const got = ['1', '2', '3'].map(nm).join('');
        return /^[BCEGDS]{3}$/.test(got) && got !== d.pins && [...got].sort().join('') === [...d.pins].sort().join('')
            ? `${fp.ref}（${fp.value}）は、基板の足の並び（1〜3 番 = ${[...got].join('・')}）が、実物の ${d.name}（${[...d.pins].join('・')}）と違う。このままはんだ付けすると動かない` : null;
    }
    const bjtOf = (value) => {
        const v = up(value), d = find(BJT, v);
        if (!d) return null;
        const r = d.rank && Object.entries(d.rank).sort((a, b) => b[0].length - a[0].length).find(([s]) => new RegExp(`\\d[-_(]?${s}\\)?$`).test(v));
        return r ? { ...d, hfe: r[1] } : d;
    };
    const fetOf = (value) => find(FET, up(value)) ?? null;

    global.SimParts = { BJT, FET, DIODE, LED, SENSOR, LOAD, RELAY, OPTO, SEG7, bjtOf, fetOf, diodeOf, zenerVolt, ledOf, sensorOf, sensorR, loadOf, relayOf, optoOf, seg7Of, voltOf, pinOf, pinoutNote };
    if (typeof module !== 'undefined' && module.exports) module.exports = global.SimParts;
})(typeof window !== 'undefined' ? window : globalThis);
