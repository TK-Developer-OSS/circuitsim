// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// bench.html を Chrome で開き、式を評価して結果（JSON）を表示する。
//   node tools/run_bench.mjs "Bench.runCheck()"
//   node tools/run_bench.mjs "Bench.runFrames(2500, 5)" --show     （--show: 画面を出す。既定はヘッドレス）
//   node tools/run_bench.mjs "document.title" --page=index.html --wait=3000 --shot=out.png
//   node tools/run_bench.mjs --file=tools/check_dff.js --page=index.html?board=dff74 --wait=4000
//     （--file: 式をファイルから読む。--page: 開くページ。--wait: 式を評価する前に待つ ms。--shot: 評価のあとに画面を PNG で保存。--size=幅,高さ: 画面の大きさ（既定 1100,800）。ページのエラーは errors に出す）
// Chrome のプロファイルは毎回新しい一時フォルダーにする（残ったプロファイルを掴んで固まるのを避ける）
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const show = args.includes('--show');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
// 評価する式。--file=パス なら、そのファイルの中身を式として使う（長い式を引数に書かなくて済む）
const expr = opt('file') ? readFileSync(opt('file'), 'utf8') : args.find(a => !a.startsWith('--')) ?? 'Bench.runCheck()';
const pageName = opt('page') ?? 'bench.html';
const [pageFile, pageQuery] = pageName.split('?');      // --page=index.html?board=sr のように ? 以降も渡せる
const url = pathToFileURL(join(root, pageFile)).href + (pageQuery ? `?${pageQuery}` : '');
// --profile=フォルダ: Chrome のプロファイルをそこに置いて、終わっても消さない（2 回目から、組み立て済みのシェーダーが使い回されるかを見るとき）。既定は、その場かぎりのフォルダ
const keepProfile = opt('profile');
const profile = keepProfile ?? mkdtempSync(join(tmpdir(), 'circuitsim-bench-'));
const port = 9400 + Math.floor(Math.random() * 500);
const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    ...(show ? [] : ['--headless=new']), `--window-size=${opt('size') ?? '1100,800'}`, '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, url], { stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let code = 1;
try {
    let page;
    for (let i = 0; i < 75 && !page; i++) {
        try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page' && t.url.includes(pageFile)); } catch {}
        if (!page) await sleep(200);
    }
    if (!page) throw new Error('Chrome につながりません');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const pending = {};
    const errors = [];
    ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
        if (d.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(d.params.type)) errors.push(d.params.args.map(a => a.value ?? a.description).join(' '));
        if (pending[d.id]) { pending[d.id](d); delete pending[d.id]; }
    };
    const send = (method, params) => new Promise(r => { pending[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
    await send('Runtime.enable', {});
    if (pageName !== 'bench.html') { await send('Page.reload', {}); await sleep(+(opt('wait') ?? 3000)); }
    else for (let i = 0; i < 50; i++) {
        const r = await send('Runtime.evaluate', { expression: 'typeof Bench', returnByValue: true });
        if (r.result?.result?.value === 'object') break;
        await sleep(200);
    }
    const wrapped = `(async () => { try { return { ok: true, value: await (${expr}) }; } catch (e) { return { ok: false, error: String(e.stack ?? e) }; } })()`;
    const r = await send('Runtime.evaluate', { expression: wrapped, awaitPromise: true, returnByValue: true });
    const v = r.result?.result?.value ?? r;
    if (errors.length) v.errors = errors;
    console.log(JSON.stringify(v, null, 1));
    if (opt('shot')) {
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(opt('shot'), Buffer.from(shot.result.data, 'base64'));
    }
    code = v.ok ? 0 : 1;
    ws.close();
} catch (e) { console.error(String(e)); }
chrome.kill();
await sleep(500);
if (!keepProfile) try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(code);
