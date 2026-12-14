# The native Zynthian engines and the qualification store

Status: proposed (2026-12-02). A design, not a build: the smallest honest answer is one record kind the
store already has, written by one small tool, and the decision below is to write that tool only when a
consumer of the record exists.

## What is outside plugin-qualify today

A Zynthian plays three kinds of sound source that are not plugins: ZynAddSubFX, setBfree and FluidSynth
(and Pianoteq's standalone, Aeolus, Sfizz' standalone where the image has them). Each is a program the
Zynthian service starts and wires with JACK, not a `.so` a host loads. plugin-qualify's sweep finds every
`.clap` and every LV2 plugin on the search paths and measures each in the probe runner's child; a program
has no `instantiate`, no `process()` the interposer can watch, no pin plugin-hostd could hold, and no place
in plugin-hostd's chain. The Pi sweep of 2026-12-02 (`plugin-qualification#242`) counted 1 425 plugins and
these engines nowhere, correctly: they are not what the store describes.

Two of them exist as plugins too. FluidSynth plays through the FluidPlug LV2 bundles (25 soundfont
instruments, each a plugin) and calf's Fluidsynth, and those are in the store. ZynAddSubFX ships an LV2
upstream (`zynaddsubfx.lv2`) and setBfree ships `b_synth`, but the Pi's record set (`records/rpi5`,
zynthian-vangelis) holds neither, only `setbfree-controller`: on the image they are installed as the
programs Zynthian starts, not as plugins on the LV2 path. So the question is narrower than it looks: what
a record of the *standalone program* would say that a plugin's record does not, and who would read it.

## What a qualification record is for

A record answers one host's question: may this plugin be added to a chain, in which tier, at what cost
and latency, and with which conditions (store spec, sections 3 and 4). Its consumers are plugin-hostd
(the pin and the verdict), the console's planner (cost per cell, memory per instance) and the
`/plugins` page (tier and cost). None of them adds a standalone program to a chain. Zynthian's own
engine manager (`zyngine`) starts the programs by its own layer model and asks nothing of a
qualification. A record nobody reads is decoration.

The one thing a standalone engine shares with a plugin is a *cost on this machine*: how much of a Pi 5 a
ZynAddSubFX with sixteen voices at 48 kHz / 256 frames takes, and what it holds in memory. That figure
has a reader: the benchmark pages (openmixer-www `benchmarks`, `zynthian-proposal/evidence`) carry
exactly these numbers for the strip set, Pianoteq and Surge XT, measured by the bench harness
(plugin-hostd#381), not by the qualification sweep.

## The three options

1. **No record.** The engines stay outside the store; the bench pages carry their cost. Honest and
   free. Loses nothing a consumer reads today.

2. **A `machine` record of the engine as a program.** The store's `host_class` layer already keys
   records by machine class (`rpi5`); a record with `format: "program"`, `uri: "zynthian:zynaddsubfx"`,
   `binary` the ELF digest of the executable (plugin-db's `elf-load/1`, as for a plugin), one cell per
   rate/quantum with `cost` and `memory` from a run of the program under the probe runner's limits (it
   can spawn any child under the wall clock, RLIMIT_DATA and the cgroup; the child here is the engine
   with a JACK client and a MIDI feed, as `tools/isolated-step.mjs` does for a plugin alone in a worker),
   and `verdicts: []`, since no host decides anything from it. The store's writer refuses an unknown
   `format` word by name (`word-unknown`), so this needs one word added to the plugin-qualification-db
   contract (`format` values) and the console's reader ignoring a format it does not host. Cost: a word,
   a 200-line measuring tool, one record kind the planner never reads.

3. **Qualify the engine's LV2 and name the standalone as its "other form".** ZynAddSubFX's and
   setBfree's LV2 records exist (or will, once their timeouts are measured again under the slow-load run
   of this change); a `forms` field on the record naming the standalone executable's digest would let a
   reader say "the plugin form was measured; the program form is the same DSP". False precision: the
   standalone's threading, its JACK client and its own GUI make its cost a different measurement, and a
   record must never claim a figure it did not take (CONTRIBUTING: no hardware claim from a soft meter;
   nothing absent reads as fitting).

## Decision

Option 1 now, option 2 when a consumer exists, option 3 never.

The consumer that would make option 2 worth building is a Zynthian layer planner that refuses or warns
before starting an engine the machine cannot carry beside what already plays, the way the console's
planner reads a plugin's cost. Zynthian has no such planner today and its maintainer has not asked for
one (the Zynthian book, the upstream PR list). Until then the bench pages are the record of what the
engines cost, with a method and a date, which is more than a `verdicts: []` row would say.

What this change does for the engine that IS a set of plugins: FluidPlug's 25 soundfont instruments were
recorded `probe.timeout` before instantiating under the 60 s budget on the Pi; the slow-load run gives
them one cell under 240 s, and a load that ends is then measured whole.

## Not decided here

- Whether Zynthian's engine manager should read the store at all (owner's, with the maintainer).
- The `program` format word, which belongs to plugin-qualification-db's contract, not to this repo.
