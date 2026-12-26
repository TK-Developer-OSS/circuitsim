# KiCad add-on

The add-on puts a **CircuitSim で動かす** (Run in CircuitSim) button in KiCad's PCB editor. Press it, and the saved board opens in CircuitSim.

It is still in development and is not in KiCad's Plugin and Content Manager yet, so you install it by hand.

## Install (Windows)

1. Put the CircuitSim folder somewhere permanent.
2. Open a command prompt in that folder and link the add-on into KiCad's plugin folder. Change `10.0` to your KiCad version:

   ```bat
   mkdir "%USERPROFILE%\Documents\KiCad\10.0\scripting\plugins"
   mklink /J "%USERPROFILE%\Documents\KiCad\10.0\scripting\plugins\circuitsim" "%CD%\kicad_addon\plugins"
   ```

   `mkdir` reports an error if the folder is already there. That is fine.
3. In the PCB editor, choose **Tools → External Plugins → Refresh Plugins**, or restart KiCad.

Use a link rather than a copy: the add-on finds `index.html` relative to its own folder. If you do copy it, set the environment variable `CIRCUITSIM_PAGE` to the full path of `index.html`.

To uninstall, delete the `circuitsim` link with `rmdir`. This removes only the link.

The add-on has code for macOS and Linux, but it has not been tested there.

## What happens when you press the button

1. The add-on reads the **saved** `.kicad_pcb`. Save first. It never changes the board.
2. If a `<board>.circuitsim` file next to the board matches the current parts, its settings are used.
3. Otherwise, each part is looked up in a built-in table. If every part is known, the board opens straight away.
4. If some parts are unknown, the board opens anyway, and your own Claude Code works out those parts in the background. When it finishes, a **開き直す** (Reopen) button appears in CircuitSim.
5. The result is saved in `<board>.circuitsim`, so this happens only once until the parts change. An existing file is backed up as `.circuitsim-bak`.

Working files are kept in `%LOCALAPPDATA%\CircuitSim`.

## Claude Code

Claude Code is optional. Without it, boards still open, but unknown parts are left out and the chat does not answer.

- The add-on runs the Claude Code installed on your PC, signed in with your own subscription. **Usage counts against your plan.**
- It never reads, stores or asks for your credentials.
- To avoid surprise API charges, it does not pass on API-key environment variables such as `ANTHROPIC_API_KEY`.
- When mapping parts, Claude Code may only write to the add-on's `output` folder. In the chat, it has no tools at all.
- The mapping is made by an AI and can be wrong. Check the note in the left panel.

## Environment variables

| Variable | Meaning | Default |
|---|---|---|
| `CIRCUITSIM_PAGE` | Full path of `index.html` | found automatically |
| `CIRCUITSIM_HOME` | Folder for working files | `%LOCALAPPDATA%\CircuitSim` |
| `CIRCUITSIM_CLAUDE` | Path of the `claude` program | found automatically |
| `CIRCUITSIM_CLAUDE_MODEL`, `CIRCUITSIM_CLAUDE_EFFORT` | Model and effort for mapping parts | `sonnet`, `medium` |
| `CIRCUITSIM_CHAT_MODEL`, `CIRCUITSIM_CHAT_EFFORT` | Model and effort for the chat | `sonnet`, `low` |

`haiku` is a little faster in the chat, but in a small comparison it gave a wrong LED connection, so it is not the default.

## Run it without KiCad

```
python -I kicad_addon/plugins/core.py <board.kicad_pcb>
```

`--redo` maps the parts again. `--no-open` prepares the files without opening a window.
