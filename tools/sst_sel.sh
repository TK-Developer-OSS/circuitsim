#!/bin/sh
# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
# 使い方: sh tools/sst_sel.sh "'D4','F6.6'" 出力.json   （選んだ命令コードだけ tools/check_i88_ops.js で照合する）
t="${TEMP:-/tmp}/ops_sel_$$.js"
{ echo "window.__SST_ONLY = [$1],"; cat "$(dirname "$0")/check_i88_ops.js"; } > "$t"
node "$(dirname "$0")/run_bench.mjs" --file="$t" > "$2" 2>&1
rm -f "$t"
python -I - "$2" <<'PY'
import json,sys
d=json.load(open(sys.argv[1],encoding='utf-8'))
v=d.get('value',d)
print({k:v[k] for k in v if k not in('bad','byStatus')} if 'files' in v else v)
print(v.get('byStatus'))
for b in v.get('bad',[]):
    print(b['name'], b['status'], b['fail'],'/',b['n'])
    for f in b['first'][:3]: print('    ', f['idx'], f['bytes'], ' | '.join(f['why'][:3]))
PY
