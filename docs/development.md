# Development

Code comments and the detailed guide [`CIRCUITS.md`](../CIRCUITS.md) are in Japanese. This page covers the essentials.

## Layout

| Path | Contents |
|---|---|
| `index.html` | The app: UI, 3D view, run loop |
| `ui/` | File menu and board inference (`boards.js`), oscilloscope (`scope.js`), chat (`chat.js`) |
| `sim/` | KiCad parser, part models (`packet_sim.js`), engines, CPUs and devices |
| `kicad_addon/` | KiCad add-on and the chat server |
| `tools/` | Board generators, converters and checks |
| `tests/` | Test of the original engine |
| `*.kicad_pcb`, `*.circuitsim` | Sample boards and their settings |
| `vendor/` | three.js and Tailwind CSS |

There is no build step. Edit a file and reload the page.

## Checks

Checks need Node.js, and Chrome at its default Windows location (the path is at the top of `tools/run_bench.mjs`). They run in headless Chrome on the real GPU, so close anything else that uses the GPU.

```
node tests/test_sim.js
node tools/run_bench.mjs "Bench.runCheck()"
node tools/run_bench.mjs --file=tools/check_analog.js
node tools/run_bench.mjs --file=tools/check_dff.js --page=index.html?board=dff74 --wait=4000
node tools/run_bench.mjs --file=tools/check_z80.js --page=index.html?board=z80 --wait=4000
node tools/run_bench.mjs --file=tools/check_tizix.js --page=index.html?board=tizix --wait=4000
node tools/run_bench.mjs --file=tools/check_uno.js "--page=index.html?board=uno" --wait=2500
```

Which ones to run:

| You changed | Run |
|---|---|
| Part models or the voltage-level engine | `test_sim.js`, `Bench.runCheck()`, `check_dff.js` |
| Analog parts | `check_analog.js` |
| Transistors, 555, relays, 74 / 4000 logic | `check_parts.js`, `check_mixed.js` (run `make_test_boards.mjs` first), `check_pinout.py` |
| Z80 instructions | `check_z80.js`, `check_tizix.js`, `check_zexdoc.js` (about 20 minutes) |
| 8088 instructions | `check_i88_ops.js` |
| AVR instructions or peripherals | `check_avr.js`, `check_uno.js` |

Each `tools/check_*.js` file starts with a comment on how to run it. Some need files that are not in this repository, such as `zexdoc.com` or the 8088 board data. Add `--shot=out.png` to save a screenshot.

## Adding a sample board

1. Put the `.kicad_pcb` file in the repository root and convert it with `tools/pcb2js.py`, so that the page can read it from `file://`.
2. Write a `.circuitsim` file next to it, with `key`, `order` and `web`. `dff_74ls00.circuitsim` is a small example, and [Project files](project-files.md) lists the settings.
3. Run `python -I tools/build_samples.py`. Do not edit `boards/samples.js` by hand.
4. Open `index.html?board=<key>`.

To try a board without adding it to the samples, just open the `.kicad_pcb` in the app.

## Adding an IC

A combinational IC needs only a pin list and a truth table in `IC_MODELS` in `sim/packet_sim.js`:

```js
'74LS00': {     // quad 2-input NAND
    vcc: '14', gnd: '7', elec: 'ttlLS',
    inputs: ['1', '2', '4', '5', '9', '10', '12', '13'], outputs: ['3', '6', '8', '11'],
    lut: lutOf(8, (x) => [0, 1, 2, 3].reduce((o, g) => o | (((x >> (2 * g)) & 3) === 3 ? 0 : 1 << g), 0)),
},
```

- The key must match the part's Value in KiCad.
- Bit *n* of `x` is pin `inputs[n]`, and bit *n* of the result is pin `outputs[n]`.
- `elec` selects the pin characteristics, such as `ttlLS`.
- A 74-series part that should exist in HC, HCT and LS goes in `LOGIC74` instead, once per function.
- The table has 2ⁿ entries for *n* inputs, so keep it to about 16 inputs.

ICs with internal state, such as counters and memories, also need shader code in both engines. `CIRCUITS.md`, section 6, describes this.

Afterwards, run `node tools/export_catalog.js` to update the add-on's list of known parts.

## Checking a schematic before layout

`tools/net2board.py` turns a KiCad netlist into a circuit without a board:

```
kicad-cli sch export netlist --format kicadsexpr -o board.net board.kicad_sch
python tools/net2board.py board.net board.js --name MY_BOARD
```

`tools/check_cf_ide.js` shows how to run the result in a check.
