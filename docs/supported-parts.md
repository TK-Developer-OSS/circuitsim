# Supported parts

CircuitSim recognises a part by its footprint name and its **Value** field. The note in the left panel lists parts that were replaced, and parts that could not be simulated.

The machine-readable list is [`kicad_addon/plugins/catalog.json`](../kicad_addon/plugins/catalog.json).

## Basic parts

| Part | Footprint name | Value examples |
|---|---|---|
| Resistor | starts with `R_` | `10k`, `4.7k`, `1M` |
| Capacitor | starts with `C_` or `CP_` | `100n`, `10u`, `47p`, `22p`, `104` (= 100 nF) |
| Potentiometer | starts with `Potentiometer` | `B100k` (linear), `A500k` (log), `C…` (reverse log) |
| Diode | starts with `D_` | `1N4148`, `1N914`, `1N4001`–`1N4007`, `1N34`, `OA90` |
| LED | starts with `LED_` | any |
| N-channel MOSFET | starts with `TO-92`, or the value | `2N7000` |
| Switch | starts with `SW_` | the value becomes the button name |

> **Watch out for TO-92 transistors.** Any part whose footprint name starts with `TO-92` is currently simulated as a 2N7000 MOSFET, whatever its value says. That includes bipolar transistors such as the 2N3904, so results for those circuits are wrong.

## Logic

| Family | Parts |
|---|---|
| 74HC / 74HCT / 74LS gates and decoders | 00, 02, 04, 08, 10, 11, 14, 20, 21, 27, 30, 32, 86, 132, 138, 139, 151, 153, 157, 158, 283 |
| Latches, buffers and counters | 74HC573, 74HC574, 74HC541, 74AHC541, 74HC245, 74HC74, 74LS161 |
| Single gates | 74LVC1G00, 02, 04, 08, 32, 34, 86 |

- Manufacturer prefixes and package suffixes are ignored: `SN74HC00N` and `TC74HC00AP` are both `74HC00`.
- Other families use the closest one available. AC, AHC and VHC use HC; ACT and VHCT use HCT; ALS, F, S and plain 74 use LS.

## CPUs, memory and devices

| Kind | Parts |
|---|---|
| CPU | Z80, 8088 (minimum mode), ATmega328P |
| Memory | 28C256 (ROM), 62256 (32 KB RAM), AS6C4008 (512 KB RAM) |
| Devices | FT245RL (USB FIFO), SD card (SPI), CF card (True IDE, 8-bit) |

The fast engine supports one CPU per board.

## Op-amps

4558, TL072 / TL082 / LF353, LM358 / LM2904, LMV358, NE5532, LM324 / LM2902, TL074 / TL084 / LF347.

## Parts replaced by something simpler

| Part | Simulated as |
|---|---|
| Small N-channel MOSFETs (2N7002, BSS138, BS170, …) | 2N7000 |
| Oscillator can | A square wave at the frequency in its value |
| Crystal across a logic gate | A square wave at the frequency in its value. **It always starts.** |
| Voltage regulator (7805, 1117, LP2985, …) | An ideal supply at its output voltage |
| Inductor, ferrite bead | 0.5 Ω |
| Fuse | 0.15 Ω |
| P-channel MOSFET power switch | Always on, 0.1 Ω |
| PIC with pin 7 driving RESET | A 50 µs power-on reset pulse. Its program is not run. |

## Parts left out

- Connectors, headers, test points and mounting holes act as wiring only.
- A crystal next to a microcontroller is ignored, because the CPU model keeps its own time.
- USB-serial chips (CH340, FT232R, CP210x, ATmega16U2, …) are not simulated. The console connects to the microcontroller directly.
- CPLDs have no model.
- Bipolar transistors (see the warning above), relays, displays, motors and sensors have no model yet.

If a part you need is missing, [Development](development.md#adding-an-ic) shows how to add an IC.
