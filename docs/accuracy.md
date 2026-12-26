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
| Bipolar transistors | There is no model. In a TO-92 footprint they are wrongly treated as a 2N7000 MOSFET. |
| Differences between individual parts | Values are typical for the logic family, not taken from the datasheet of your part. |
| Nets with missing copper | A net with no copper at all is connected with a drawn wire. Run KiCad's Design Rules Checker. |

## Simplifications

**Both engines**

- The supply on digital boards is fixed at 5 V.
- The inside of an IC is a logic table or a state machine, not transistors.

**Fast engine (CPU boards near real time)**

- It tracks logic and timing margins only. Voltages on screen are drawn afterwards from formulas.
- One CPU per board. A circuit it cannot handle switches to the voltage-level engine, which is much slower.
- Interrupts and reset are sampled between instructions, and the 8088's READY pin is not observed.
- PWM pins show their average voltage.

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
- Analog parts: compared with results that can be worked out by hand.

[Development](development.md#checks) explains how to run these checks.
