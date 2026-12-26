<!--
  Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
-->
# CircuitSim

CircuitSim loads KiCad board files (`.kicad_pcb`) and runs the circuit in the browser.
Computation runs on WebGPU; the board is shown in 3D with three.js (WebGL). The goal is "virtual prototyping": checking wiring, logic and timing margins before you buy parts and build the board.

**This is the development repository.** Contents and usage may change without notice. Documentation, UI text and code comments are in Japanese.

## Status

- **Boards with a CPU run in real time.** A Z80 board (8 MHz) and an 8088 board (4.9 MHz) run at 1 second of circuit time per 1 second on screen.
- **A small OS boots.** On the Z80 board, [tizix (A scratch-built, preemptive multitasking OS for Z80 and beyond (8-bit & 16-bit retro CPUs), engineered to thrive in just 32KB of RAM. Inspired by FUZIX, coded by AI.)](https://tk-developer-oss.github.io/tizix/) boots from an SD card, and you can type `ls` or `ps` in the on-screen console.
  On the 8088 board (a hand-wired wire-wrap board; its board data is not in this repository), the 8088 port of tizix boots from a CF card and its shell works.
- **An Arduino Uno R3 board runs in real time.** The ATmega328P (16 MHz) runs its program with timers, PWM, UART, ADC and interrupts; the program is translated into shader code block by block, which runs at about 4.5 times real time. The bundled sketches (blink, serial, analog input, LED wave) are hand-assembled, not built with the Arduino toolchain. A `.hex` file can be loaded from the UI, but files produced by the Arduino IDE have not been tested yet.
- **CPU instructions are tested.** All Z80 instructions pass the 67 tests of zexdoc. All 8088 instructions are compared against behaviour recorded on a real CPU (`tools/check_i88_ops.js`).
- **Slowing time down switches to voltage-level simulation.** The time scale has 7 steps — 1 s, 10 ms and 1 ms of circuit time per on-screen second (fast engine), and 1 µs, 100 ns, 10 ns and 1 ns (precise engine) — plus a slider between them. On the Z80 boards, the state is handed over at an instruction boundary when the step changes.
- **A new precise engine is in progress** (`sim/tensor.js`, not yet connected to the UI). On the same circuits it is 30–70 times faster than the current precise engine, and it runs 720,000 rows (2,048 copies of the ALU board) at 11 µs per tick.

## Features

- **Reads KiCad boards directly.** Pads, tracks, vias and zones are read and shown in 3D. Tracks and pads are coloured by their voltage, and hovering over copper shows its voltage.
- **Runs a KiCad schematic netlist as a circuit** (`tools/net2board.py`), so wiring can be checked before a board is laid out.
- **Shows wire-wrap boards** (`tools/pcb_wirewrap.py`): for a board without tracks, it draws a wire from pad to pad for each net. `tools/auto_place.py` moves parts left outside the board outline into free space inside it.
- **Stops and records when something goes wrong**: latching a floating line, two outputs driving the same bus, latching data before it settles (setup time too short), an uncertain RAM write, and so on. The UI shows the circuit time, bus cycle type, address, and a timeline of every line in that cycle (it can be saved as JSON).
- **CPU and device models**: Z80, 8088 (minimum mode), ATmega328P, ROM, RAM, latches, bus buffers, FT245RL (USB FIFO), SD card (SPI), CF card (True IDE, 8-bit), 74-series and 74LVC1G logic, 2N7000, LEDs, resistors and switches.
- **KiCad add-on** (`kicad_addon/`, in development, not yet packaged for the Plugin and Content Manager): a button in the PCB editor opens the saved board in CircuitSim. Parts the built-in table cannot identify are mapped by your own locally installed Claude Code (this uses your subscription; the add-on never reads your credentials).
- **Ask about your board**: a chat panel answers questions about the open board, samples included ("why doesn't this work?", "what is R1 for?"), again through your own Claude Code. It is meant for beginners and refuses anything unrelated to the board. It needs Claude Code and Python (the one bundled with KiCad works), and CircuitSim must be started from the add-on or `start.bat`. The model gets no tools: it only sees the parts list and the current on-screen voltages. Answers may be wrong.
- **Oscilloscope**: click an output, pad, via or track to attach a two-channel scope (small boards solved by the precise engine). Signals that switch at 60 Hz or faster on screen are shown as an approximate range such as `approx. 0.0V〜5.0V` instead of flickering.
- **On-screen console**: a terminal on the FT245RL. It supports typing, pasting, scrollback (mouse wheel, Shift + PageUp / PageDown) and clearing.
- **Sample boards** (choose with `?board=`)

  | `?board=` | Contents |
  |---|---|
  | `z80` | Z80 + ROM + RAM + LEDs, 8 MHz in real time |
  | `z80fast` | Same board with a program without delay loops (for slow-motion viewing) |
  | `tizix` | Z80 board that boots tizix |
  | `uno` | Arduino Uno R3 (ATmega328P, 16 MHz), with a serial monitor and a sketch selector |
  | `unoled` | The same Uno with 4 external LEDs on PWM pins, showing a brightness wave |
  | `od` | Overdrive guitar pedal (4558 op-amp, diode clipping), with an oscilloscope |
  | `alu` | 2-bit ALU (74LVC1G × 32) |
  | `dff74` | D flip-flop (74LS00) |
  | `dff` | D flip-flop (2N7000 × 13) |
  | `sr` | SR flip-flop (2N7000 × 2) |

  `i8088` and `i8088t` (the 8088 board) are in the list, but cannot be opened as is because their board data is not included.

## Design highlights

### Fast engine for real time (`sim/proc.js`)
- **The unit of progress is one CPU bus cycle, not a time step.** One clock at 8 MHz is 125 ns, while a single GPU thread needs tens of ns for one memory read. Evaluating ICs one by one on every clock edge is orders of magnitude too slow.
- **The response of the surrounding circuit is tabulated at load time.** For each bus cycle type, the circuit is traced with three-valued logic (0 / 1 / unknown), and the table records where the value the CPU latches comes from, which writes happen, the timing margin and any fault flags. At run time no voltages are solved; the CPU executes instructions and looks up the table.
- **The table is split only on the bits that matter.** Tracing starts with no bits fixed; only when the result is undetermined is one relevant bit chosen and split into 0 / 1. On the 8088 board, 12,288 combinations need only 108 traces, and building the table went from 96 s to 0.1 s.
- **One GPU thread runs one board.** Speed is set by how many real branches and memory reads each instruction needs, so a single ROM read returns the instruction type and the next two bytes, ordinary reads and writes take a shortcut that skips the table, and rare events (interrupts, reset, devices) are gathered into one branch.
- **Voltages are computed afterwards.** A DC solution is found once per line, and transitions are drawn as exponential approaches with the line's time constant.

### Precise engine (`sim/engine.js`)
- **Charge moves in "packets".** Each step determines the charge that moves through every element, and voltages come from the charge stored on each line's capacitance. Charge is conserved exactly, regardless of how well the iteration converged.
- **Etched board tracks can be solved as LC ladders.** Assuming a single-sided FR-4 board, a track is divided into cells of the length a signal travels in 10 ps (1.8 mm), so reflections and track delay appear.

### New precise engine in progress (`sim/tensor.js`)
- **Every element of the circuit (lines, parts, IC pins, IC logic) is one row, and every row reads only the values from the previous tick to compute the next tick, all at once.** It runs in parallel, much like a matrix operation.
- **The one-tick lag is used to model propagation delay.** An IC output reserves the tick at which it will switch, from the time its inputs changed and its propagation delay, so splitting a circuit across several workgroups does not change the result.
- The cost of each part was measured on the GPU (about 9.5 ns per 32-bit read from shared memory, about 25 ns per branch, and so on), and the engine was rebuilt to reduce the number of words each row reads per tick.

### General
- **CPU instructions are written in one place only** (`sim/z80.js` for the Z80, `sim/i8088.js` for the 8088, `sim/avr.js` for the ATmega328P and its peripherals). The shaders (WGSL) for both engines are generated from them.
- **Works from `file://`.** ROM and disk images are stored as JS files (gzip + base64), so no special Chrome flags are needed. RAM and ROM contents live in GPU memory (VRAM).
- **Rendering does not hold back computation.** Computation and rendering share the same GPU queue, so static part geometry is merged per material (on the 8088 board, draw calls went from 2,204 to 93), and frames are skipped while computation is behind.

## Things to keep in mind

### Analog simplifications
- **The fast engine does not solve voltages.** It tracks logic and timing margins only; the voltages on screen are drawn afterwards. Each net is a single node (no track delay, reflection or crosstalk), and the supply is fixed at 5 V.
- **A crystal always oscillates.** If it sits across a logic gate, it is replaced by an ideal oscillator at the frequency in its value. Whether the real circuit would start is not checked.
- **In the precise engine, IC internals are still logic tables.** The analog parts are the IC pins (output resistance, thresholds, propagation delay) and the resistors, transistors and LEDs.
- **IC electrical parameters are representative values per logic family** (74LS, 74HC, …), not datasheet values for each part number.
- **Accuracy has not yet been measured against real hardware.** The author's rough estimate: logic and function above 90 % in both engines; timing margins 50–60 % (fast) and 60–70 % (precise); power and noise effects are almost not reproduced. Wiring mistakes, decoding mistakes, bus contention and floating lines are caught; malfunctions caused by power or noise are not.

### Limits of the fast engine
- One CPU per board. Supported parts are table-driven ICs, ROM, RAM, latches, bus buffers, the devices above, and NMOS transistors with a pull-up. Other circuits switch to the precise engine automatically.
- Interrupts and reset are sampled only at instruction boundaries. Writes and device actions happen together at the end of each instruction. READY on the 8088 is not observed.
- On the 8088 board, switching between the fast and precise engines restarts from power-on.
- On the Uno board, the USB-side microcontroller (ATmega16U2), the DC jack regulator and the crystal are not simulated (the board is fixed to "powered from USB"; the serial monitor is wired straight to the ATmega328P's UART). The watchdog, analog comparator, input capture and bootloader are missing, and SPI / I2C have no devices attached. In the fast engine, PWM pins show their averaged voltage. ATmega328P instructions were checked against an independently written calculation (`tools/check_avr.js`), not against a real chip.

### Environment
- Requires Chrome or Edge with WebGPU. three.js is bundled, so no internet connection is needed (except for the Claude Code features).
- Development and measurements were done on an NVIDIA RTX 3060 Ti. Other GPUs have not been tested.
- Shaders are built per circuit, so the first time a circuit is opened takes about 5–15 seconds (Chrome caches them in its profile, so later loads are fast).
- A single GPU dispatch that runs for several seconds can make the driver reset. The engines limit the length of each dispatch; take care when adding your own computation.

### Not included in this repository
- The board data of the 8088 board, and its ROM and disk images.
- zexdoc (`tools/check_zexdoc.js` takes a `zexdoc.com` you provide yourself).

## Running

- Open `index.html` in Chrome or Edge. On Windows, `start.bat` opens it in a dedicated Chrome (or Edge) window.
- Open a `.kicad_pcb` or a sample from the file menu, or choose a sample with a URL such as `index.html?board=tizix`.

## Adding circuits

`CIRCUITS.md` (Japanese) describes how to add a new board or IC model. Generating boards and KiCad projects uses Python and KiCad 10 (`kicad-cli`) (`tools/gen_pcb.py`, `tools/gen_dff.py`, `tools/gen_kicad_project.py`).
`CIRCUITSIM.md` (the design log), referred to in `CIRCUITS.md` and in code comments, is not included in this repository.

## Checks

Checks run inside headless Chrome, using Node.js:

```
node tools/run_bench.mjs "Bench.runCheck()"
node tools/run_bench.mjs --file=tools/check_dff.js --page=index.html?board=dff74 --wait=4000
node tools/run_bench.mjs --file=tools/check_z80.js --page=index.html?board=z80 --wait=4000
node tools/run_bench.mjs --file=tools/check_tizix.js --page=index.html?board=tizix
node tools/run_bench.mjs --file=tools/check_tensor.js
```

The other checks are described at the top of each `tools/check_*.js`.

## Bundled third-party files

- `vendor/three-0.160.0/`: three.js (MIT License).
- `vendor/tailwindcss-browser-4.3.5.js`: Tailwind CSS (MIT License, `vendor/tailwindcss-LICENSE`).
- `z80_tizix.data.js`: the tizix kernel ROM and SD card image ([tizix](https://tk-developer-oss.github.io/tizix/) is MIT License, Copyright (c) 2026 TK-Developer-OSS).

- `uno_r3.kicad_pcb`: an Arduino Uno R3 board from [sabogalc/KiCad-Arduino-Boards](https://github.com/sabogalc/KiCad-Arduino-Boards) (WTFPL). It is a community redesign with a USB Type-C connector, not an official Arduino design file.

## License

MIT License (`LICENSE`). Bundled files follow their own licenses (see "Bundled third-party files" above).

## Author

TK-Developer-OSS <tk.oss.developer@gmail.com>

Coded with Claude Code (Fable / Opus).
