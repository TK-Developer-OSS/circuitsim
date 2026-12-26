# Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
"""CircuitSim の KiCad アドオン（pcbnew のボタン「CircuitSim で動かす」）。中身は core.py。

ボタンを押すと、保存してある基板（.kicad_pcb）を CircuitSim の画面で開く。
初めての基板は、利用者の PC の Claude Code で基板化する。そのあいだ、プログレスバーと注意書きのダイアログを出す。
"""
import json
import os
import tempfile
from pathlib import Path

try:
    import pcbnew
    import wx
except ImportError:          # KiCad の外（core.py を単体で試すとき）
    pcbnew = None
    wx = None

from . import core

if wx is not None:
    class ProgressDialog(wx.Dialog):
        """注意書きを読ませながら、基板化と画面を開くまでの進みを出す。
        中身（core.run）は別のプロセスで動かし、進みのファイルをタイマーで読む。KiCad のプラグインの中では、
        裏のスレッドが GIL を取れずに止まる（「基板を読んでいます」で止まった）ため"""

        def __init__(self, parent, pcb_path):
            super().__init__(parent, title='CircuitSim で動かす', style=wx.DEFAULT_DIALOG_STYLE | wx.RESIZE_BORDER)
            self.done = False
            self.opened = False         # 画面を開いた（初めての基板は、そのあと裏で基板化を続ける。閉じても止めない）
            box = wx.BoxSizer(wx.VERTICAL)
            head = wx.StaticText(self, label=Path(pcb_path).name)
            head.SetFont(head.GetFont().Bold())
            box.Add(head, 0, wx.ALL, 10)
            notice = wx.StaticText(self, label=core.NOTICE)
            notice.Wrap(460)
            box.Add(notice, 0, wx.LEFT | wx.RIGHT | wx.BOTTOM, 10)
            self.gauge = wx.Gauge(self, range=1000, size=(460, 18))
            box.Add(self.gauge, 0, wx.EXPAND | wx.LEFT | wx.RIGHT, 10)
            self.status = wx.StaticText(self, label='準備しています')
            box.Add(self.status, 0, wx.ALL, 10)
            row = wx.BoxSizer(wx.HORIZONTAL)
            self.stop_button = wx.Button(self, wx.ID_ANY, '基板化を止める')
            self.stop_button.Bind(wx.EVT_BUTTON, self.on_stop)
            self.stop_button.Hide()
            row.Add(self.stop_button, 0, wx.RIGHT, 8)
            self.button = wx.Button(self, wx.ID_CANCEL, '取り消す')
            self.button.Bind(wx.EVT_BUTTON, self.on_button)
            row.Add(self.button, 0)
            box.Add(row, 0, wx.ALIGN_RIGHT | wx.ALL, 10)
            self.SetSizerAndFit(box)
            self.Bind(wx.EVT_CLOSE, self.on_close)
            fd, self.pfile = tempfile.mkstemp(prefix='circuitsim-', suffix='.jsonl')
            os.close(fd)
            self.pos = 0
            try:
                self.proc = core.spawn(pcb_path, self.pfile)
            except core.AddonError as e:
                self.proc = None
                wx.CallAfter(self.finish, str(e), True)
            self.timer = wx.Timer(self)
            self.Bind(wx.EVT_TIMER, self.poll, self.timer)
            self.timer.Start(150)

        def poll(self, _evt):
            try:
                with open(self.pfile, encoding='utf-8') as f:
                    f.seek(self.pos)
                    chunk = f.read()
            except OSError:
                return
            lines = chunk.split('\n')
            rest = lines.pop()              # 書きかけの行は次に読む
            self.pos += len(chunk.encode('utf-8')) - len(rest.encode('utf-8'))
            for line in lines:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if 'p' in ev:
                    self.gauge.SetValue(int(max(0, min(1, ev['p'])) * 1000))
                    self.status.SetLabel(ev.get('t', ''))
                elif 'opened' in ev:
                    self.opened = True
                    self.button.SetLabel('閉じる（裏で続ける）')
                    self.stop_button.Show()
                    self.Layout()
                    self.Fit()
                elif 'done' in ev:
                    d = ev['done']
                    name = Path(d['project']).name
                    msg = {'project': f'開きました（{name} の設定を使いました）',
                           'table': f'開きました（部品は全部、組み込みの表で決まりました。{name} に書きました）',
                           'claude': f'基板化して、{name} に書きました。画面の「開き直す」で当たります'}.get(d.get('by'), '開きました')
                    self.finish(msg, False)
                    return
                elif 'error' in ev:
                    self.finish(ev['error'], True)
                    return
            if self.proc and self.proc.poll() is not None and not self.done:
                self.finish('アドオンのプロセスが途中で終わりました', True)

        def finish(self, msg, failed):
            if self.done:
                return
            self.done = True
            self.timer.Stop()
            self.status.SetLabel(msg)
            self.status.Wrap(460)
            if failed:
                self.gauge.SetValue(0)
            self.button.SetLabel('閉じる')
            self.stop_button.Hide()
            self.Layout()
            self.Fit()
            if not failed:
                wx.CallLater(2000, lambda: self.done and self.IsModal() and self.EndModal(wx.ID_OK))

        def cleanup(self):
            self.timer.Stop()
            if self.proc and self.opened and not self.done:
                return                  # 画面は開いた。基板化は裏で続ける（済むと画面に知らせが出る）。進みのファイルは一時フォルダーに残る
            if self.proc:
                core.stop(self.proc)
            try:
                os.remove(self.pfile)
            except OSError:
                pass

        def on_stop(self, _evt):
            if self.proc:
                core.stop(self.proc)
            self.finish('基板化を止めました（画面は、組み込みの表と推定だけで動いています）', True)

        def on_button(self, _evt):
            if not self.done and not self.opened:
                self.status.SetLabel('取り消しました')
            self.cleanup()
            self.EndModal(wx.ID_OK if self.done else wx.ID_CANCEL)

        def on_close(self, _evt):
            self.cleanup()
            self.EndModal(wx.ID_CANCEL)


if pcbnew is not None:
    class CircuitSimAction(pcbnew.ActionPlugin):
        def defaults(self):
            self.name = 'CircuitSim で動かす'
            self.category = 'Simulation'
            self.description = '保存してある基板を CircuitSim（WebGPU の回路シミュレーター）の画面で開く。初めての基板は、あなたの PC の Claude Code で基板化する'
            self.show_toolbar_button = True
            icon = Path(__file__).with_name('icon.png')
            if icon.is_file():
                self.icon_file_name = str(icon)

        def Run(self):
            board = pcbnew.GetBoard()
            path = board.GetFileName() if board else ''
            parent = wx.GetActiveWindow()
            if not path:
                wx.MessageBox('基板を一度保存してから押してください。', 'CircuitSim', wx.OK | wx.ICON_INFORMATION, parent)
                return
            # 開いている画面の変更は、保存してからでないと CircuitSim に届かない（読むのは保存したファイル）
            try:
                if board.IsModified() if hasattr(board, 'IsModified') else False:
                    if wx.MessageBox('保存していない変更があります。保存してあるファイルで動かしますか？', 'CircuitSim', wx.YES_NO | wx.ICON_QUESTION, parent) != wx.YES:
                        return
            except Exception:
                pass
            dlg = ProgressDialog(parent, path)
            dlg.ShowModal()
            dlg.cleanup()
            dlg.Destroy()

    CircuitSimAction().register()
