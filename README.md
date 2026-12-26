<!--
  Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
-->
# CircuitSim

**See your KiCad board run before you build it.**

CircuitSim opens a KiCad board file (`.kicad_pcb`), shows it in 3D and simulates the circuit on your GPU, in the browser. LEDs light up, firmware runs, and you can click any track to see its waveform.

It is made mainly for people who are learning electronics: draw a board, watch it work, find out why it doesn't, and only then order it.

![An overdrive pedal running, with its waveform on the oscilloscope](docs/images/overdrive.jpg)

> This is a development version. Things change without notice, and the interface is in Japanese for now. [Using the app](docs/using-the-app.md) explains the labels in English.

## What it does

- **Opens KiCad boards as they are.** Tracks and pads are coloured by voltage. Boards without tracks are shown with wires from pad to pad.
- **Knows common hobby parts.** Over 170 transistors (2SC1815, 2N3904, IRLZ44N, …), the 555, relays, 7-segment LEDs, 4000-series and 74-series logic. A blinker or an LED chaser runs in real time.
- **Runs firmware in real time.** Z80 (8 MHz), 8088 (4.9 MHz) and ATmega328P (16 MHz, the Arduino Uno's chip).
- **Slows time down.** Go from real time to a billionth of it, and watch single clock edges.
- **Has an oscilloscope.** Click a pin or a track to attach it.
- **Answers questions.** Ask "Why doesn't this work?" or "What is R1 for?" and get an answer about the board on screen. This is optional and uses your own Claude Code.
- **Explains bus faults.** On CPU boards it stops when two outputs fight, or when a floating line is read, and shows the timing.

| Arduino Uno R3 | A small Unix-like OS on a Z80 board |
|---|---|
| ![Arduino Uno R3 board](docs/images/uno.jpg) | ![tizix shell on the Z80 board](docs/images/tizix.jpg) |

## Quick start

You need **Chrome or Edge** and a **GPU with WebGPU support**. There is nothing to install or build.

1. Download the repository with **Code → Download ZIP**, and extract it.
2. On Windows, double-click `start.bat`. On other systems, open `index.html` in Chrome.
3. Pick a sample from the **ファイル ▾** (File) menu, or drop your own `.kicad_pcb` file on the window.

The first start of a CPU board takes about 5–20 seconds while its shaders are built.

To ask questions, you also need [Claude Code](https://code.claude.com/docs) signed in with your own subscription, and KiCad or Python. More in [Getting started](docs/getting-started.md).

## Can I trust the result?

Partly. It is good at finding wiring mistakes, wrong logic, floating lines and firmware that does not start. It does not check power supply noise, heat, damaged parts, or whether a real crystal will start. **A board that works here can still fail on the bench**, and accuracy has not been measured against real hardware.

Please read [Accuracy and limits](docs/accuracy.md) before you order a board.

## Sample boards

Pick one from the File menu, or open `index.html?board=<name>`.

| Name | Board |
|---|---|
| `uno` | Arduino Uno R3 with a sketch menu and a serial monitor |
| `unoled` | The same Uno with four external LEDs on PWM pins |
| `z80` | Z80 computer with ROM, RAM and LEDs, 8 MHz |
| `z80fast` | The same board with a program for slow-motion viewing |
| `tizix` | Z80 computer that boots [tizix](https://tk-developer-oss.github.io/tizix/), a small Unix-like OS, from an SD card |
| `od` | Overdrive guitar pedal with an op-amp, knobs and an oscilloscope |
| `alu` | 2-bit ALU made of 32 single-gate ICs |
| `dff74` | D flip-flop from three 74LS00 |
| `dff` | D flip-flop from thirteen 2N7000 transistors |
| `sr` | SR flip-flop from two 2N7000 transistors |

`i8088` and `i8088t` also appear in the menu, but they cannot be opened because the 8088 board's data is not in this repository.

## Documentation

| Using it | Working on it |
|---|---|
| [Getting started](docs/getting-started.md) | [How it works](docs/how-it-works.md) |
| [Using the app](docs/using-the-app.md) | [Project files](docs/project-files.md) |
| [KiCad add-on](docs/kicad-addon.md) | [Development](docs/development.md) |
| [Supported parts](docs/supported-parts.md) | |
| [Accuracy and limits](docs/accuracy.md) | |

## Status

- Developed and tested on Windows 11 with an NVIDIA RTX 3060 Ti. Other GPUs and operating systems have not been tested.
- The KiCad add-on works from a manual install. It is not in KiCad's Plugin and Content Manager yet.
- Code comments and `CIRCUITS.md` are in Japanese.

## License

CircuitSim is released under the [MIT License](LICENSE). These bundled files have their own terms:

- `vendor/three-0.160.0/`: three.js, MIT License.
- `vendor/tailwindcss-browser-4.3.5.js`: Tailwind CSS, MIT License (`vendor/tailwindcss-LICENSE`).
- `z80_tizix.data.js`: the tizix kernel and SD card image, MIT License, Copyright (c) 2026 TK-Developer-OSS.
- `uno_r3.kicad_pcb`: from [sabogalc/KiCad-Arduino-Boards](https://github.com/sabogalc/KiCad-Arduino-Boards), WTFPL. It is a community redesign with a USB-C connector, not an official Arduino design file.

CircuitSim is an independent project. It is not affiliated with KiCad, Arduino or Anthropic.

By TK-Developer-OSS. Coded with Claude Code.
