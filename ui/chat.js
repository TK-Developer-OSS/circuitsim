// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 基板について聞くチャット（左下のボタン「質問する」）。相手は利用者の PC の Claude Code で、KiCad のアドオンのサーバー（kicad_addon/plugins/chat.py）を通す。
// つなぐ先（{ port, token }）は、アドオンが <名前>.circuitsim.js に書いた window.CIRCUITSIM_CHAT。無ければ（サンプルや、ファイルから開いた基板）、
// start.bat かアドオンが画面の隣に書く chat-conn.local.js の window.CIRCUITSIM_CHAT_SHARED。つながらなければ読み直す（あとからサーバーが動いてもつながる）。
// 質問には、基板の一覧（window.CircuitSimBrief()）と、その瞬間の画面の状態（window.CircuitSimState()。index.html）を付ける。答えの話題の決まりは kicad_addon/plugins/skills/circuitsim-chat/SKILL.md
(function chatFactory(global) {
    'use strict';
    const START = ['この回路は何をしている？', '動かないのはなぜ？', '実物で作るときの注意は？'];
    const NOTICE = 'あなたの PC の Claude Code が答えます。使用量はあなたの契約から減ります。答えには間違いがあり得ます。この基板に関する質問だけに答えます。';

    function init() {
        const good = (c) => c && Number.isInteger(c.port) && typeof c.token === 'string';
        let conn = good(global.CIRCUITSIM_CHAT) ? global.CIRCUITSIM_CHAT : null;
        const readShared = () => new Promise((res) => {
            const sc = document.createElement('script');
            sc.src = 'chat-conn.local.js?t=' + Date.now();
            sc.onload = sc.onerror = () => { sc.remove(); if (good(global.CIRCUITSIM_CHAT_SHARED)) conn = global.CIRCUITSIM_CHAT_SHARED; res(); };
            document.head.appendChild(sc);
        });
        const call = (path, body, signal) => fetch(`http://127.0.0.1:${conn.port}${path}`, { method: 'POST', signal,
            headers: { 'X-CircuitSim-Token': conn.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
        const alive = async () => { try { return !!conn && (await call('/ping')).ok; } catch { return false; } };
        const ping = async () => { if (await alive()) return true; await readShared(); return alive(); };
        ping(); setInterval(ping, 30000);                    // 来ている間は、サーバーが終わらない

        const open = document.createElement('button');
        open.id = 'chat-open';
        open.textContent = '質問する';
        open.title = 'この基板について聞く';
        open.style.cssText = 'position:absolute;left:6.25rem;bottom:1rem;z-index:40';
        open.className = 'rounded-lg bg-sky-500 px-3 py-1 text-xs font-semibold text-white ring-1 ring-sky-500 hover:bg-sky-600';
        const box = document.createElement('div');
        box.id = 'chat';
        box.style.cssText = 'position:absolute;left:1rem;bottom:3.5rem;z-index:41;width:26rem;height:min(26rem, calc(100vh - 5rem));display:none;flex-direction:column';
        box.className = 'rounded-2xl bg-white/95 p-3 text-sm text-slate-800 shadow-xl shadow-slate-900/20 ring-1 ring-slate-900/10';
        box.innerHTML = `<div class='mb-2 flex items-center justify-between'><span class='font-semibold'>この基板について聞く</span><button data-k='close' title='たたむ' class='px-1 text-slate-400 hover:text-slate-700'>✕</button></div>`
            + `<div data-k='log' class='flex-1 space-y-2 overflow-y-auto pr-1'></div>`
            + `<form data-k='form' class='mt-2 flex items-end gap-2'><textarea data-k='in' rows='2' maxlength='2000' placeholder='例: R1 は何のためにある？' class='flex-1 resize-none rounded-lg bg-white px-2 py-1.5 ring-1 ring-slate-300 outline-none focus:ring-2 focus:ring-sky-400'></textarea>`
            + `<button data-k='send' class='rounded-lg bg-sky-500 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-600'>送る</button></form>`;
        document.body.append(open, box);
        const $ = (k) => box.querySelector(`[data-k=${k}]`), log = $('log'), input = $('in'), send = $('send');
        // 文字は必ず textContent で入れる（答えを HTML として読まない）
        const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;user-select:text'; d.textContent = text; log.append(d); log.scrollTop = log.scrollHeight; return d; };
        add('text-xs text-slate-500', NOTICE);
        const chips = document.createElement('div');
        chips.className = 'flex flex-wrap gap-1.5';
        for (const q of START) {
            const b = document.createElement('button');
            b.type = 'button'; b.textContent = q;
            b.className = 'rounded-full bg-sky-50 px-3 py-1 text-xs text-sky-700 ring-1 ring-sky-200 hover:bg-sky-100';
            b.onclick = () => ask(q);
            chips.append(b);
        }
        log.append(chips);

        let abort = null;
        async function ask(q) {
            q = q.trim();
            if (!q || abort) return;
            chips.remove();
            input.value = '';
            add('ml-8 rounded-xl bg-sky-500 px-3 py-2 text-white', q);
            const out = add('mr-4 rounded-xl bg-slate-100 px-3 py-2', '考えています…');
            abort = new AbortController();
            send.textContent = '止める';
            let text = '', error = null, done = false;
            const show = () => { const low = log.scrollHeight - log.scrollTop - log.clientHeight < 40; out.textContent = text; if (low) log.scrollTop = log.scrollHeight; };
            try {
                let state = null;
                try { state = global.CircuitSimState?.() ?? null; } catch (e) { console.warn('chat state:', e); }
                let board = null;
                try { board = global.CircuitSimBrief?.() ?? null; } catch (e) { console.warn('chat board:', e); }
                if (!await ping()) throw new Error('チャットにつながりません。CircuitSim を start.bat か、KiCad の「CircuitSim で動かす」から開き直してください。');
                const r = await call('/ask', { question: q, state, board }, abort.signal);
                if (!r.ok) throw new Error(r.status === 409 ? '前の答えがまだ終わっていません。少し待ってから聞いてください。' : `受け付けられませんでした（${r.status}）。`);
                const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
                let rest = '';
                for (;;) {
                    const { value, done: end } = await rd.read();
                    if (end) break;
                    const lines = (rest + value).split('\n');
                    rest = lines.pop();
                    for (const l of lines) {
                        const ev = JSON.parse(l);
                        if (ev.t) { text += ev.t; show(); }
                        if (ev.error) error = ev.error;
                        if (ev.done) done = true;
                    }
                }
                if (!done && !error) error = '答えが途中で切れました。もう一度聞いてください。';
            } catch (e) {
                error = e.name === 'AbortError' ? '止めました。' : e instanceof TypeError ? 'チャットとのつながりが切れました。もう一度聞いてください。' : e.message;
            }
            if (!text) out.remove();
            if (error) add('text-xs text-rose-600', error);
            abort = null;
            send.textContent = '送る';
        }
        $('form').onsubmit = (e) => { e.preventDefault(); if (abort) abort.abort(); else ask(input.value); };
        // 画面のキー操作（スイッチ、端末）に取られないように。Enter で送る（変換の確定の Enter と Shift + Enter は除く）
        for (const t of ['keydown', 'keyup', 'keypress']) box.addEventListener(t, (e) => e.stopPropagation());
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!abort) ask(input.value); } });
        const toggle = (on) => { box.style.display = on ? 'flex' : 'none'; if (on) input.focus(); };
        open.onclick = () => toggle(box.style.display === 'none');
        $('close').onclick = () => toggle(false);
    }
    global.CircuitSimChat = { init };
})(window);
