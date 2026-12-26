# Project files (`.circuitsim`)

A `.circuitsim` file holds the CircuitSim settings for one board. It is JSON and sits next to the `.kicad_pcb` file. It is optional: anything it leaves out is worked out from the board.

You can create one with **プロジェクトを保存** (Save project) in the app. The KiCad add-on also writes one.

```json
{
  "circuitsim": 1,
  "board": "my_board.kicad_pcb",
  "settings": {
    "title": "My board",
    "note": "Press CLK to store D.",
    "outputs": ["Q", "QN"],
    "toggle": ["D"],
    "keys": { "D": "d", "CLK": "c" },
    "parts": {
      "U3": { "value": "TA75558P", "why": "Same pinout as the 4558" },
      "U7": { "drop": true }
    }
  }
}
```

## Settings

| Key | Meaning |
|---|---|
| `title`, `sub`, `note` | Text in the left panel |
| `outputs`, `outputLabels` | Nets shown as voltage boxes, and their display names. Write net names without the leading `/`. |
| `on` | Switches that start closed |
| `toggle` | Switches that flip on each click. Other switches close only while held. |
| `keys` | Keyboard key for each switch |
| `keyToggle` | `true`: the keys of `toggle` switches flip on each press |
| `parts` | Per part: `value` simulates it as another part, and `drop: true` leaves it out |
| `scale` | Starting time scale as a power of ten: `0` is real time, `-6` is 1 µs per second |
| `instruments` | External DC supplies and sine generators attached to connectors |
| `pots`, `potLabels` | Knob positions from 0 to 1, and knob names |
| `scope` | Oscilloscope setup: `ch`, `vdiv` (V/div), `ac`, `tdiv` (ns/div) |
| `prepare` | `"analog"` selects the analog engine |
| `mixed` | `true`: board with discrete parts. Runs in real time from power-on, with the step in `tickNs`. |
| `supply` | Highest supply voltage, used for the colours |
| `tickNs`, `solveMaxNs` | Fixed step, and the largest step allowed, in ns |
| `noSkip` | `true`: never skip time when the GPU falls behind. Needed for circuits with a clock. |
| `waveMaxNs`, `groundPlane`, `supplyR`, `vthMismatch`, `K`, `maxStep` | Solver tuning. See `CIRCUITS.md` (Japanese). |

An instrument looks like this:

```json
{ "ref": "VIN", "kind": "sine", "at": "J2", "plus": "T", "minus": "S", "freq": 440, "amp": 0.1, "r": 1, "label": "Generator" }
```

`kind` is `dc` or `sine`, `at` is the connector, `plus` and `minus` are its pins, `dc` and `amp` are in volts, and `r` is the internal resistance in kΩ. A DC supply can use `net` (and `netMinus`) instead of `plus` and `minus`.

## Written by the add-on

`conversion` records when and how the parts were mapped, with a fingerprint of the parts. While the fingerprint matches the board, the add-on reuses the settings.

## Only for bundled samples

`key` (the name used in `?board=`), `order`, `web`, `make` and `data` are used by `tools/build_samples.py`, which turns the `*.circuitsim` files in the repository root into `boards/samples.js`.
