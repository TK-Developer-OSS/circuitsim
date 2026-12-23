// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// バスにつながる装置（中に手続きを持つ IC）の中身。高速版（sim/proc.js）と精密版（sim/engine.js）の両方が、同じ WGSL を組み込む。
//   6 = FIFO（FT245RL。USB の向こうの端末とバイトをやり取りする。受信と送信の輪を状態に持ち、JS が外から読み書きする）
//   7 = SD カード（SPI モード。中身は状態の配列に 1 語 4 バイトで持つ）
//   8 = 双方向のバスバッファ（74HC245。状態なし）
//   9 = CF カード（True IDE。40 ピンの IDE の足でつなぐ。中身は状態の配列に 1 語 4 バイトで持つ）
//   10 = バスサイクルを流す部品（8088 の最小モードの足とタイミングで、台本どおりに I/O とメモリのサイクルを出す。命令は実行しない。配線の確認用）
//   12 = 大きい RAM（AS6C4008、512 KB。番地が 19 本あるので、62256 の種類（3）とは足の並びが別）
//   （11 は 8088。中身は sim/i8088.js）
//   13 = 電源投入のリセット（始めの hold ns の間だけ出力を High にする。PIC などのリセット回路の代わり。出来事の版は時間を刻まないので使えない）
// 8〜12 は精密版（刻みの版）だけにある（6 の FIFO は、秋月のモジュール AKI-FT245 としても使う）。高速版（sim/proc.js）は Z80 の基板だけを扱うので、まだ教えていない。
// どちらも、状態は icState の X（種類ごとの状態の位置）から。X は基板ごとの位置まで足した値で渡す。
// icState の書き方は「icState[…] = 式;」だけにする（sim/engine.js の cacheState が rs / ws に書き換える。+= などは使わない）。
(function (global) {
    'use strict';
    const KIND = { FIFO: 6, SD: 7, XCV: 8, CF: 9, BUSM: 10, I88: 11, RAML: 12, POR: 13, AVR: 14 };
    // ---- FIFO（FT245RL）
    // 入力 bit 0〜7 = D0〜D7、8 = RD#（Low の間、受信の先頭のバイトを出す。上がると次へ進む）、9 = WR（立ち下がりで D を送信へ積む）
    // 出力 bit 0〜7 = D0〜D7（RD# が Low の間だけ）、8 = RXF#（Low = 受信がある）、9 = TXE#（Low = 送信できる）
    // 状態: 0 = 受信の読み位置（GPU が進める）、1 = 受信の書き位置（JS が進める）、2 = 送信の書き位置（GPU）、3 = 送信の読み位置（JS）、
    //   4 = 前の刻みの RD# と WR（精密版）、5 = 出力のビット列（画面用）、6 = JS が送信を読み出している印（あれば、輪が埋まりかけたら高速版は待つ）、7 = 空き、8〜 = 受信の輪（256 語）、264〜 = 送信の輪（4096 語）
    const FT = { RXN: 256, TXN: 4096, RX: 8, TX: 264, WORDS: 8 + 256 + 4096, NEAR: 64 };
    // ---- SD カード
    // 入力 bit 0 = CS、1 = SCK、2 = MOSI。出力 bit 0 = MISO。SPI モード 0、上位ビットから。MOSI は SCK の立ち上がりで取り、MISO は立ち下がりで変える
    // 状態: 0 = 前の足（bit 0〜2）| MISO << 8 | 0x80000000（初期化済み）、1 = 受けている途中のバイト、2 = 受けたビットの数、3 = 出しているバイト、
    //   4 = 段（0 コマンド待ち、1 コマンドを受けている、2 返事を出している、3 データを出している、4 書き込みの印 FEh 待ち、5 データを受けている）、5 = 数えているもの、
    //   6・7 = コマンドの 6 バイト、8・9 = 返事の待ち行列（下位から順に出す）、10 = その長さ、11 = 返事のあとの段、12 = データの位置（バイト）、
    //   13 = bit 0 初期化中（idle）、bit 1 直前が CMD55、14 = 受けたコマンドの数、15 = 直前のコマンドの番号、16〜 = 中身（1 語 4 バイト、下位から）
    // 使うコマンド: CMD0、CMD8、CMD55 + ACMD41、CMD16、CMD58（SDHC と答える = 番地はブロック単位）、CMD17（1 ブロック読み）、CMD24（1 ブロック書き）。CRC は見ない
    const SD = { HEAD: 16, BLOCKS: 8192, WORDS: 16 + 8192 * 128 };
    // ---- CF カード（True IDE モード。PIO だけ）
    // 入力 bit 0〜7 = D0〜D7、8〜10 = DA0〜DA2、11 = /CS0、12 = /CS1、13 = /DIOR、14 = /DIOW、15 = /RESET。出力 bit 0〜7 = D0〜D7（選ばれていて /DIOR が Low の間だけ）
    // レジスタ（/CS0 が Low、DA で選ぶ）: 0 データ、1 エラー（書き = フィーチャー）、2 セクタ数、3〜5 LBA の下位から、6 ドライブ / ヘッド、7 ステータス（書き = コマンド）
    //   /CS1 が Low で DA = 6: 代替ステータス（書き = デバイスコントロール。bit 2 でソフトリセット）
    // 読みは /DIOR の立ち下がりで値を決め、立ち上がりで次へ進む。書きは /DIOW の立ち上がりで D を取る。
    // データレジスタは、8 ビットモード（SET FEATURES 01h）なら 1 回に 1 バイト、そうでなければ 16 ビット幅（D0〜D7 には下位のバイトだけが出て、1 回で 2 バイト進む）
    // コマンド: ECh IDENTIFY、20h / 21h 読み、30h / 31h 書き、EFh SET FEATURES（01h = 8 ビット、81h = 16 ビット）、91h・10h〜1Fh・E0h・E1h・70h は何もせず成功。ほかは中止（ABRT）。
    //   番地は LBA だけ（ドライブ / ヘッドの bit 6 が 0 なら中止）。ドライブ 1（bit 4）を選ぶと、ステータスは 00h を返す。
    //   コマンドのあとは BUSY_NS の間 BSY（80h）、リセットのあとは RESET_NS の間 BSY（実物はミリ秒の単位。待ちのループを通すために短くしてある）
    // 状態: 0 = 前の足（bit 11〜15）| 0x80000000（初期化済み）、1 = エラー、2 = フィーチャー、3 = セクタ数、4〜6 = LBA、7 = ドライブ / ヘッド、8 = ステータス、
    //   9 = 転送（0 なし、1 セクタを出す、2 IDENTIFY を出す、3 セクタを受ける）、10 = セクタの中の位置、11 = bit 0 が 8 ビットモード、12 = 受けたコマンドの数、13 = 直前のコマンド、
    //   14 = 出したデータのバイト数、15 = 受けたデータのバイト数、16 = 転送中のセクタの先頭（バイト）、17 = 残りのセクタ数、18 = BSY の残り [ns]（f32）、19 = BSY が明けたあとのステータス、
    //   20 = 今出している値、21 = レジスタを読まれた回数、22 = リセットの回数、23 = 選ばれずに /DIOR や /DIOW が来た回数、32〜 = 中身（1 語 4 バイト、下位から）
    //   高速版だけが使う: 24 = BSY が明ける時刻（半周期の数）、25 = 1 なら BSY の最中（18 番の「残り [ns]」の代わり。高速版は刻みが無いので、明ける時刻で持つ）
    // 表（lut）: [0] = セクタの数、[1〜256] = IDENTIFY の 256 語
    const CF = { HEAD: 32, SECTORS: 2048, WORDS: 32 + 2048 * 128, BUSY_NS: 3000, RESET_NS: 20000 };
    // ---- バスサイクルを流す部品（8088 の最小モード）
    // 入力 bit 0 = CLK、1 = RESET（High で台本を先頭へ戻す）、2 = READY、8〜15 = AD0〜AD7。
    // 出力 bit 0〜7 = AD0〜AD7、8〜19 = A8〜A19、20 = ALE、21 = /DEN、22 = DT/R#、23 = IO/M#、24 = /RD、25 = /WR
    // 1 サイクル = 4 クロック（T1〜T4）。半クロックの番号 h（0 = T1 の始まりの立ち下がり）:
    //   h 0〜1 AD にアドレス、ALE は h 0 の間 High。読み: /RD は h 2〜5 が Low、/DEN は h 3〜5、h 6 の縁（T4 の始まり）で AD を取り込む。
    //   書き: h 2〜7 AD にデータ、/WR は h 2〜5 が Low、/DEN は h 1〜6。READY は h 5 の縁で見て、Low なら待ち（Tw）を 1 クロック足す。
    // 台本（lut。語の並び）: 0 終わり、1 OUT ポート 値、2 IN ポート、3 WAIT ポート マスク 期待 回数の上限（合うまで IN を繰り返す。上限で失敗）、
    //   4 INS ポート 回数、5 OUTS ポート 回数 種（i 番目に出す値 = (i × 7 + 種) & FFh）、6 IDLE クロック数、7 MEMR 番地、8 MEMW 番地 値
    // 状態: 0 = 前の CLK | 0x80000000（初期化済み）、1 = 台本の位置、2 = h、3 = サイクルの最中か、4 = 番地、5 = 出す値、6 = I/O か、7 = 書きか、8 = 繰り返しの残り、
    //   9 = 記録の数、10 = 結果（0 実行中、1 終わり、2 WAIT が上限に達した）、11 = 失敗した台本の位置、12 = 済んだサイクルの数、13 = 取り込んだ値、14 = 繰り返しの最中か、15 = IDLE の残り、
    //   16〜 = 記録（読んだ値 | 番地の下位 16 ビット << 8 | 種類 << 24。IN、WAIT の 1 回ごと、INS、MEMR）
    const BUSM = { LOG: 16, LOGN: 4096, WORDS: 16 + 4096 };
    const wgsl = /* wgsl */ `
fn ftOut(X: u32) -> u32 {
    let r = icState[X];
    let e = r == icState[X + 1u];
    let full = (icState[X + 2u] - icState[X + 3u]) >= ${FT.TXN - FT.NEAR}u;
    var d = 0xffu;
    if (!e) { d = icState[X + ${FT.RX}u + (r & ${FT.RXN - 1}u)] & 0xffu; }
    return d | (u32(e) << 8u) | (u32(full) << 9u);
}
fn ftRead(X: u32) {
    let r = icState[X];
    if (r != icState[X + 1u]) { icState[X] = r + 1u; }
}
// 返り値 = 送信の輪が埋まりかけている（JS が読み出すまで、高速版は進むのをやめる）
fn ftWrite(X: u32, v: u32) -> bool {
    let w = icState[X + 2u];
    let n = w - icState[X + 3u];
    if (n < ${FT.TXN}u) { icState[X + ${FT.TX}u + (w & ${FT.TXN - 1}u)] = v & 0xffu; icState[X + 2u] = w + 1u; }
    return n + 1u >= ${FT.TXN - FT.NEAR}u && icState[X + 6u] != 0u;
}
fn icFifo(X: u32, inb: u32, first: bool) -> vec2<u32> {
    let rd = (inb >> 8u) & 1u;
    let wr = (inb >> 9u) & 1u;
    var pv = icState[X + 4u] & 3u;
    if (first) { pv = rd | (wr << 1u); }
    if ((pv & 1u) == 0u && rd == 1u) { ftRead(X); }
    if ((pv >> 1u) == 1u && wr == 0u) { ftWrite(X, inb & 0xffu); }
    icState[X + 4u] = rd | (wr << 1u);
    let o = ftOut(X);
    icState[X + 5u] = o;
    return vec2<u32>(o, 0x300u | select(0u, 0xffu, rd == 0u));
}
fn sdGet(X: u32, a: u32) -> u32 { return (icState[X + ${SD.HEAD}u + (a >> 2u)] >> (8u * (a & 3u))) & 0xffu; }
fn sdPut(X: u32, a: u32, v: u32) {
    let i = X + ${SD.HEAD}u + (a >> 2u);
    let s = 8u * (a & 3u);
    icState[i] = (icState[i] & ~(0xffu << s)) | ((v & 0xffu) << s);
}
fn sdQ(X: u32, lo: u32, hi: u32, n: u32, follow: u32) {
    icState[X + 8u] = lo; icState[X + 9u] = hi; icState[X + 10u] = n; icState[X + 11u] = follow; icState[X + 4u] = 2u;
}
// 1 バイト受け終えたとき。nb = ブロックの数。返り値 = 次のバイトの間に出す値
fn sdByte(X: u32, nb: u32, b: u32) -> u32 {
    let mode = icState[X + 4u];
    if (mode == 0u) {
        if ((b & 0xc0u) == 0x40u) { icState[X + 6u] = b; icState[X + 7u] = 0u; icState[X + 5u] = 1u; icState[X + 4u] = 1u; }
    } else if (mode == 1u) {
        let c = icState[X + 5u];
        if (c < 4u) { icState[X + 6u] = icState[X + 6u] | (b << (8u * c)); } else { icState[X + 7u] = icState[X + 7u] | (b << (8u * (c - 4u))); }
        icState[X + 5u] = c + 1u;
        if (c == 5u) {
            let w = icState[X + 6u];
            let cmd = w & 0x3fu;
            let arg = (((w >> 8u) & 0xffu) << 24u) | (((w >> 16u) & 0xffu) << 16u) | ((w >> 24u) << 8u) | (icState[X + 7u] & 0xffu);
            let fl = icState[X + 13u];
            icState[X + 14u] = icState[X + 14u] + 1u;
            icState[X + 15u] = cmd;
            icState[X + 13u] = fl & 1u;
            if (cmd == 0u) { icState[X + 13u] = 1u; sdQ(X, 0x01ffu, 0u, 2u, 0u); }
            else if (cmd == 8u) { sdQ(X, 0x000001ffu, 0xaa01u, 6u, 0u); }
            else if (cmd == 55u) { icState[X + 13u] = (fl & 1u) | 2u; sdQ(X, 0xffu | ((fl & 1u) << 8u), 0u, 2u, 0u); }
            else if (cmd == 41u) { icState[X + 13u] = 0u; sdQ(X, 0x00ffu, 0u, 2u, 0u); }
            else if (cmd == 16u) { sdQ(X, 0x00ffu, 0u, 2u, 0u); }
            else if (cmd == 58u) { sdQ(X, 0xffc000ffu, 0x0080u, 6u, 0u); }
            else if (cmd == 17u && arg < nb) { icState[X + 12u] = arg * 512u; sdQ(X, 0xfeff00ffu, 0u, 4u, 3u); }
            else if (cmd == 24u && arg < nb) { icState[X + 12u] = arg * 512u; sdQ(X, 0x00ffu, 0u, 2u, 4u); }
            else if (cmd == 17u || cmd == 24u) { sdQ(X, 0x40ffu, 0u, 2u, 0u); }       // 番地が範囲の外
            else { sdQ(X, 0x04ffu, 0u, 2u, 0u); }                                      // 知らないコマンド
        }
    } else if (mode == 4u) {
        if (b == 0xfeu) { icState[X + 4u] = 5u; icState[X + 5u] = 0u; }
    } else if (mode == 5u) {
        let c = icState[X + 5u];
        if (c < 512u) { sdPut(X, icState[X + 12u] + c, b); }
        icState[X + 5u] = c + 1u;
        if (c == 513u) { sdQ(X, 0x00e5u, 0u, 2u, 0u); }                                // 受け取った（E5h）、書いている最中（00h）、そのあと FFh
    }
    let m2 = icState[X + 4u];
    if (m2 == 2u) {
        let lo = icState[X + 8u];
        let hi = icState[X + 9u];
        let n = icState[X + 10u];
        icState[X + 8u] = (lo >> 8u) | (hi << 24u);
        icState[X + 9u] = hi >> 8u;
        icState[X + 10u] = n - 1u;
        if (n <= 1u) { icState[X + 4u] = icState[X + 11u]; icState[X + 5u] = 0u; }
        return lo & 0xffu;
    }
    if (m2 == 3u) {
        let c = icState[X + 5u];
        icState[X + 5u] = c + 1u;
        if (c >= 513u) { icState[X + 4u] = 0u; }
        if (c < 512u) { return sdGet(X, icState[X + 12u] + c); }
    }
    return 0xffu;
}
// 足の今の値（bit 0 CS、1 SCK、2 MOSI）を渡す。変わっていれば進める。返り値 = MISO
fn sdPins(X: u32, nb: u32, pins: u32) -> u32 {
    let w = icState[X];
    if ((w & 0x80000000u) == 0u) {
        icState[X] = pins | 0x80000100u;
        icState[X + 1u] = 0u; icState[X + 2u] = 0u; icState[X + 3u] = 0xffu; icState[X + 4u] = 0u;
        return 1u;
    }
    let pv = w & 7u;
    var miso = (w >> 8u) & 1u;
    if (pins == pv) { return miso; }
    if ((pins & 1u) == 1u) {
        if ((pv & 1u) == 0u) { icState[X + 1u] = 0u; icState[X + 2u] = 0u; icState[X + 3u] = 0xffu; icState[X + 4u] = 0u; }       // 選択が外れた: 途中のものは捨てる
        miso = 1u;
    } else {
        let sck = (pins >> 1u) & 1u;
        let psck = (pv >> 1u) & 1u;
        if ((pv & 1u) == 1u) { icState[X + 1u] = 0u; icState[X + 2u] = 0u; miso = (icState[X + 3u] >> 7u) & 1u; }                  // 選ばれた: 最初のビットを出す
        if (sck == 1u && psck == 0u) {
            let sh = ((icState[X + 1u] << 1u) | ((pins >> 2u) & 1u)) & 0xffu;
            let n = icState[X + 2u] + 1u;
            if (n == 8u) { icState[X + 3u] = sdByte(X, nb, sh); icState[X + 2u] = 0u; icState[X + 1u] = 0u; }
            else { icState[X + 2u] = n; icState[X + 1u] = sh; }
        }
        if (sck == 0u && psck == 1u) { miso = (icState[X + 3u] >> (7u - icState[X + 2u])) & 1u; }
    }
    icState[X] = pins | (miso << 8u) | 0x80000000u;
    return miso;
}
fn icSd(X: u32, lutStart: u32, inb: u32) -> vec2<u32> {
    return vec2<u32>(sdPins(X, icDef[lutStart], inb & 7u), 1u);
}
// ---- 双方向のバスバッファ（74HC245）。入力 bit 0〜7 = A、8〜15 = B、16 = DIR（High で A → B）、17 = /OE。出力 bit 0〜7 = A、8〜15 = B
fn icXcv(inb: u32) -> vec2<u32> {
    let oe = ((inb >> 17u) & 1u) == 0u;
    let ab = ((inb >> 16u) & 1u) == 1u;
    let o = select((inb >> 8u) & 0xffu, (inb & 0xffu) << 8u, ab);
    return vec2<u32>(o, select(0u, select(0xffu, 0xff00u, ab), oe));
}
// ---- CF カード（True IDE）
fn cfGet(X: u32, a: u32) -> u32 { return (icState[X + ${CF.HEAD}u + (a >> 2u)] >> (8u * (a & 3u))) & 0xffu; }
fn cfPut(X: u32, a: u32, v: u32) {
    let i = X + ${CF.HEAD}u + (a >> 2u);
    let s = 8u * (a & 3u);
    icState[i] = (icState[i] & ~(0xffu << s)) | ((v & 0xffu) << s);
}
// しばらく BSY にして、明けたら after のステータスにする
fn cfBusy(X: u32, ns: f32, after: u32) { icState[X + 8u] = 0x80u; icState[X + 18u] = bitcast<u32>(ns); icState[X + 19u] = after; }
fn cfReset(X: u32) {
    icState[X + 1u] = 1u; icState[X + 2u] = 0u; icState[X + 3u] = 1u; icState[X + 4u] = 1u; icState[X + 5u] = 0u; icState[X + 6u] = 0u; icState[X + 7u] = 0u;
    icState[X + 9u] = 0u; icState[X + 10u] = 0u; icState[X + 11u] = 0u; icState[X + 17u] = 0u;
    icState[X + 22u] = icState[X + 22u] + 1u;
    cfBusy(X, ${CF.RESET_NS}.0, 0x50u);
}
fn cfAbort(X: u32) { icState[X + 1u] = 0x04u; icState[X + 9u] = 0u; cfBusy(X, ${CF.BUSY_NS}.0, 0x51u); }
fn cfCommand(X: u32, lutStart: u32, cmd: u32) {
    icState[X + 12u] = icState[X + 12u] + 1u;
    icState[X + 13u] = cmd;
    icState[X + 1u] = 0u;
    let dh = icState[X + 7u];
    let lba = icState[X + 4u] | (icState[X + 5u] << 8u) | (icState[X + 6u] << 16u) | ((dh & 0xfu) << 24u);
    var n = icState[X + 3u];
    if (n == 0u) { n = 256u; }
    let nsec = icDef[lutStart];
    if (cmd == 0xefu) {
        let ft = icState[X + 2u];
        if (ft == 0x01u) { icState[X + 11u] = icState[X + 11u] | 1u; cfBusy(X, ${CF.BUSY_NS}.0, 0x50u); }
        else if (ft == 0x81u) { icState[X + 11u] = icState[X + 11u] & ~1u; cfBusy(X, ${CF.BUSY_NS}.0, 0x50u); }
        else { cfAbort(X); }
    } else if (cmd == 0xecu) {
        icState[X + 9u] = 2u; icState[X + 10u] = 0u; cfBusy(X, ${CF.BUSY_NS}.0, 0x58u);
    } else if (cmd == 0x20u || cmd == 0x21u || cmd == 0x30u || cmd == 0x31u) {
        if ((dh & 0x40u) == 0u) { cfAbort(X); }
        else if (lba + n > nsec) { icState[X + 1u] = 0x10u; icState[X + 9u] = 0u; cfBusy(X, ${CF.BUSY_NS}.0, 0x51u); }
        else {
            icState[X + 9u] = select(1u, 3u, cmd >= 0x30u); icState[X + 10u] = 0u; icState[X + 16u] = lba * 512u; icState[X + 17u] = n;
            cfBusy(X, ${CF.BUSY_NS}.0, 0x58u);
        }
    } else if (cmd == 0x91u || (cmd & 0xf0u) == 0x10u || cmd == 0xe0u || cmd == 0xe1u || cmd == 0x70u) {
        cfBusy(X, ${CF.BUSY_NS}.0, 0x50u);
    } else { cfAbort(X); }
}
// データレジスタを 1 回読み書きし終えたとき: 位置を進め、セクタの終わりなら次のセクタか、転送の終わりにする
fn cfAdvance(X: u32) {
    let mode = icState[X + 9u];
    let p = icState[X + 10u] + select(2u, 1u, (icState[X + 11u] & 1u) == 1u);
    if (p < 512u) { icState[X + 10u] = p; return; }
    icState[X + 10u] = 0u;
    let left = icState[X + 17u];
    if (mode == 2u || left <= 1u) {
        icState[X + 9u] = 0u; icState[X + 17u] = 0u;
        if (mode == 3u) { cfBusy(X, ${CF.BUSY_NS}.0, 0x50u); } else { icState[X + 8u] = 0x50u; }
    } else {
        icState[X + 17u] = left - 1u; icState[X + 16u] = icState[X + 16u] + 512u;
        cfBusy(X, ${CF.BUSY_NS}.0, 0x58u);
    }
}
fn icCf(X: u32, lutStart: u32, inb: u32, first: bool, dt: f32) -> vec2<u32> {
    let pins = (inb >> 11u) & 0x1fu;        // bit 0 /CS0、1 /CS1、2 /DIOR、3 /DIOW、4 /RESET
    let w = icState[X];
    var pv = w & 0x1fu;
    if (first || (w & 0x80000000u) == 0u) { pv = pins | 0x10u; icState[X + 22u] = 0u; icState[X + 12u] = 0u; icState[X + 14u] = 0u; icState[X + 15u] = 0u; icState[X + 21u] = 0u; icState[X + 23u] = 0u; cfReset(X); }
    let da = (inb >> 8u) & 7u;
    let cs0 = (pins & 1u) == 0u;
    let cs1 = (pins & 2u) == 0u && !cs0;
    let ior = (pins & 4u) == 0u;
    let iow = (pins & 8u) == 0u;
    let rst = (pins & 16u) == 0u;
    // BSY の残りを減らす
    let bl = bitcast<f32>(icState[X + 18u]);
    if (bl > 0.0) {
        let nb = bl - dt;
        icState[X + 18u] = bitcast<u32>(max(nb, 0.0));
        if (nb <= 0.0) { icState[X + 8u] = icState[X + 19u]; }
    }
    if (rst) {
        if ((pv & 16u) != 0u) { cfReset(X); }
        icState[X + 18u] = bitcast<u32>(${CF.RESET_NS}.0);         // リセットの間は BSY のまま。離してから数え始める
    } else {
        let st = icState[X + 8u];
        let dev1 = (icState[X + 7u] & 0x10u) != 0u;
        // /DIOR の立ち下がり: 出す値を決める
        if (ior && (pv & 4u) != 0u) {
            var v = 0xffu;
            if (cs0) {
                icState[X + 21u] = icState[X + 21u] + 1u;
                let mode = icState[X + 9u];
                if (da == 0u) {
                    let p = icState[X + 10u];
                    if (mode == 1u) { v = cfGet(X, icState[X + 16u] + p); }
                    else if (mode == 2u) { v = (icDef[lutStart + 1u + (p >> 1u)] >> (8u * (p & 1u))) & 0xffu; }
                    else { v = 0u; }
                }
                else if (da == 7u) { v = select(st, 0u, dev1); }
                else if (da == 1u) { v = icState[X + 1u]; }
                else { v = icState[X + da + 1u]; }
            } else if (cs1 && da == 6u) { v = select(st, 0u, dev1); }
            else { icState[X + 23u] = icState[X + 23u] + 1u; }
            icState[X + 20u] = v;
        }
        // /DIOR の立ち上がり: データレジスタなら次へ進む
        if (!ior && (pv & 4u) == 0u && (pv & 1u) == 0u && da == 0u && (st & 0x88u) == 0x08u) {
            let mode = icState[X + 9u];
            if (mode == 1u || mode == 2u) { icState[X + 14u] = icState[X + 14u] + 1u; cfAdvance(X); }
        }
        // /DIOW の立ち上がり: D を取る
        if (!iow && (pv & 8u) == 0u) {
            let d = inb & 0xffu;
            if ((pv & 1u) == 0u) {
                if (da == 0u) {
                    if (icState[X + 9u] == 3u && (st & 0x88u) == 0x08u) { cfPut(X, icState[X + 16u] + icState[X + 10u], d); icState[X + 15u] = icState[X + 15u] + 1u; cfAdvance(X); }
                }
                else if (da == 7u) { if ((st & 0x80u) == 0u && !dev1) { cfCommand(X, lutStart, d); } }
                else { icState[X + da + 1u] = d; }      // 1 = フィーチャー、2 = セクタ数、3〜5 = LBA、6 = ドライブ / ヘッド
            } else if ((pv & 2u) == 0u && da == 6u) {
                if ((d & 4u) != 0u) { cfReset(X); }
            } else { icState[X + 23u] = icState[X + 23u] + 1u; }
        }
    }
    icState[X] = pins | 0x80000000u;
    let drive = !rst && ior && (cs0 || (cs1 && da == 6u));
    return vec2<u32>(icState[X + 20u], select(0u, 0xffu, drive));
}
// ---- 大きい RAM（512 KB）。入力 bit 0〜18 = A0〜A18、19 = /CE、20 = /OE、21 = /WE、22〜29 = D0〜D7。出力 = D0〜D7。中身は状態に 1 番地 1 語で持つ
fn icRamL(X: u32, inb: u32) -> vec2<u32> {
    let a = X + (inb & 0x7ffffu);
    let ce = ((inb >> 19u) & 1u) == 0u;
    let oe = ((inb >> 20u) & 1u) == 0u;
    let we = ((inb >> 21u) & 1u) == 0u;
    if (ce && we) { icState[a] = (inb >> 22u) & 0xffu; }
    return vec2<u32>(icState[a], select(0u, 0xffu, ce && oe && !we));
}
// ---- 電源投入のリセット。状態: 0 = 経った時間 [ns]（f32）、1 = 初期化済みの印。高速版だけが使う: 2 = 今の出力 | 0x40000000（初期化済み）、3 = 出力を下げる時刻（半周期の数）
//      タイマつき（per = 表の先頭の語 = 周期 [ns] が 0 でないもの）: 4 = 前の要求からの時間 [ns]（f32。高速版は次の要求の時刻）、5 = 割り込みの要求（出力 bit 1）。入力 bit 1 = /INTA（Low で要求を下げる）
fn icPor(X: u32, inb: u32, hold: f32, first: bool, dt: f32, per: u32) -> vec2<u32> {
    var t = bitcast<f32>(icState[X]);
    // 入力 bit 0 = リセットのスイッチ（Low で押している）。押している間は時間を 0 に戻し続けるので、離してから hold の間だけ High が出る
    if (first || icState[X + 1u] == 0u || (inb & 1u) == 0u) { t = 0.0; }
    t = min(t + dt, hold + 1.0);
    icState[X] = bitcast<u32>(t);
    icState[X + 1u] = 1u;
    if (per != 0u) {
        var tt = bitcast<f32>(icState[X + 4u]);
        var q = icState[X + 5u] & 1u;
        if (t < hold) { tt = 0.0; q = 0u; }
        else { tt += dt; if (tt >= f32(per)) { tt -= f32(per); q = 1u; } }
        if ((inb & 2u) == 0u) { q = 0u; }
        icState[X + 4u] = bitcast<u32>(tt); icState[X + 5u] = q;
        return vec2<u32>(u32(t < hold) | (q << 1u), 3u);
    }
    return vec2<u32>(u32(t < hold), 1u);
}
// ---- バスサイクルを流す部品（8088 の最小モードの足とタイミング）
fn bmLog(X: u32, v: u32) {
    let n = icState[X + 9u];
    if (n < ${BUSM.LOGN}u) { icState[X + ${BUSM.LOG}u + n] = v; }
    icState[X + 9u] = n + 1u;
}
// 次のサイクルを決める。返り値 = サイクルを始めるか
fn bmNext(X: u32, lutStart: u32) -> bool {
    for (var g = 0u; g < 4u; g++) {
        let pc = icState[X + 1u];
        let op = icDef[lutStart + pc];
        let a1 = icDef[lutStart + pc + 1u];
        let a2 = icDef[lutStart + pc + 2u];
        if (op == 1u || op == 8u) { icState[X + 4u] = a1; icState[X + 5u] = a2 & 0xffu; icState[X + 6u] = u32(op == 1u); icState[X + 7u] = 1u; return true; }
        if (op == 2u || op == 7u) { icState[X + 4u] = a1; icState[X + 6u] = u32(op == 2u); icState[X + 7u] = 0u; return true; }
        if (op == 3u || op == 4u || op == 5u) {
            if (icState[X + 14u] == 0u) { icState[X + 14u] = 1u; icState[X + 8u] = select(a2, icDef[lutStart + pc + 4u], op == 3u); }
            if (icState[X + 8u] == 0u) { icState[X + 14u] = 0u; icState[X + 1u] = pc + select(3u, 4u, op == 5u); continue; }      // INS / OUTS の回数が 0
            icState[X + 4u] = a1; icState[X + 6u] = 1u; icState[X + 7u] = u32(op == 5u);
            if (op == 5u) { icState[X + 5u] = ((a2 - icState[X + 8u]) * 7u + icDef[lutStart + pc + 3u]) & 0xffu; }
            return true;
        }
        if (op == 6u) {
            if (icState[X + 14u] == 0u) { icState[X + 14u] = 1u; icState[X + 15u] = a1; }
            let left = icState[X + 15u];
            if (left > 0u) { icState[X + 15u] = left - 1u; return false; }
            icState[X + 14u] = 0u; icState[X + 1u] = pc + 2u; continue;
        }
        icState[X + 10u] = 1u;      // 終わり
        return false;
    }
    return false;
}
// サイクルが 1 つ終わったとき
fn bmDone(X: u32, lutStart: u32) {
    let pc = icState[X + 1u];
    let op = icDef[lutStart + pc];
    let din = icState[X + 13u];
    icState[X + 12u] = icState[X + 12u] + 1u;
    if (icState[X + 7u] == 0u) { bmLog(X, din | ((icState[X + 4u] & 0xffffu) << 8u) | (op << 24u)); }
    if (op == 1u || op == 8u) { icState[X + 1u] = pc + 3u; }
    else if (op == 2u || op == 7u) { icState[X + 1u] = pc + 2u; }
    else if (op == 3u) {
        if ((din & icDef[lutStart + pc + 2u]) == icDef[lutStart + pc + 3u]) { icState[X + 14u] = 0u; icState[X + 1u] = pc + 5u; }
        else {
            let left = icState[X + 8u] - 1u;
            icState[X + 8u] = left;
            if (left == 0u) { icState[X + 10u] = 2u; icState[X + 11u] = pc; }
        }
    } else {
        let left = icState[X + 8u] - 1u;
        icState[X + 8u] = left;
        if (left == 0u) { icState[X + 14u] = 0u; icState[X + 1u] = pc + select(3u, 4u, op == 5u); }
    }
}
fn icBusm(X: u32, lutStart: u32, inb: u32, first: bool) -> vec2<u32> {
    let clk = inb & 1u;
    let w = icState[X];
    var prev = w & 1u;
    if (first || (w & 0x80000000u) == 0u) {
        prev = clk;
        for (var i = 1u; i < 16u; i++) { icState[X + i] = 0u; }
    }
    if (clk != prev) {
        if (((inb >> 1u) & 1u) == 1u) {
            for (var i = 1u; i < 16u; i++) { icState[X + i] = 0u; }
        } else if (icState[X + 10u] == 0u) {
            var act = icState[X + 3u];
            var h = icState[X + 2u];
            if (act == 1u) {
                if (h == 4u && clk == 1u && ((inb >> 2u) & 1u) == 0u) { h = 2u; }      // READY が Low: 待ちを 1 クロック足す
                h++;
                if (h == 6u && icState[X + 7u] == 0u) { icState[X + 13u] = (inb >> 8u) & 0xffu; }
                if (h == 8u) { act = 0u; bmDone(X, lutStart); }
            }
            if (act == 0u && clk == 0u && icState[X + 10u] == 0u) {
                h = 0u;
                if (bmNext(X, lutStart)) { act = 1u; }
            }
            icState[X + 2u] = h; icState[X + 3u] = act;
        }
    }
    icState[X] = clk | 0x80000000u;
    let act = icState[X + 3u] == 1u;
    let h = icState[X + 2u];
    let wr = icState[X + 7u] == 1u;
    let addr = icState[X + 4u];
    var ctl = 0x36u;        // bit 0 ALE、1 /DEN、2 DT/R#、3 IO/M#、4 /RD、5 /WR。休みの間: ALE Low、/DEN・/RD・/WR High、DT/R# High、IO/M# Low
    var ad = 0u;
    var en = 0x03ffff00u;
    if (act) {
        ctl = 0x32u | (select(0u, 4u, wr)) | (icState[X + 6u] << 3u);
        if (h == 0u) { ctl |= 1u; }
        if (wr) {
            if (h >= 1u && h <= 6u) { ctl &= ~2u; }
            if (h >= 2u && h <= 5u) { ctl &= ~0x20u; }
            ad = select(icState[X + 5u], addr & 0xffu, h <= 1u);
            en |= 0xffu;
        } else {
            if (h >= 3u && h <= 5u) { ctl &= ~2u; }
            if (h >= 2u && h <= 5u) { ctl &= ~0x10u; }
            ad = addr & 0xffu;
            if (h <= 1u) { en |= 0xffu; }
        }
    }
    return vec2<u32>(ad | (((addr >> 8u) & 0xfffu) << 8u) | (ctl << 20u), en);
}
`;
    // ---- JS の側
    // SD カードの中身（バイト列）を、状態に置く形（1 語 4 バイト）にする
    function sdImage(bytes) {
        const w = new Uint32Array(SD.BLOCKS * 128);
        const n = Math.min(bytes.length, SD.BLOCKS * 512);
        new Uint8Array(w.buffer).set(bytes.subarray(0, n));
        return w;
    }
    // CF カードの IDENTIFY の 256 語と、表（[0] = セクタの数）を作る
    function cfTable(sectors = CF.SECTORS, model = 'CIRCUITSIM CF CARD') {
        const t = new Uint32Array(257); t[0] = sectors;
        const id = t.subarray(1);
        const str = (at, len, text) => { const p = text.padEnd(len * 2, ' '); for (let i = 0; i < len; i++) id[at + i] = (p.charCodeAt(2 * i) << 8) | p.charCodeAt(2 * i + 1); };
        const heads = 16, spt = 32, cyl = Math.max(1, Math.floor(sectors / (heads * spt)));
        id[0] = 0x848a; id[1] = cyl; id[3] = heads; id[6] = spt; id[7] = sectors >>> 16; id[8] = sectors & 0xffff;
        str(10, 10, 'SIM0000000001'); str(23, 4, '1.0'); str(27, 20, model);
        id[47] = 0x0001; id[49] = 0x0200; id[51] = 0x0200; id[53] = 0x0001; id[54] = cyl; id[55] = heads; id[56] = spt;
        id[57] = sectors & 0xffff; id[58] = sectors >>> 16; id[60] = sectors & 0xffff; id[61] = sectors >>> 16;
        return t;
    }
    // CF カードの中身（バイト列）を、状態に置く形（1 語 4 バイト）にする
    function cfImage(bytes, sectors = CF.SECTORS) {
        const w = new Uint32Array(sectors * 128);
        new Uint8Array(w.buffer).set(bytes.subarray(0, Math.min(bytes.length, sectors * 512)));
        return w;
    }
    // バスサイクルを流す部品の台本を作る。使い方: const s = busScript(); s.out(0x101, 1).wait(0x107, 0x80, 0, 100).ins(0x100, 512).end(); 表 = s.table()
    function busScript() {
        const w = [];
        const api = {
            out: (port, v) => (w.push(1, port, v), api), inp: (port) => (w.push(2, port), api),
            wait: (port, mask, want, max = 200) => (w.push(3, port, mask, want, max), api),
            ins: (port, n) => (w.push(4, port, n), api), outs: (port, n, seed) => (w.push(5, port, n, seed), api),
            idle: (n) => (w.push(6, n), api), memr: (addr) => (w.push(7, addr), api), memw: (addr, v) => (w.push(8, addr, v), api),
            end: () => (w.push(0, 0, 0, 0, 0), api), table: () => Uint32Array.from(w), length: () => w.length,
        };
        return api;
    }
    // 読み戻した状態から、記録を取り出す。返り値 { result（0 実行中、1 終わり、2 WAIT の上限）, pc, failPc, cycles, log: [{ op, addr, v }] }
    function busLog(st, X) {
        const n = Math.min(st[X + 9], BUSM.LOGN), log = [];
        for (let i = 0; i < n; i++) { const e = st[X + BUSM.LOG + i]; log.push({ op: e >>> 24, addr: (e >>> 8) & 0xffff, v: e & 0xff }); }
        return { result: st[X + 10], pc: st[X + 1], failPc: st[X + 11], cycles: st[X + 12], lost: Math.max(0, st[X + 9] - BUSM.LOGN), log };
    }
    // FIFO の送信の輪から、まだ読んでいないバイトを取り出す。st = 基板の状態（X から FT.WORDS 語が見えていること）、txr = 前回までに読んだ位置。返り値 { bytes, txr }
    function ftTake(st, X, txr) {
        const w = st[X + 2] >>> 0, out = [];
        let r = txr >>> 0;
        if (((w - r) >>> 0) > FT.TXN) r = (w - FT.TXN) >>> 0;
        while (r !== w) { out.push(st[X + FT.TX + (r & (FT.TXN - 1))] & 0xff); r = (r + 1) >>> 0; }
        return { bytes: out, txr: r };
    }
    // FIFO 1 個ぶんの、JS の側の持ち物（基板 0）。out = 読み出した送信のバイト、pend = これから受信へ入れるバイト
    function ftNew(X, name) {
        return { X, name, out: [], pend: [], txr: 0, rxw: 0, primed: false,
            send(bytes) { for (const b of bytes) this.pend.push(b & 0xff); },
            take() { const o = this.out; this.out = []; return o; } };
    }
    // 読み戻した状態 st を見て、送信のバイトを out へ取り出し、pend のバイトを受信の輪へ入れる。write(語の位置, Uint32Array) = 状態へ書く
    // GPU が書くのは受信の読み位置と送信の書き位置だけ、JS が書くのは受信の書き位置・受信の輪・送信の読み位置だけなので、行き違いは起きない
    function ftServe(d, st, write) {
        if (!d.primed) { d.txr = st[d.X + 3] >>> 0; d.rxw = st[d.X + 1] >>> 0; }
        const t = ftTake(st, d.X, d.txr);
        if (t.bytes.length || !d.primed) {
            for (const b of t.bytes) d.out.push(b);
            if (d.out.length > 1 << 20) d.out.splice(0, d.out.length - (1 << 20));
            d.txr = t.txr;
            write(d.X + 3, Uint32Array.of(d.txr));
            if (!d.primed) write(d.X + 6, Uint32Array.of(1));
            d.primed = true;
        }
        const rxr = st[d.X] >>> 0;
        let n = 0;
        while (d.pend.length && ((d.rxw - rxr) >>> 0) < FT.RXN - 1) {
            write(d.X + FT.RX + (d.rxw & (FT.RXN - 1)), Uint32Array.of(d.pend.shift()));
            d.rxw = (d.rxw + 1) >>> 0; n++;
        }
        if (n) write(d.X + 1, Uint32Array.of(d.rxw));
    }
    // gzip して base64 にした文字列を、バイト列に戻す（基板に載せる ROM や SD カードの中身。file:// のままで読めるよう、JS のファイルに文字列で持つ）
    async function inflate(b64) {
        const bin = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
        return new Uint8Array(await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    }
    // ---- 高速版（sim/proc.js）用の CF カードの関数。足の上げ下げは追わず、バスサイクル 1 回 = 関数 1 回で動かす。中身（cfCommand、cfAdvance など）は上と同じものを使う
    //   cfpPeek = レジスタ da を読んだら見える値（状態は変えない）、cfpRd = 読み終えた（データレジスタなら次へ進む）、cfpWr = 書いた、cfpLevel = /RESET の足の値を伝える（0 = リセット中）
    //   hc = 今の時刻（半周期の数。proc.js の変数）、halfNs = 半周期 [ns]
    const wgslProcCf = (halfNs) => /* wgsl */ `
fn cfpSync(X: u32) {
    if (icState[X + 25u] != 0u && i32(hc - icState[X + 24u]) >= 0) { icState[X + 25u] = 0u; icState[X + 8u] = icState[X + 19u]; }
}
fn cfpFix(X: u32) {
    let ns = bitcast<f32>(icState[X + 18u]);
    if (ns > 0.0) { icState[X + 24u] = hc + u32(ceil(ns / ${halfNs.toFixed(4)})); icState[X + 25u] = 1u; icState[X + 18u] = 0u; }
}
fn cfpPeek(X: u32, lutStart: u32, da: u32) -> u32 {
    cfpSync(X);
    let st = icState[X + 8u];
    let dev1 = (icState[X + 7u] & 0x10u) != 0u;
    if (da == 0u) {
        let mode = icState[X + 9u];
        let p = icState[X + 10u];
        if (mode == 1u) { return cfGet(X, icState[X + 16u] + p); }
        if (mode == 2u) { return (icDef[lutStart + 1u + (p >> 1u)] >> (8u * (p & 1u))) & 0xffu; }
        return 0u;
    }
    if (da == 7u) { return select(st, 0u, dev1); }
    if (da == 1u) { return icState[X + 1u]; }
    return icState[X + da + 1u];
}
// レジスタ 8 個の「今読んだら見える値」。バスサイクルのたびに cfpPeek を呼ぶ代わりに、これを引く（シェーダーを小さくするため。カードは 1 枚まで）。
// 作り直すのは、カードを読み書きしたあとと、BSY が明ける時刻
var<private> cfv: array<u32, 8>;
fn cfpView(X: u32, lutStart: u32) {
    for (var k = 0u; k < 8u; k++) { cfv[k] = cfpPeek(X, lutStart, k); }
}
fn cfpRd(X: u32, da: u32) {
    cfpSync(X);
    icState[X + 21u] = icState[X + 21u] + 1u;
    if (da == 0u && (icState[X + 8u] & 0x88u) == 0x08u) {
        let mode = icState[X + 9u];
        if (mode == 1u || mode == 2u) { icState[X + 14u] = icState[X + 14u] + 1u; cfAdvance(X); cfpFix(X); }
    }
}
fn cfpWr(X: u32, lutStart: u32, da: u32, d: u32) {
    cfpSync(X);
    let st = icState[X + 8u];
    let dev1 = (icState[X + 7u] & 0x10u) != 0u;
    if (da == 0u) {
        if (icState[X + 9u] == 3u && (st & 0x88u) == 0x08u) { cfPut(X, icState[X + 16u] + icState[X + 10u], d); icState[X + 15u] = icState[X + 15u] + 1u; cfAdvance(X); }
    }
    else if (da == 7u) { if ((st & 0x80u) == 0u && !dev1) { cfCommand(X, lutStart, d); } }
    else { icState[X + da + 1u] = d; }
    cfpFix(X);
}
fn cfpLevel(X: u32, rst: u32) {
    let w = icState[X];
    let inited = (w & 0x80000000u) != 0u;
    let was = inited && (w & 0x10u) == 0u;
    if (!inited) { icState[X + 22u] = 0u; icState[X + 12u] = 0u; icState[X + 14u] = 0u; icState[X + 15u] = 0u; icState[X + 21u] = 0u; icState[X + 23u] = 0u; cfReset(X); cfpFix(X); }
    if (rst == 0u) {
        if (inited && !was) { cfReset(X); }
        icState[X + 18u] = 0u; icState[X + 8u] = 0x80u; icState[X + 19u] = 0x50u;
        icState[X + 24u] = hc + ${Math.ceil(CF.RESET_NS / halfNs)}u; icState[X + 25u] = 1u;
    } else if (was) { icState[X + 24u] = hc + ${Math.ceil(CF.RESET_NS / halfNs)}u; icState[X + 25u] = 1u; }
    icState[X] = 0x8000000fu | ((rst & 1u) << 4u);
}
`;
    global.SimDev = { KIND, FT, SD, CF, BUSM, wgsl, wgslProcCf, sdImage, cfTable, cfImage, busScript, busLog, ftTake, ftNew, ftServe, inflate };
})(typeof window !== 'undefined' ? window : globalThis);
