# Getting started

## What you need

| To do this | You need |
|---|---|
| Run and look at boards | Chrome or Edge, and a GPU that supports WebGPU |
| Ask questions about a board (optional) | The above, plus [Claude Code](https://code.claude.com/docs) signed in with your own subscription, and KiCad or Python |
| Open boards from inside KiCad (optional) | KiCad with the [add-on](kicad-addon.md) |

There is nothing to build, and no web server. Development and testing are done on Windows 11 with an NVIDIA RTX 3060 Ti. Other GPUs and operating systems have not been tested.

## Run a sample

1. Download the repository (**Code → Download ZIP**, then extract it), or clone it.
2. On Windows, double-click `start.bat`. It opens CircuitSim in its own window. On other systems, open `index.html` in Chrome. To use the chat there, first run `python3 kicad_addon/plugins/chat.py --shared .` in the folder (untested).
3. Open the **ファイル ▾** (File) menu in the top-left panel and pick a board under **サンプル** (Samples).

The first time you open a board, its GPU shaders have to be built. For the CPU boards this takes about 5–20 seconds. **準備中** (preparing) is shown while you wait. The browser caches the result, so the next time is fast.

Good ones to begin with:

- **D flip-flop (74LS00)**, `dff74`: press `C` for the clock and `D` for the data input, and watch the LEDs.
- **Overdrive (4558)**, `od`: turn the DRIVE knob and watch the waveform clip on the oscilloscope.
- **Arduino Uno R3**, `uno`: pick a sketch and watch the LED on pin 13.

You can also open a sample directly with a URL such as `index.html?board=uno`. The [README](../README.md#sample-boards) lists all of them.

## Open your own board

You need a KiCad board file (`.kicad_pcb`). Save it in KiCad first, then do one of these:

- **ファイル → 開く…** (Open, `Ctrl+O`) and choose the file.
- Drag the file onto the window.
- **フォルダーを開く…** (Open folder) to pick a whole KiCad project.
- Press the button in KiCad, if you installed the [add-on](kicad-addon.md).

CircuitSim works out the rest from the board: which nets are power, which parts it can simulate, and which outputs to show. The note in the left panel lists the parts it replaced or could not simulate, so read it before you trust the result.

A board is easiest to simulate when:

- the supply nets have ordinary names (`+5V`, `VCC` or `VDD`, and `GND`),
- each part's **Value** is a real part number or value (`74HC04`, `4.7k`, `100n`), and
- it uses parts from the [supported list](supported-parts.md).

The board does not need to be routed. A net with no copper at all is connected with a drawn wire, as if you had wire-wrapped it. **On the real board that net is still open**, so run KiCad's Design Rules Checker before ordering.

## If something goes wrong

| What you see | What to try |
|---|---|
| A WebGPU error, or nothing is calculated | Update the browser and the GPU driver. `chrome://gpu` shows whether WebGPU is available. |
| The board is shown but nothing moves | Check the note in the left panel for parts that were not simulated, and check the names of the supply nets. |
| It runs much slower than real time | Close other programs that use the GPU. Games in particular compete for it. |
| "チャットにつながりません" (the chat cannot connect) | Start CircuitSim from `start.bat` or the KiCad add-on, not by opening `index.html` directly. |
| The chat asks you to sign in | Run `claude` in a terminal once and sign in with your subscription. |
