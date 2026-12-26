# Supported parts

CircuitSim recognises a part by its footprint name and its **Value** field. The note in the left panel lists parts that were replaced, and parts that could not be simulated.

The machine-readable list is [`kicad_addon/plugins/catalog.json`](../kicad_addon/plugins/catalog.json).

## Basic parts

| Part | Footprint name | Value examples |
|---|---|---|
| Resistor | starts with `R_` | `10k`, `4.7k`, `1M` |
| Capacitor | starts with `C_` or `CP_` | `100n`, `10u`, `47p`, `22p`, `104` (= 100 nF) |
| Potentiometer | starts with `Potentiometer` | `B100k` (linear), `A500k` (log), `C…` (reverse log) |
| Diode | starts with `D_` | `1N4148`, `1N4001`–`1N4007`, `1N5819`, `BAT43`, `1N34` |
| Zener diode | starts with `D_` | `1N4733A`, `BZX79-C5V1`, `5.1V` |
| Bridge rectifier | contains `Diode_Bridge` | any |
| LED | starts with `LED_` | `RED`, `GREEN`, `BLUE`, `WHITE`, … set the colour and the forward voltage |
| RGB LED, 7-segment LED (one digit) | pins named `RA`/`RK`…, or `A`–`G` | `C-551SR`, `HDSP-7503` |
| Transistor | three pins | see below |
| Switch | starts with `SW_` | the value becomes the button name. Push, slide, toggle and DIP switches |

## Transistors

The **Value** decides the model. Gain ranks and package suffixes are understood: `2SC1815-Y`, `2N3904BU`.

| Type | Examples |
|---|---|
| NPN | 2SC1815, 2SC945, 2SC2120, 2SD882, 2N2222, 2N3904, 2N4401, 2N5551, BC547, BC337, S8050, S9013, BD139, TIP31, TIP41, 2N3055 |
| PNP | 2SA1015, 2SA733, 2SA950, 2SB772, 2N2907, 2N3906, 2N4403, BC557, BC327, S8550, S9012, BD140, TIP32, TIP42 |
| Darlington | TIP122, TIP127, MPSA13, BC517, BD679 |
| With built-in resistors | DTC114E, DTC143Z, DTA114E, RN1402, … |
| N-channel MOSFET | 2N7000, 2N7002, BS170, BSS138, AO3400A, IRLZ44N, IRF540N, IRF520N, IRLB8721 |
| P-channel MOSFET | BS250, BSS84, AO3401A, IRF9540N, IRF4905 |
| JFET | 2SK170, 2SK30A, 2SK208, J201, 2N5457, 2N3819 |
| Any other part | write `NPN`, `PNP`, `NMOS` or `PMOS` as the value |

The full list is under `transistors` in `catalog.json`. A transistor whose value is not recognised is left out, and the note says so.

> **Check the pin order.** Transistors in the same package can have different pinouts. A 2SC1815 is E-C-B, and a 2N3904 is E-B-C. If the pin names on your board do not match the real part, the note on the left warns you.

## Timers, relays, sensors and loads

| Kind | Parts |
|---|---|
| Timer | NE555, LMC555 / TLC555 / ICM7555, NE556, ICM7556 |
| Comparator | LM393, LM339, LM311 |
| Driver | ULN2003, ULN2803 |
| Relay | SRD-05VDC and similar, G5V-1, G5V-2, G5LE, or pins named A1, A2, 11, 12, 14 |
| Optocoupler | PC817, TLP621, TLP785, 4N35 |
| Sensor (shown as a slider) | light-dependent resistor (GL5528), thermistor (10 kΩ NTC), force sensor |
| Load (current only) | buzzer, speaker, DC motor, lamp |
| Voltage regulator | 78xx, LM317, AMS1117, LP2950, HT73xx, … |

## Logic

| Family | Parts |
|---|---|
| 74HC / 74HCT / 74LS gates | 00–11, 13, 14, 20, 21, 26, 27, 30, 32, 37, 38, 51, 86, 132, 136 |
| Decoders, selectors, adders | 42, 45–48, 83, 85, 138, 139, 141, 145, 147, 148, 151, 153–158, 238, 247, 248, 251, 253, 257, 258, 280, 283, 521, 688 |
| Flip-flops, latches, registers | 73–76, 107, 109, 112, 164–166, 173–175, 194, 195, 259, 273, 279, 373, 374, 377, 573, 574, 595 |
| Counters | 90, 92, 93, 160–163, 190–193, 390, 393 |
| Buffers | 16, 17, 125, 126, 240, 241, 244, 245, 365–368, 540, 541 |
| 4000 series | 4001, 4002, 4008, 4011–4017, 4020–4030, 4033, 4040, 4042, 4049–4053, 4060, 4066, 4068–4073, 4075, 4077, 4078, 4081, 4082, 4093, 4094, 4510, 4511, 4516, 4518, 4520, 4543, 4584, 40106 |
| Single gates | 74LVC1G00, 02, 04, 08, 32, 34, 86 |

- Manufacturer prefixes and package suffixes are ignored: `SN74HC00N` and `TC74HC00AP` are both `74HC00`, and `CD4017BE` and `TC4017BP` are both `4017`.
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
| Oscillator can | A square wave at the frequency in its value |
| Crystal across a logic gate | A square wave at the frequency in its value. **It always starts.** |
| Voltage regulator (7805, 1117, LP2985, …) | An ideal supply at its output voltage. On boards with discrete parts, the output also drops when the input is too low. |
| Inductor, ferrite bead | 0.5 Ω |
| Fuse | 0.15 Ω |
| P-channel MOSFET on a CPU board | Always on, 0.1 Ω |
| PIC with pin 7 driving RESET | A 50 µs power-on reset pulse. Its program is not run. |

## Parts left out

- Connectors, headers, test points and mounting holes act as wiring only.
- A crystal next to a microcontroller is ignored, because the CPU model keeps its own time.
- USB-serial chips (CH340, FT232R, CP210x, ATmega16U2, …) are not simulated. The console connects to the microcontroller directly.
- CPLDs have no model.
- Monostables (74123, 4538), motor driver ICs (L293D), audio amplifier ICs (LM386), character displays, and digital sensors have no model yet.

If a part you need is missing, [Development](development.md#adding-an-ic) shows how to add an IC.
