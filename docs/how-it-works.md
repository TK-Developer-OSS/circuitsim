# How it works

CircuitSim is a static web page. It reads a KiCad board, builds a circuit from it, and solves the circuit in WebGPU compute shaders. three.js draws the board.

```
.kicad_pcb → parser → circuit (nets + part models) → engine (WebGPU) → 3D view, scope, console
```

There are several engines, because one method cannot cover both a nanosecond edge and a program running in real time.

| Engine | File | Used for |
|---|---|---|
| Voltage level | `sim/engine.js` | Digital circuits, and CPU boards slowed down to about 1 µs per second or less |
| Analog and discrete parts (sparse matrix) | `sim/dk.js` | Op-amps, and boards with discrete parts: transistors, 555, relays, diodes, capacitors, 74 / 4000 logic |
| Bus cycle | `sim/proc.js` | Z80 and 8088 boards near real time |
| Translated AVR code | `sim/mcu.js` | ATmega328P boards near real time |
| Row based (experimental) | `sim/tensor.js` | Not connected to the app yet |

When the time scale crosses between engines, the Z80 and Uno boards carry on from the same state. The 8088 board restarts from power-on.

## Voltage-level engine

Time moves in small fixed steps, 1 ns at the 1 µs scale. In each step the engine works out the charge that moves through every element, and gets the voltages from the charge stored on each net. Charge is therefore conserved even when the iteration has not fully converged.

ICs are logic tables or state machines with electrical pins: output resistance, input threshold and propagation delay.

At the slowest scales it can also treat each track as a chain of inductors and capacitors, so that delay and reflections appear.

## Bus-cycle engine

One clock at 8 MHz is 125 ns, and a single GPU thread needs tens of nanoseconds for one memory read. There is no time to evaluate every IC on every clock edge.

Instead, the engine works in whole CPU bus cycles:

1. **When the board loads**, it traces each type of bus cycle through the surrounding logic with three values: 0, 1 and unknown. The result is a table of where the CPU's data comes from, what gets written, how much timing margin is left, and what goes wrong.
2. **While running**, the CPU executes instructions and looks up that table. No voltages are solved.
3. **For the display**, voltages are calculated afterwards from formulas.

The table is split only on the address bits and signals that change the result. On the 8088 board, 108 traces cover 12,288 combinations.

When a cycle goes wrong, such as a floating line being latched or two outputs fighting, the engine stops and shows a timeline of every line in that cycle.

## CPU instructions are written once

Each CPU is defined in one file: `sim/z80.js`, `sim/i8088.js` and `sim/avr.js`. The shaders for the fast and the precise engine are both generated from it, so the two cannot drift apart.

## The chat

```
page ── http://127.0.0.1 ──> kicad_addon/plugins/chat.py ──> your Claude Code
```

A web page cannot start a program, so a small local server passes questions to Claude Code. It listens only on `127.0.0.1`, and accepts only requests that come from a local file and carry a random token created at startup. It exits about 10 minutes after the last CircuitSim window closes.

Claude Code is started without any tools. The rules that keep it on topic are in [`SKILL.md`](../kicad_addon/plugins/skills/circuitsim-chat/SKILL.md) (Japanese) and are always sent as the system prompt.

## Why it runs from `file://`

You can open `index.html` without a web server or special browser flags. The cost is that the page cannot read other files freely, so sample boards, ROMs and disk images are stored as `.js` files.
