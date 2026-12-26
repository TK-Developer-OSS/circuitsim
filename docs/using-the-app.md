# Using the app

The interface is in Japanese. This page gives the English meaning of each label you need.

![Overdrive board with the oscilloscope](images/overdrive.jpg)

- **Left panel**: the open board, its switches, output voltages, supplies and knobs.
- **Right panel**: circuit time, the time scale, and CPU / GPU / memory load.
- **Bottom left**: 閉じる (Close) and 質問する (Ask).

Drag to rotate the view, and use the mouse wheel to zoom.

## Time scale

The time scale (**スケール**) sets how much circuit time passes in one second on screen. It is the most important control.

| Step | Slowdown | Good for |
|---|---|---|
| 1 s (実時間, real time) | none | Running firmware, blinking LEDs, typing in a console |
| 10 ms, 1 ms | 100×, 1,000× | Audio, slow signals |
| 1 µs | 1 million× | Watching clocks and logic switch |
| 100 ns, 10 ns, 1 ns | 10 million× to 1 billion× | Propagation delay and edges |

The slider covers the values in between. **停止** pauses, and **リセット** starts again from power-on.

Boards with a CPU use a fast engine down to about 1 ms per second and a voltage-level engine below that. [How it works](how-it-works.md) explains the difference. If the GPU cannot keep up with the selected scale, the circuit simply runs slower than requested, or idle time is skipped; the right panel shows the speed actually reached.

## Voltages

- Copper, pads and vias are coloured by voltage. Point at any of them to see the net name and the voltage.
- Moving dots show current in the tracks.
- The boxes in the left panel show the board's main outputs.

### Fast signals

A monitor cannot show a 1 MHz square wave in real time. On small boards, a signal that would switch at 60 Hz or more on screen is drawn as steadily High, and its voltage is shown as a range, for example `approx. 0.0V〜5.0V`. These are the lowest and highest values in the last cycle, rounded to 0.1 V. Slow the time scale down to see the signal actually switch.

This applies to boards with up to 48 nets, not to CPU boards or audio boards.

## Oscilloscope

On small boards, **click an output box, pad, via or track** to attach the scope to that net. **Shift + click** attaches the second channel. For fast signals, the vertical and horizontal scales are set automatically.

- **DC（0 V が中心）** centres the trace on 0 V. **AC（平均を中心）** centres it on the average, which helps with a small ripple on a large voltage.
- **停止** freezes the trace, and ✕ removes the scope.
- The trigger is the rising edge of channel 1.

The scope is not available on CPU boards or boards with more than 48 nets.

## Switches

Every switch on the board becomes a button in the left panel, with its key in brackets. Hold the button or key to close the switch. Shift + click keeps it closed. Slide, toggle and DIP switches flip on each click. A slide switch in the battery line starts in the on position.

## Supplies, generators and knobs

On analog boards, a DC supply is attached to the power jack and a sine generator to the input jack. Their values can be changed while the circuit runs.

On boards with transistors, a 555, relays or 4000 logic, CircuitSim looks for the supply in this order: a battery, a DC jack, a two-pin connector with a voltage in its value, then a net named like `+9V` or `VCC` (taken as 5 V). A net named `GND`, or the negative side of the battery, is 0 V.

Potentiometers appear as sliders, and so do light, temperature and force sensors.

## Consoles and firmware

- The `tizix` board has a serial console. Wait for the countdown, click the console and type `ls` or `ps`.
- The `uno` board has a sketch menu and a serial monitor. **.hex を読んで書き込む** loads your own `.hex` file. This has not been tested with files built by the Arduino IDE. A sketch that is new to your browser takes a few seconds to prepare. **準備中** (preparing) is shown until then, and the board starts from time zero at full speed.

![tizix running on the Z80 board](images/tizix.jpg)

## Ask about the board

![The chat answering a question about a 1 kΩ resistor](images/chat.jpg)

**質問する** (Ask) opens a chat about the board on screen. Write in any language. Questions like these work well:

- What does this circuit do?
- Why isn't it working?
- What is R1 for? What happens if I remove it?
- What should I watch out for when I build it?

It knows the parts list, the nets, and the voltages at the moment you ask. It answers questions about the board and the electronics you need to understand, fix or build it, and declines everything else.

Things to know:

- **It uses your own Claude Code and your own subscription.** Nothing is sent until you ask the first question. Each question sends the board's parts list, its nets and the current state of the screen to Claude.
- **Answers can be wrong.** Check part values and pinouts against the datasheet.
- It cannot change your board, read your files or use the web.
- It cannot see a net that is only partly routed. KiCad's Design Rules Checker can.
- The conversation is not saved. It is gone when you close CircuitSim.

## Saving

**プロジェクトを保存** (Save project) downloads a `.circuitsim` file with the current settings, such as knob positions and supplies. Put it next to the `.kicad_pcb` file and open both together next time. The format is described in [Project files](project-files.md).
