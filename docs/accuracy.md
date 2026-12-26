# Accuracy and limits

CircuitSim is for learning, and for catching mistakes before you order a board. It is not a replacement for SPICE, a datasheet or a real measurement.

**A circuit that works here can still fail on the bench.** Accuracy has not been measured against real hardware.

## What it is good at finding

- Wiring mistakes: swapped pins, missing connections in the schematic, wrong address decoding
- Floating inputs and lines
- Two outputs driving the same line
- Wrong logic
- Data that is latched before it has settled
- Firmware that does not start on your wiring

## What it does not tell you

| Not checked | Why it matters |
|---|---|
| Whether a crystal really starts | Here it always oscillates. A real one depends on the load capacitors, the feedback resistor, the gate type and the layout. |
| Power supply noise | Digital circuits work here without the 0.1 µF decoupling capacitor next to each IC. Real ones may not. |
| Heat and damage | Nothing overheats or burns out. An LED without a resistor will not fail here. |
| Crosstalk and interference | Not modelled. |
| Breakdown and overload | Transistors have no voltage, current or power limit. A relay coil or motor makes no voltage spike, so a missing flyback diode goes unnoticed. |
| Differences between individual parts | Values are typical for the logic family, not taken from the datasheet of your part. |
| Nets with missing copper | A net with no copper at all is connected with a drawn wire. Run KiCad's Design Rules Checker. |

## Simplifications

**Both engines**

- The supply on logic-only and CPU boards is fixed at 5 V. Boards with discrete parts use the voltage of the battery, jack or supply net.
- The inside of an IC is a logic table or a state machine, not transistors.

**Fast engine (CPU boards near real time)**

- It tracks logic and timing margins only. Voltages on screen are drawn afterwards from formulas.
- One CPU per board. A circuit it cannot handle switches to the voltage-level engine, which is much slower.
- Interrupts and reset are sampled between instructions, and the 8088's READY pin is not observed.
- PWM pins show their average voltage.

**Boards with discrete parts (transistors, 555, relays, 4000 logic, …)**

- Transistors use the Ebers-Moll equations with a typical gain. The gain does not change with current or temperature.
- The time step is 1 to 33 µs, chosen from the resistors and capacitors. Anything faster, such as the switching edge itself, is not shown.
- A slow oscillator can be a few percent off the value from the formula.
- Sensors, buzzers and motors are resistors. Sound and rotation are not simulated.
- There is no fixed size limit. The work grows roughly in proportion to the board. On an RTX 3060 Ti, 64 copies of a two-transistor blinker (128 transistors, 386 nodes) still run in real time. Larger boards open, but run slower than real time.
- Long amplifier chains and resistor meshes are the slow case. Three or more high-gain stages may not reach real time.
- A step that does not settle, such as the instant a multivibrator flips, is continued in the next step.

**Analog boards**

- Op-amps have a gain-bandwidth limit, a slew-rate limit and output limits, but no input current, input voltage range or noise.
- They do not run in real time. The overdrive sample runs at about 1/100 of real time.

**Arduino Uno sample**

- The USB-side microcontroller, the DC jack regulator and the crystal are not simulated. The board is always powered from USB.
- The watchdog, analog comparator, input capture and bootloader are missing, and nothing is attached to SPI or I²C.

## How it has been tested

- Z80: all 67 tests of zexdoc pass.
- 8088: every instruction is compared with recordings from a real CPU.
- ATmega328P: instructions are compared with a separately written calculation, not with a real chip.
- Analog parts, transistors, timers and relays: compared with results that can be worked out by hand.
- Logic pin numbers and transistor pinouts: compared with the KiCad symbol libraries.

[Development](development.md#checks) explains how to run these checks.
