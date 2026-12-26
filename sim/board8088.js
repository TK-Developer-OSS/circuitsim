// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 8088 のボード（KiCad の基板 / ネットリストから読んだもの）を、シミュレータに載せる形にする部分と、その ROM に入れる確認用のプログラム。
// 画面（index.html の board=i8088）と、確認の式（tools/check_8088.js）の両方がここを使う。
//   Board8088.program()            → { rom（32768 語）, bytes, stop（OK のあとの HLT の番地）, want（FT245 から出るはずの文字） }
//   Board8088.prepare(footprints, { reset }) → { fps（回路に載せる部品）, subst（代わりにした部品）, dropped（モデルが無くて載せない部品） }
//   Board8088.loadCard(bytes) / romOf(bytes) → 外から持ってきた CF カードの中身と ROM を載せる（tizix の BIOS など）
//   Board8088.cardImage()          → CF カードの中身（セクタ s の i 番目のバイト = (s × 37 + i × 11 + (i >> 8)) & FFh）
// 回路は KiCad のまま。モデルのある部品だけを載せ、次のものは代わりの部品にする:
//   X1 + U2（9.8304 MHz を 74LS161 で 2 分周）→ 4.9152 MHz の発振器を CPU_CLK へ直接
//   J6（CF カードの変換基板）→ CF カードのモデル。U15（秋月の FT245 モジュール）→ FT245 のモデル。どちらも +5V は別の足で入れる
//   U13（PIC12F683）→ 電源投入から 50 µs の間だけ RESET を High にする部品。BSS138 → 2N7000 のモデル
//   タイマ割り込みの回路（PIC → 74HC74 → ダイオード → INTR、/INTA で解除）→ U13 の代わりの部品がまとめて引き受ける（10 ms ごと。仮の値）
// プログラム（F000:8000 から。リセットの番地 FFFF0h からここへ飛ぶ）:
//   スタックを RAM に置く → "BOOT" を FT245 へ出す → CF の BSY 明けを待つ → ドライブ選択 → 8 ビットモード（SET FEATURES 01h）→ IDENTIFY を RAM の 1000h へ読む
//   → 型番の先頭 20 文字とセクタ数（16 進）を出す → 読んだ 512 バイトを LBA 9 へ書く → LBA 9 を RAM の 1400h へ読み戻す → REPE CMPSB で比べる → "OK" か "NG" を出して HLT
(function (global) {
    'use strict';
    // CF は PC 標準の 1F0h〜1F7h（CS0 = 74LS138 の O7。2026-12-20 に回路図を O0 = 100h から直した）
    const CFB = 0x1f0, COM = 0x3f8, BUF = 0x1000, BUF2 = 0x1400;

    function program() {
        const SimI88 = global.SimI88;
            // 機械語。右は同じ行の命令
        const a = SimI88.asm(0x8000);
        const outb = (port, v) => a.w(0xba, port).db(0xb0, v, 0xee);          // mov dx,port / mov al,v / out dx,al
        const puts = (label) => a.w(0xbe, label).rel16(0xe8, 'puts');         // mov si,label / call puts
        const jnzFar = (label) => a.db(0x74, 0x03).rel16(0xe9, label);        // jz +3 / jmp label
        a.at('start').db(0xfa).db(0x31, 0xc0).db(0x8e, 0xd0).w(0xbc, 0x8000).db(0x8e, 0xd8).db(0x8e, 0xc0).db(0xfc);       // cli / xor ax,ax / mov ss,ax / mov sp,8000h / mov ds,ax / mov es,ax / cld
        puts('m_boot');
        a.rel16(0xe8, 'cf_ready');
        outb(CFB + 6, 0xe0);                                                  // ドライブ 0、LBA
        a.rel16(0xe8, 'cf_ready');
        outb(CFB + 1, 0x01); outb(CFB + 7, 0xef);                             // SET FEATURES 01h = 8 ビット転送
        a.rel16(0xe8, 'cf_ready').db(0xa8, 0x01); jnzFar('fail');             // test al,1（ERR）
        outb(CFB + 7, 0xec);                                                  // IDENTIFY
        a.rel16(0xe8, 'cf_drq').w(0xbf, BUF).rel16(0xe8, 'cf_read');          // mov di,BUF / call cf_read
        a.w(0xbe, BUF + 54).w(0xb9, 10);                                      // mov si,BUF+54 / mov cx,10      型番（1 語の中で上位のバイトが先）
        a.at('m1').db(0x8a, 0x44, 0x01).rel16(0xe8, 'putc').db(0x8a, 0x04).rel16(0xe8, 'putc').db(0x83, 0xc6, 0x02).rel8(0xe2, 'm1');   // mov al,[si+1] / call putc / mov al,[si] / call putc / add si,2 / loop m1
        puts('m_sec');
        a.w(0xa1, BUF + 122).rel16(0xe8, 'hex16').w(0xa1, BUF + 120).rel16(0xe8, 'hex16');      // mov ax,[語 61] / call hex16 / mov ax,[語 60] / call hex16
        puts('m_crlf');
        a.db(0xb0, 0x30).rel16(0xe8, 'cf_cmd9').rel16(0xe8, 'cf_drq');        // mov al,30h（書き）/ call cf_cmd9 / call cf_drq
        a.w(0xbe, BUF).w(0xb9, 512).w(0xba, CFB);                             // mov si,BUF / mov cx,512 / mov dx,CFB
        a.at('w1').db(0xac, 0xee).rel8(0xe2, 'w1');                           // lodsb / out dx,al / loop w1
        a.rel16(0xe8, 'cf_ready').db(0xa8, 0x01); jnzFar('fail');
        a.db(0xb0, 0x20).rel16(0xe8, 'cf_cmd9').rel16(0xe8, 'cf_drq');        // mov al,20h（読み）
        a.w(0xbf, BUF2).rel16(0xe8, 'cf_read');
        a.w(0xbe, BUF).w(0xbf, BUF2).w(0xb9, 512).db(0xf3, 0xa6); jnzFar('fail');      // mov si,BUF / mov di,BUF2 / mov cx,512 / repe cmpsb
        puts('m_ok');
        a.at('stop').db(0xf4).rel8(0xeb, 'stop');                             // hlt / jmp stop
        a.at('fail'); puts('m_ng'); a.at('stop2').db(0xf4).rel8(0xeb, 'stop2');
        // puts: CS:SI の文字列（0 で終わる）を出す
        a.at('puts').db(0x2e, 0xac).db(0x08, 0xc0).rel8(0x74, 'puts_e').rel16(0xe8, 'putc').rel8(0xeb, 'puts').at('puts_e').db(0xc3);   // cs lodsb / or al,al / jz / call putc / jmp puts / ret
        // putc: AL を FT245 へ出す。ステータス（COM + 5）の bit 5 が立つまで待つ
        a.at('putc').db(0x52, 0x50).w(0xba, COM + 5).at('p1').db(0xec, 0xa8, 0x20).rel8(0x74, 'p1').db(0x58).w(0xba, COM).db(0xee, 0x5a, 0xc3);   // push dx / push ax / mov dx / in al,dx / test al,20h / jz p1 / pop ax / mov dx / out dx,al / pop dx / ret
        // hex16 / hex8 / hex4: AX、AL、AL の下 4 ビットを 16 進で出す
        a.at('hex16').db(0x50, 0x88, 0xe0).rel16(0xe8, 'hex8').db(0x58);      // push ax / mov al,ah / call hex8 / pop ax
        a.at('hex8').db(0x50, 0xb1, 0x04, 0xd2, 0xe8).rel16(0xe8, 'hex4').db(0x58);    // push ax / mov cl,4 / shr al,cl / call hex4 / pop ax
        a.at('hex4').db(0x24, 0x0f, 0x04, 0x90, 0x27, 0x14, 0x40, 0x27).rel16(0xe9, 'putc');     // and al,0Fh / add al,90h / daa / adc al,40h / daa / jmp putc
        // CF: BSY が明けるまで待つ（AL = ステータス）、DRQ を待つ、512 バイトを ES:DI へ読む、LBA 9 の 1 セクタにコマンド AL を出す
        a.at('cf_ready').w(0xba, CFB + 7).at('r1').db(0xec, 0xa8, 0x80).rel8(0x75, 'r1').db(0xc3);           // mov dx / in al,dx / test al,80h / jnz r1 / ret
        a.at('cf_drq').w(0xba, CFB + 7).at('d1').db(0xec, 0x24, 0x88, 0x3c, 0x08).rel8(0x75, 'd1').db(0xc3);  // in al,dx / and al,88h / cmp al,08h / jnz d1 / ret
        a.at('cf_read').w(0xb9, 512).w(0xba, CFB).at('c1').db(0xec, 0xaa).rel8(0xe2, 'c1').db(0xc3);          // mov cx,512 / mov dx,CFB / in al,dx / stosb / loop c1 / ret
        a.at('cf_cmd9').db(0x50).w(0xba, CFB + 2).db(0xb0, 0x01, 0xee, 0x42, 0xb0, 0x09, 0xee, 0x42, 0x30, 0xc0, 0xee, 0x42, 0xee, 0x42, 0xb0, 0xe0, 0xee, 0x42, 0x58, 0xee, 0xc3);
        //   push ax / mov dx,CFB+2 / mov al,1 / out / inc dx / mov al,9 / out / inc dx / xor al,al / out / inc dx / out / inc dx / mov al,E0h / out / inc dx / pop ax / out / ret
        a.at('m_boot').str('BOOT\r\n').at('m_sec').str('\r\nSEC=').at('m_crlf').str('\r\n').at('m_ok').str('OK\r\n').at('m_ng').str('NG\r\n');
        const prog = a.bytes();
        const rom = new Uint32Array(32768).fill(0xff);
        rom.set(prog, 0);
        rom.set([0xea, 0x00, 0x80, 0x00, 0xf0], 0x7ff0);                      // FFFF0h: jmp F000:8000
        return { rom, bytes: prog, stop: a.label('stop'), want: 'BOOT\r\nCIRCUITSIM CF CARD  \r\nSEC=00000800\r\nOK\r\n' };
    }

    function cardImage() {
        const SimDev = global.SimDev, img = new Uint8Array(SimDev.CF.SECTORS * 512);
        for (let s = 0; s < SimDev.CF.SECTORS; s++) for (let i = 0; i < 512; i++) img[s * 512 + i] = (s * 37 + i * 11 + (i >> 8)) & 0xff;
        return img;
    }

    // CF カードに、中身（生のセクタ列）を入れる。カードの大きさは中身に合わせる（512 セクタ単位に切り上げ。最小 2048 セクタ）。回路を組む前に呼ぶ
    function loadCard(bytes) {
        const SimDev = global.SimDev, M = global.PacketSim.IC_MODELS.CFCARD;
        const sectors = Math.max(SimDev.CF.SECTORS, Math.ceil(bytes.length / 512 / 512) * 512);
        M.stateWords = SimDev.CF.HEAD + sectors * 128;
        M.lut = SimDev.cfTable(sectors);
        M.image = SimDev.cfImage(bytes, sectors);
        return sectors;
    }
    // ROM（32 KB のバイナリ。F8000h から）を、ROM の表の形にする
    const romOf = (bytes) => { const t = new Uint32Array(32768).fill(0xff); t.set(bytes.subarray(0, 32768)); return t; };

    function prepare(footprints, opt = {}) {
        const M = global.PacketSim.IC_MODELS, subst = [], dropped = [], fps = [];
        const gnd = footprints.some(f => f.pads.some(p => p.net === '/GND')) ? '/GND' : 'GND';       // ネットリストから作ったものは /GND、基板から読んだものは GND
        for (const src of footprints) {
            const fp = { ...src, pads: src.pads.map(p => ({ ...p, func: p.func.replace(/_\d+$/, '') })) };
            const to = (v, why) => { subst.push(`${fp.ref} ${fp.value} → ${v}（${why}）`); fp.value = v; };
            if (fp.ref === 'X1') { to('OSC8_4.9152MHz', '2 分周のあとのクロックを直接出す'); fp.pads.find(p => p.num === '5').net = 'CPU_CLK'; }
            else if (fp.ref === 'J6') { to('CFCARD', 'CF カードのモデル。+5V は別の足で入れる'); fp.pads.push({ num: 'VCC', net: '/VDD', func: 'VCC' }); }
            else if (fp.value === 'AKI-FT245') { subst.push(`${fp.ref} ${fp.value}: +5V は別の足で入れる（USB から電源をもらう形）`); fp.pads.push({ num: 'VCC', net: '/VDD', func: 'VCC' }); }
            else if (fp.ref === 'U13' && opt.reset !== false && opt.timer === false) to('PIC_RESET_50us', '電源投入から 50 µs の間だけ RESET を High にする部品（PIC のプログラムは動かさない）');
            else if (fp.ref === 'U13' && opt.reset !== false) {
                to('PIC_RESET_TIMER_10ms', '電源投入から 50 µs の間だけ RESET を High にし、そのあと 10 ms ごとに割り込みを要求する部品（74HC74 とダイオードの分も引き受ける。周期は仮の値）');
                fp.pads.push({ num: 'INTA', net: 'CPU_INTA', func: 'INTA' }, { num: 'INTR', net: 'CPU_INTR', func: 'INTR' });
            }
            // タイマ割り込みの回路（PIC の 2 番 → U19 74HC74 → D3 → INTR、/INTA → D4 → 74HC74 の解除）は、74HC74 とダイオードのモデルが無い。
            // PIC の代わりの部品が、その回路ごと引き受ける（INTR を直接出し、/INTA を直接見る）。opt.timer === false のときはタイマなし（INTR = Low）
            else if (fp.ref === 'R2' && fp.pads.some(p => p.net === 'CPU_INTR') && (opt.timer === false || opt.reset === false)) { subst.push('R2: INTR を GND 側へ（タイマなし。割り込みは入らない）'); for (const p of fp.pads) if (p.net !== 'CPU_INTR') p.net = gnd; }
            else if (fp.value === 'BSS138') { to('2N7000', '2N7000 のモデルで代える'); fp.lib = 'Package_TO_SOT_THT:TO-92_Inline'; }
            // U2（74LS161、X1 の 2 分周）と U19（74HC74、タイマ割り込み）は、モデルがあっても載せない。X1 が CPU_CLK を直接出し、タイマは U13 の代わりの部品が引き受ける
            if (fp.ref === 'U2' || fp.ref === 'U19') { dropped.push(`${fp.ref} ${fp.value}`); continue; }
            const lib = fp.lib.split(':')[1] ?? fp.lib;
            if (global.PacketSim.modelOf(fp.value) || /^(R_|LED_|SW_|TO-92)/.test(lib)) fps.push(fp); else dropped.push(`${fp.ref} ${fp.value}`);
        }
        return { fps, subst, dropped };
    }

    global.Board8088 = { program, prepare, cardImage, loadCard, romOf, CFB, COM, BUF, BUF2 };
})(typeof window !== 'undefined' ? window : globalThis);
