// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// tools/check_zexdoc.js に zexdoc.com の中身を埋め込んだ式を、標準出力に出す。
//   node tools/zexdoc_expr.mjs <zexdoc.com> [--only=0,1,2] [--limit=秒] [--step=回路内の秒] > 一時ファイル
//   node tools/run_bench.mjs --file=一時ファイル
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2), opt = (k) => args.find(a => a.startsWith(`--${k}=`))?.split('=')[1];
const bin = readFileSync(args.find(a => !a.startsWith('--')));
const pre = [`globalThis.__ZEX = '${bin.toString('base64')}'`];
if (opt('only')) pre.push(`globalThis.__ONLY = [${opt('only')}]`);
if (opt('limit')) pre.push(`globalThis.__LIMIT = ${+opt('limit')}`);
if (opt('step')) pre.push(`globalThis.__STEP = ${+opt('step')}`);
process.stdout.write(pre.join(', ') + ',\n' + readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'check_zexdoc.js'), 'utf8').replace(/^\/\/.*\n/gm, ''));
