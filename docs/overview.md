# plugin-qualify: the full guide

Can this audio plugin be hosted in a real-time audio engine, and at what cost? `plugin-qualify`
scans a plugin, measures it offline (latency and CPU cost per rate and quantum), runs it
under a real host (mod-host, with an AddressSanitizer build), and gives one verdict.
Licence: GPL-3.0-or-later (`LICENSE`).

## Install

plugin-qualify is published, signed, in the OpenMixer package channel, for Fedora 45 (x86_64, aarch64)
and for Debian trixie, including Raspberry Pi OS and Zynthian (amd64, arm64).

Fedora:

```
sudo dnf install https://www.openmixer.org/rpm/openmixer-release.noarch.rpm
sudo dnf install plugin-qualify
```

Debian and Raspberry Pi OS:

```
curl -fsSLO https://www.openmixer.org/deb/openmixer-release.deb && sudo apt install ./openmixer-release.deb
sudo apt update
sudo apt install plugin-qualify
```

From the npm registry:

```
pnpm add @openmixer/plugin-qualify
# or, to install the command globally:
npm install -g @openmixer/plugin-qualify
```

The npm package ships the TypeScript command only, not the native tools. The CLAP prober, the LV2 measurer and
the interposer come with the RPM or DEB, or from `make -C native` in a checkout; with the npm package alone,
point `OMX_CLAP_QUALIFY`, `OMX_LV2_MEASURE` and `OMX_RT_INTERPOSE` at them (the probe runner is plugin-hostd's, `OMX_PROBE_RUNNER`), or CLAP qualification and the LV2
hosting dimensions refuse with "no CLAP prober at ...".

The GitHub release also carries the packed tarball, `openmixer-plugin-qualify-<version>.tgz`. To run from a
checkout instead (Node.js 20 or newer and pnpm 10, see `BUILDING.md`):

```
git clone https://github.com/Open-Mixer/plugin-qualify.git
cd plugin-qualify
pnpm install
pnpm exec plugin-qualify --help
```

It needs Node.js 18 or newer to run. The measuring tools also want Python 3 with the lilv bindings
(`python3-lilv`). mod-host and jalv are comparison hosts: they run only when `--host-profile` names
them, and a verdict under one that is not installed reads `<host>.not-installed`. The package only suggests
mod-host, so install mod-host and jalv yourself on a machine that runs a comparison or a benchmark you publish.
The `Containerfile` builds an image with all of them. The commands below are written as `plugin-qualify`; from a checkout run them with `pnpm exec`.

## Run it on your own plugin

```
plugin-qualify urn:example:my-plugin          # one plugin, by URI
plugin-qualify ./my-plugin.lv2                # every plugin in a bundle
plugin-qualify --all --out ./qualification   # every LV2 bundle on LV2_PATH and every CLAP on the search path, one record each
plugin-qualify --help                         # every option and its default
```

`--format json` prints the verdicts as JSON; `--out <dir>` writes the full measurement document.
`--isolate` measures each plugin in a fresh worker so a crash or hang takes only that plugin. The `Containerfile` builds an image
with lilv, mod-host and the ASan mod-host, if you do not want to install them yourself.

A named LV2 plugin is measured the same way as a CLAP one: through the probe runner, then judged from the probe
output it writes (`plugin-qualify judge` below). Exit code: `0` every plugin qualified, `1` some did not, `2`
something could not be measured.

## The measurement grid

A plugin is measured in cells, each one sample rate and one quantum (block size in frames). The verdict a host
gets reads the cell of that host's rate and quantum, so the grid has to hold it.

```
plugin-qualify --all --out ./q                          # the full grid (the default): 4 rates x 4 block sizes
plugin-qualify --all --grid-hosts --out ./q             # the hosts' grid, the fast option (also --grid hosts)
plugin-qualify --grid 48000/128,96000/1024 urn:my:fx    # exactly these cells
```

- `--grid hosts` (the fast option; `--grid-hosts` says the same): the rate and quantum of every host the run judges
  (each `--host-profile`, and the console's two tiers, `openmixer-console` and the format's isolated host), then
  quantum 512 at every `--rates` rate, so that a record stays comparable with the ones written before the grid, then
  1024 at 96000 when that rate is measured: the console was judged there before its basis moved to 256.
  With the four shipped hosts that is eight cells: 96000/256 (`openmixer-console`), 48000/256 (`jalv`),
  48000/128 (`mod-host`, `omx-clap-host`), 512 at 44100, 48000, 96000 and 192000, and 96000/1024.
- `--grid full` (the default; every plugin is measured under the same conditions, so any host's verdict can be read at any cell and the figures compare): every `--rates` rate at every `--quanta` quantum, 16 cells with the defaults
  (44100, 48000, 96000, 192000 by 128, 256, 512, 1024).
- `--grid <rate>/<quantum>,...`: exactly the cells named.

The cells are taken in that order: the hosts' own cells first, in the order the hosts are named, then the
512 cells, then the rest by rate and quantum. `--cells-per-plugin-budget N` keeps the first N, so a first pass
over a large machine can measure the hosts' cells alone (`--cells-per-plugin-budget 3` with the four shipped hosts).
`--blocks N` shortens the CLAP sweep of each cell from 512 blocks to N; the LV2 pass has a fixed shape (30
lifecycles and 3 swept runs per cell) and is not shortened by it.

An LV2 plugin is measured on the same grid as a CLAP one. plugin-hostd's runner measures an LV2 plugin at one
rate per run (the highest it is given), which is why records written before the grid hold LV2 figures at 192000
only; plugin-qualify now runs it once per cell. A CLAP plugin is run once per quantum, at every rate of the grid
at that quantum. The runs of one plugin and one offer make one probe output: the grid points of every run, the
steps of every run, and the run's outcome. The record and its byte copy hold that document.

A run that ended badly leaves a grid point at each of its cells with the run's outcome in place of figures, so a
cell is never silently absent. The cost a host is judged by is read at its cell: a measured cell is compared with
the host's budget; a cell whose run failed reads `unknown` with that run's outcome (`probe.oom`, say); only a
cell the grid does not hold reads `hosting.cost.unmeasured-at-rate-and-quantum`.

### The memory bound

A sampler loading its library can take all the memory of a small machine, and the kernel then kills it, or
something else. Every run is bounded: `--memory-limit <bytes>` (`512M`, `2G`, or `off`), by default half of
the machine's RAM. The bound is the runner's data limit (`--data-bytes`, `RLIMIT_DATA` on the measuring child:
its heap and private writable mappings), and the interposer the child runs under turns an allocation refused
under that limit into an immediate exit with status 121. A run that ends that way, or by a `SIGKILL` the
runner did not send (the kernel's out-of-memory killer), is recorded as `probe.oom`: its cells carry the
outcome and `memoryLimit { bytes, mechanism }`, the plugin's record is still written, and the other cells are
judged as usual. A plugin whose every run ended `probe.oom` is `unknown` under every host, deciding `probe.oom`.
A host whose own cell ended `probe.oom` is `unknown` there as well (`memory`, `probe.oom`): the plugin did not
run within the bound at that host's rate and quantum.

Where the machine delegates the memory controller, the runner sets the bound as `memory.max` of a cgroup instead: a run the
kernel kills at it is `probe.memory-limit`, read the same way, and the document's `limits` says which it was. A process
plugin-qualify spawns itself, with no runner (`tools/lv2-measure.mjs`, `tools/benchmark.py`), runs under `RLIMIT_AS` at the
machine's RAM, off for a sanitizer build; hitting it is `memory-limit-exceeded`, with the limit.

### Memory

Each cell carries a footprint: how far the resident set of a process of its own grew, in KB, after instantiate, after
activate, at rest after processing, with notes held for an instrument, and what a second instance added. A record adds what
they come to: `firstInstanceKb`, the most one instance held with everything its instances share, and `perInstanceKb`, what
one more costs.

A host with a memory budget reads them, at every cell it runs, and the verdict follows:
`hosting.memory.within-ceiling`, `hosting.memory.above-ceiling` (`unsuitable`), or `hosting.memory.unmeasured` (`unknown`,
since a missing figure never reads as fitting). `openmixer-console` has one, sized for a console machine, and the Raspberry Pi hosts
`openmixer-pi-4gb` and `openmixer-pi-8gb`, at 128 and 256 frames at 48000 and 96000, have one each. The Pi budgets are not measured on a Pi
yet, so a plugin under them is `conditional`, `hosting.memory.within-provisional-ceiling`: that gives the figure and the
ceiling and does not say the plugin fits. The other hosts have no budget, and read nothing.

A soak (LV2; the CLAP prober has no continuous render yet) also reads the growth: past 10 MB per minute of audio over its
second half, provisional, the rate fails as `leaks`.

### Declared resource hints against the measurement

A CLAP plugin may state its own footprint in `org.openmixer.resource-hints.draft/0` (omx-contract's `RESOURCE_HINTS`).
omx-clap-scan prints what it states, and a hint is a claim: the record's `resourceHints` block holds, for each of the seven
hints in the declaration's order, the declared figure, the measured one, the cell it was taken at and a verdict
(`src/resource-hints-check.ts`):

| Hint | Measured as | Verdict |
|---|---|---|
| `footprint-at-rest` | the largest `atRestKb` of a cell that ran to its end | `exceeds` past the declared figure plus 25 % and 256 KB (`RESOURCE_HINT_MEMORY_TOLERANCE`, `RESOURCE_HINT_MEMORY_SLACK_KB`), else `agrees` |
| `footprint-per-voice` | what the notes held added over the rest figure, per note | the same |
| `threads-spawned` | the threads the plugin started itself while the interposer watched (`rtSafety.ownThreads`) | `exceeds` above the declared count, else `agrees` |
| `shared-load`, `streams-from-disk`, `opens-sockets`, `activate-time` | not measured | `unmeasured` |

A hint the plugin does not state is `unknown`, never zero, and a stated hint no cell took a figure for is `unmeasured`,
never agreed. A declaration the host refused (`hosting.resource-hints.*`) keeps its code and has no rows. A plugin that
states no hint has no block. The comparison sits beside the verdicts and does not change them.

Why each piece is built this way: the technical note
[How a plugin's memory is judged](https://openmixer.org/notes/how-a-plugins-memory-is-judged). A plugin that returns with
a callee-saved register changed is the note
[Plugins that change a callee-saved register](https://openmixer.org/notes/plugins-that-change-a-callee-saved-register).

### How long a run takes

The default grid is the full one, so the expected time of a run with no grid option is the `full` row: about 65 hours on a Raspberry Pi 5 for the vangelis set (1823 records). `--grid-hosts` is the fast option, about 30 hours there.

Times from one deep run on a Raspberry Pi 5 (4 cores, 4 GB), 1823 records (494 CLAP, two offers of each of 247,
and 1329 LV2), six hours in all with the grid of before (CLAP at four rates in one run at quantum 512, LV2 at
192000/512 alone):

| | runs | mean a run | total |
| --- | --- | --- | --- |
| CLAP, one run per offer (4 cells) | 494 | 2.8 s | 0.38 h |
| LV2, one run (1 cell) | 1329 | 10.5 s | 3.86 h |
| host admissions (jalv, mod-host) and the scan | | | about 1.8 h |

A CLAP plugin takes one run per quantum of the grid, an LV2 plugin one run per cell; the admissions do not
grow with the grid. On that machine, then, about:

| grid | CLAP runs a plugin | LV2 runs a plugin | expected |
| --- | --- | --- | --- |
| hosts (7 cells) | 4 | 7 | 1.5 h + 27 h + 1.8 h, about 30 h |
| full (16 cells) | 4 | 16 | 1.5 h + 62 h + 1.8 h, about 65 h |
| hosts, `--cells-per-plugin-budget 3` | 3 | 3 | 1.1 h + 11.6 h + 1.8 h, about 15 h |

These are ceilings: the LV2 time a run was taken at 192000, the dearest rate. `--blocks 128` takes a quarter of
the CLAP sweep a cell. A first pass with `--cells-per-plugin-budget 3`, then `--grid full` over the plugins worth
it, keeps a small machine's night bounded.

## CLAP plugins: the RT-safety verdict

A `.clap` file, or a directory holding one, is scanned by `omx-clap-scan` (from omx-clap; set
`OMX_CLAP_SCAN` to its path when it is not on `PATH`) and each plugin in it is then qualified by the
CLAP prober the package installs (from a checkout, the one built from `native/`, see `BUILDING.md`):

```
plugin-qualify ./my-fx.clap                   # every plugin in the file
plugin-qualify --out ./out ./my-fx.clap       # and its RT-safety documents
CLAP_PATH=~/my-clap plugin-qualify --all      # every CLAP on the search path
```

Each plugin is measured by plugin-hostd's probe runner, `plugin-hostd-probe` (from the `plugin-hostd` package, 0.4.0 or later, which
the RPM and DEB require;
`OMX_PROBE_RUNNER` names it when it is not on `PATH`). The runner starts the prober under limits (a wall clock
that kills the whole process tree, CPU time, memory, files), and plugin-qualify waits for the runner and reads
the document it writes, the probe output. Nothing in plugin-qualify times a prober out on its own any more.

The files a pin holds are plugin-hostd's: the sync writes each pin with the files `plugin-hostd --pin-files <uri>`
prints for the device's LV2 directories (plugin-hostd 0.15.0 or later; `PLUGIN_HOSTD` names the daemon when it is not
on `PATH`), the list an add checks, and hashes exactly those. When plugin-hostd cannot name them, or is older, the
plugin gets no pin, the log says why, and the daemon pins it on its first add (`pin_mode first-use`). A list that holds
no entry of the plugin's binary (the record's `binary.path`) is no pin of that plugin and is taken the same way
(`qualify.pin.hostd-no-binary`): a pin of it checks no code, and the store refuses a record whose binary is no entry of
its files (`binary-not-in-files`, the store spec's section 3.7). The record then keeps the probe's own list, which holds
the binary. plugin-hostd 0.23.9 names such a list for an LV2 whose `lv2:binary` is in a `rdfs:seeAlso` file, and roots
it in another bundle whose manifest names the plugin (plugin-hostd#445; 20 Zynthian records, plugin-qualify#274). A pin
whose list plugin-hostd now names without its binary is kept as it is by the refresh below.

`--all` walks the standard CLAP search path through the same scanner: each directory `CLAP_PATH`
names (colon-separated), then `~/.clap`, then `/usr/lib/clap`, which is the system directory on every
distribution and architecture. A plugin id found twice keeps its first place on that path. LV2 plugins
are measured by `tools/lv2-measure.mjs` (below); this entry point does not drive that pass yet, so
`--all` refuses with exit 2 when any `.lv2` bundle is on the LV2 path (`LV2_PATH`, else `~/.lv2` and the
system lv2 directories) rather than qualify only the CLAP side. A directory on the CLAP path that cannot
be read (permissions, a symlink loop) also refuses with exit 2, naming it.

The prober runs each plugin headless at every cell of the grid (see "The measurement grid"), under an interposer that counts the
allocations, locks and syscalls its `process()` makes while every parameter is swept, and prints
the file's SHA-256 beside what it measured. The verdict is the real-time-safety one: **suitable**
only on a clean count, **conditional** (isolated in the pin: it runs in a worker of its own, never refused) on any
allocation, lock, syscall or main-thread host call from `process()`, **unsuitable** on `CLAP_PROCESS_ERROR`, **unknown** when it could not be counted. Only the
audio thread's calls decide: a call another thread makes while `process()` runs (a plugin's own worker, whose timing
no run fixes) is counted apart, `otherThreads` in `rtSafety`, a figure and never the verdict. A clean plugin that
started threads of its own (`ownThreads`, from `/proc/self/task` before it is created and after it runs, less the
host's pool helpers) is **conditional** under `hosting.rt-safety.own-threads`: groupable, so it shares a worker,
never runs alone and is offered on its tier; only an RT-unsafe reason isolates. An instrument is
quiet until it is played, so a plugin with a note input is also played, at every rate and under a
count of its own: a chord, the pitch bent and a controller moved, pressure, the chord let go, a
burst of 32 note ons in one block and their offs, all notes off, in the dialect its note input
reads (CLAP's, else MIDI's). An allocation, lock or syscall while it plays is **conditional**, isolated in the pin like the same
violation in the run (`hosting.rt-safety.violations-under-notes`); an instrument that could not be played under the
interposer is **unknown** (`hosting.rt-safety.notes-unmeasured`). `--out` writes the qualification records and the probe outputs they judged (see
"Judging a probe output" below), one pair per plugin binary and offered host extensions. Each plugin's pin is
an `integrity` block in the probe output: the `.clap`'s digest by its file name (plugin-db's `elf-load/1`, the SHA-256 of
the segments the loader maps, so a debug-only rebuild keeps it) and the parameter-layout fingerprint
`omx-layout/1:<sha256>`, both computed through plugin-db's `pin.h` (each pinned file states the scheme of its digest: `elf-load/1`,
or `file/1` for a file that is not ELF; a document of before states none, which reads as `file/1`); the sync digests a record's files the same way, through
the package's `pin_digest` (`OMX_PIN_DIGEST`), and never hashes a file itself. That is what a console
hands plugin-hostd as `pin_set` before it adds the plugin. `OMX_CLAP_QUALIFY` and `OMX_RT_INTERPOSE`
name the prober and the interposer the runner starts when they are not the installed ones or the checkout's
own build.

## Judging a probe output

The probe output is the document `plugin-hostd-probe run` writes: one binary and one offer, the steps the
prober reached and how each ended, and the figures per rate and quantum, with no verdict in it. plugin-qualify
reads it with `readProbeOutput`, which refuses a document of a major version it does not know
(`probe.format.major-unknown`), a document that carries a verdict, and a document whose derived fields disagree
with the fields they are computed from (`probe.format.derived-mismatch`): `machine.class.cstatesLimited` and
`machine.profile.meetsProtocol` are recomputed from `cpuidle[]`, the governor and `unmet[]`, never trusted.

```
plugin-hostd-probe run --out out/plate.probe.json ./example-plate.clap org.example.plate
plugin-qualify judge --host-profile omx-clap-host --host-class x86-64 out/plate.probe.json
```

`judge` puts the qualification record of each probe output in the qualification store, in the user layer (`--system`: the
system layer), through `plugin-qualification-db-write`, under the host class `--host-class` (else this machine's). No copy
of the probe output is kept. The record names the output it judged and its SHA-256 in `probe`, with the run's protocol, reason and machine
class, so a reference figure and a local one are told apart. The record holds, for each host profile, the verdict
(`rating`, `hosting`, the deciding reason code and every reason) and the cost reasons at that profile's rate and
quantum, and the figures as measured. Exit `0` every plugin qualified, `1` some did not, `2` something could not
be read or judged.

The record also says which installed package the binary came from, in `package`: `format` (`deb` or `rpm`),
`name`, `version`, `release`, `distro` and `arch`, as the package manager states them. They are read when the
record is written, from the package manager's owner of `binary.path` (`dpkg-query -S` and `-W` on a Debian system,
`rpm -qf` on an RPM one). A `deb` version `1.1.0-4` is `version` `1.1.0` and `release` `4`; `distro` is the
distribution's own word (`trixie`, `fc44`): an RPM's dist tag, or a Debian system's release codename. A binary no
package owns (one built by hand, one in a home directory) has `package: null`, and so has a field the manager
does not state; nothing is guessed. The package never takes part in the record's identity, which is the binary's
SHA-256. A record written before the field existed does not hold it and is not filled in afterwards. A `distro` or `arch` that those items do not hold (Ubuntu noble, `fc46`, an `armhf` package) is
null, and the record is still written; the words are read from the installed domain, never a copy here. The words of
`format`, `distro` and `arch` are the items `QUALIFICATION_PACKAGE_FORMATS`, `QUALIFICATION_PACKAGE_DISTROS` and
`QUALIFICATION_PACKAGE_ARCHES` of the `qualification` contract domain.

The verdict is the same one `plugin-qualify` gives CLAP plugins, the real-time-safety one, now for LV2 as
well; cost is reported beside it, not folded into it. Cost is read at the profile's rate AND quantum: a pair the
document does not hold reads `hosting.cost.unmeasured-at-rate-and-quantum`, and two quanta of one plugin that cost
differently give two different cost reasons. Only a measurement of the old format, which keeps one figure per
rate, is read per rate. A run that did not end `probe.ok` is `unknown`, with the run's outcome code as the reason.

An instrument costs nothing until a voice plays, so its cost is taken with notes held down, at velocity 127,
spread across the keyboard, while every parameter is swept: as many notes as the voice capacity the plugin
declares (CLAP `voice-info`, basis `declared`), or, when it declares none, the count `--probe-notes` gives
(basis `probe`; LV2 declares none). Each rate's figure says how many notes it held and why (`voices: { held,
basis, capacity }`). An instrument with no count to hold is not timed (`voices-unknown`).

An LV2 plugin's record holds the same two figures, under the same field names, in `measurements.grid[]`:
`latency { declaredFrames, measuredFrames }` and `cost`. `lv2_measure` takes them at the run's rate and block, the
way the CLAP prober does: the declared figure is what the plugin reports on its latency port
(`lv2:designation lv2:latency`, or the older `lv2:reportsLatency`; 0 when it has none), the measured one is where an
impulse at frame 0 lands (the first frame at or above 1e-3 of the response's own peak), or, for an instrument, where a
struck A4 sounds. A plugin that has no latency port is measured, never read as 0. An instrument's cost holds
`OMX_PROBE_NOTES` keys down (the LV2 counterpart of `--probe-notes`), `MEMORY_PASS_PROBE_NOTES` (16) unless the caller
set a count: the reference count of the instrument packs and of the Pi measurements. It is also timed at each count of
`PROBE_NOTES_CURVE` (1, 8, 16, 32, 48 and 64 notes, `OMX_PROBE_NOTES_CURVE`), the counts the Pi measurements held Surge
XT at (openmixer.org/notes/instruments-on-a-pi-5): the rate's `cost.voiceCurve`, one `{ held, median, percentile }` per
count, shows the cost against the notes held, and a voice limit as the count past which it stops growing.

An instrument gets 1 s of silence after `activate` before its first note, in the latency and the cost passes: one that
builds its sound on a thread of its own (Yoshimi) ignores a note sent sooner. Its note is read for 0.5 s, or 8192 frames
when that is longer. An instrument whose held notes never make a sound is not timed as playing: its cost reads
`silent-output`, as a sampler or a sound-font player with nothing loaded does. A figure the run could not take (a
response that stays silent, an instrument with no count to hold) is left out of the grid point and named in
`measurements.unmeasured` with its hosting code (`hosting.latency.unmeasured`,
`hosting.cost.unmeasured-at-rate-and-quantum`).

Every cell of a record carries `latency`: the two figures when the run took them, else
`{ unmeasuredReason, code }`, the contract's word for why and the hosting code a reader classifies by. A latency
step that did not end well gives the child's reason (`silent-output`, say); a cell whose run failed, its outcome's
word (`probe-crashed`, or `probe-error` for `probe.oom`); a run that took no latency at all (a runner or a child
older than the latency arm), `not-attempted`. The declared figure alone, for a plugin whose response could not be
measured, is not in the probe output: plugin-hostd's runner writes a cell's latency only with both figures.

A measured cell also carries `latencyMs`, the figure in milliseconds at its rate, and the record states the
latency line those figures stand against, `latencyLineMs` (5 ms, declared once in `src/judgement-line.ts`), and the
rules it was judged by, `rules` (`plugin-qualify-rules/<major>.<minor>`: a rule changes only in a minor). Over the
line is information: the plugin still loads.

### The facts of here

`plugin-qualify here [--json] [--config <file>]` prints the facts of this machine a plugin-db query is asked with,
by plugin-db's own keys (#56): `machineClass`, the host class the sync reads and writes records under (`host_class` in
the settings file, else the board's from the device tree, `rpi5`, else the machine's, `x86-64`); `hostName` and
`hostVersion`, plugin-hostd and the version it answers installed; `hostingEpoch`, plugin-hostd's; `rules`, this
plugin-qualify's; and `recordSchema`. A fact that cannot be read is left out, never guessed. `--json` prints them as
one object, which a client hands to plugin-db's query as its `here` with the audio server's rate and quantum (the
Zynthian integration's `here_facts`); without it, one `<key> <value>` line each.

### The judged layer of plugin-db

plugin-qualify is the one writer of plugin-db's judged layer. `plugin-qualify judged-layer <record> --machine-class
<word> --files <sha256> [--layout <scheme>:<sha256>]` prints it for the pin plugin-db holds; `--body` prints the body
for `plugin-db put <address> judged --writer plugin-qualify`. The layer is one verdict under plugin-hostd: the
omx-clap-host verdict, in the pins file's words (`in-process`, `isolated`, `refused`), with the probe runner's version
as the host version, hosting epoch 0 (plugin-hostd has declared no hosting change), the record's rules (or, for a
record that states none, `--judged-by <version>`, the plugin-qualify of its set), its schema, its measured cells with
`latencyMs`, and the latency line. A CLAP plugin's omx-clap-host verdict is in its `custom` offer's record. A record
whose omx-clap-host verdict was not measured has no layer: the command prints why and exits 1, and plugin-db's reader
answers `unqualified` for the plugin. Over the x86-64 fedora44 set (plugin-qualify 0.19.1, 1109 records of 672
plugins), 658 plugins have a layer (431 in-process records, 227 isolated) and 14 have none, not measured.


The prober also scans: `OMX_CLAP_SCAN=native/build/clap-qualify` makes it the scanner, and its scan
keeps what a console needs to draw a third-party plugin's controls: an enum parameter's labels (as
the plugin's `value_to_text` renders them), each parameter's module, and the plugin's
remote-control pages.

## Adjusting a verdict by what the plugin did on this machine

```
plugin-qualify adjust --history ~/.local/state/plugin-hostd/history --host-profile omx-clap-host
plugin-qualify adjust --history history --host-class aarch64/4/2400 --pins pins.txt
```

plugin-hostd keeps a running history of every plugin binary on every host class it ran on (windows run alone and in a
group, CPU, xrun windows, crashes, restarts, quarantines). `adjust` reads that file directly, so it runs without a daemon,
and writes a second verdict beside the measured one in each record of the scope, the store's user layer over the base (`--system`: the system layer over the base), read through the reader and put again into the scope's layer through the writer. The plugin's installed path, which the history is keyed by, is the install root of the installed item that holds the record's key joined with the record's `binary_path`; a record whose key no installed item holds is left as it is, under `adjust.not-installed`. Each record gets a `history` block: a `history` block per host class of the
file, holding the line it looked for (the plugin's plugin-hostd uri and the digest of the first file of its pin), whether
the history has it, the windows it counts, and for each `--host-profile` the measured pin verdict, the adjusted one, the
move (`demote`, `promote` or `none`) and a reason code. The measured `verdicts` and the measurement are never changed: the
same plugin on another host class has another history and another adjusted verdict.

| move | when | reason |
|---|---|---|
| `in-process` to `isolated` | a crash was counted within 30 days, on this host class | `history.crashed` |
| `in-process` to `isolated` | from 30 grouped windows, the share of xrun windows grouped exceeds the share alone by 5 points | `history.xruns-grouped` |
| `isolated` to `refused` | three or more solo crashes, the latest within 30 days | `history.crashed-alone` |
| `isolated` to `in-process` | every reason against the plugin is a `hosting.cost.*` one, 360 windows run alone (six hours), no crash or restart ever counted, no xruns raised when grouped, `cpu_p95_solo` under the host profile's ceiling | `history.steady` |
| none | no line for this binary on this class | `history.no-record` |
| none | a line, and no rule moves the verdict | `history.no-change` |
| none | the line would promote, but the verdict is a fact about the plugin: a real-time-safety, feature, stability, latency or topology reason, an `unknown`, or a `refused` | `history.not-liftable`, with `blockedBy` |

History never lifts a real-time-safety, feature or unknown verdict, and never promotes a refused one; a demotion is one
step. The thresholds are one table, `HISTORY_POLICY` in `src/history-adjust.ts`. `--pins <file>` writes the pins with the
adjusted verdict of the first `--host-profile` instead of the measured one; it needs exactly one host class, so name one
with `--host-class` when the history holds several. `--now <seconds>` fixes the time the history is read at. A line of the
history outside its grammar is not read and is named on stderr; a history of a version this tool does not know is refused.

## LV2 plugins: the hosting measurement

`tools/lv2-measure.mjs` measures the hosting dimensions (`stability`, `rtSafety`, `features`) through
the LV2 measurer the package installs, `lv2_measure`: each plugin is loaded through lilv in its own
process, instantiated and destroyed 30 times, and run under the interposer while every control is
swept. `tools/lv2-measure.mjs` measures at the highest `--rates` rate; `plugin-qualify` runs the measurer
once per cell of its grid (see "The measurement grid"):

```
node tools/lv2-measure.mjs --rates 48000 --dimensions stability,rtSafety,features \
  --plugins urn:my:plugin --out measurements.json --run
```

Without `--plugins` it measures every plugin the scan finds. Each plugin's entry carries its pin, an
`integrity` block: the SHA-256 of the files the host loads and the parameter-layout fingerprint,
through plugin-db's `pin.h`, as for CLAP. `OMX_LV2_MEASURE` and `OMX_RT_INTERPOSE` name the
measurer and the interposer when they are not the installed ones or the checkout's own build.

The features the measurer offers a plugin are the console's own: omx-clap's LV2 feature
provider, the code its LV2 host builds every instance's features with. Each of the provider's
options is a flag of `tools/lv2-measure.mjs` and of `lv2_measure` itself, and each plugin's record
names the options it ran under, `featureOptions`:

| flag | what it sets | default |
| --- | --- | --- |
| `--features LIST` | the kinds offered: `map`, `unmap`, `options`, `bounded`, `worker`, `default-state`, `log`, `rtmempool` (empty: none) | all but `default-state` |
| `--strict` / `--no-strict` | refuse a plugin requiring a feature not offered (the record's `refusedFeature` names it), or hand it to its own instantiate without it | `--no-strict` |
| `--block-declares LIST` | the buf-size declarations made when `bounded` is offered: `bounded`, `fixed`, `pow2` (empty: none) | `bounded` |
| `--block-min N` | `bufsz:minBlockLength`; 0 is the run's block | 1 |
| `--block-max N` | `bufsz:maxBlockLength`; 0 is the run's block | 0 |
| `--block-nominal N` | `bufsz:nominalBlockLength`; 0 is the maximum | 0 |
| `--log MODE` | `log:log` lines: `silent`, `route` (to stderr) or `capture` (into the record's `featureOptions.log.lines`) | `silent` |
| `--log-capture-bytes N` | the capture buffer, its NUL included | 4096 |

The defaults are the measurement as it has always been, so a verdict reached under them does not
move. `lv2_measure --help` lists the same flags.

## Scanned descriptors

Both scanners also write what each plugin states about itself as a scanned descriptor: one JSON file per
plugin in omx-contract's descriptor words (identity, controls, ports, what it needs from a host, whether it
reports latency), held to omx-contract's descriptor schema before it is written. A descriptor holds no
measurement and no verdict; those are the qualification record's.

The files go into the descriptor directory, the key `descriptor_dir`:

| | where |
| --- | --- |
| named | `--descriptor-dir <dir>` |
| a user (the default) | `$XDG_STATE_HOME/omx/descriptors`, else `~/.local/state/omx/descriptors` |
| a system service | `/var/lib/omx/descriptors` (`--system`) |

Each file is named `<id>@<version>-<sha256 first 12>.json`: the CLAP id or the LV2 URI, the version the
plugin states (`unversioned` when it states none) and the SHA-256 of its binary (the `.clap`, or the LV2
bundle's `lv2:binary`), with every character other than letters, digits, `.`, `_` and `-` written `_`. The hash
keys which file describes which binary: a changed binary is a new file, and the old one stays as history.

A toggle port with the symbol `bypass` and no `lv2:designation` of its own carries the meaning `bypass` (EQ10Q's
`eq*qm` plugins declare theirs so): the console's header draws one bypass per panel, so a panel leaves that
control to it and does not draw it a second time.

```
tools/scan.py --out catalog.json                                     # LV2: the catalog, and the descriptors beside it
tools/scan.py --descriptor-dir ./descriptors urn:my:plugin           # one plugin, into a directory of your own
native/build/clap-qualify --json ./my-fx.clap | tools/descriptors.py clap --descriptor-dir ./descriptors
```

`scan.py --no-descriptors` writes the catalog only. A descriptor the schema refuses is not written and is
reported as `contract.file.invalid`, omx-contract's code; a plugin whose binary cannot be read is
`qualify.descriptor.binary-unhashed`; a directory that cannot be written is `qualify.descriptor.dir-unwritable`;
no schema found is `qualify.descriptor.schema-missing`; a plugin with two ports of one symbol (EQ10Q's `eq*qs`
plugins name both output meters `out_2_vu_ctl`) is `qualify.descriptor.duplicate-symbol`, with the symbol as its
arg: no port can be addressed by it, so the plugin is not described, and it is not repaired either. Its catalog
row stays, carrying `refused`: the code, its args and the sentence. The codes' English sentences and their args are
in `schema/codes.json`, each other language's in `catalogs/<lang>.json`. Any of them makes the run exit `2`, and
the other plugins are still written. The schema is the omx-contract package plugin-qualify depends on, else
`/usr/share/omx-contract/omx-contract.schema.json`; `OMX_CONTRACT_SCHEMA` names another one, for a test. The
writer needs Python's `jsonschema` (`python3-jsonschema`).

## Comparing hosts: mod-host, jalv and ours

`plugin-qualify compare` runs every plugin through four hosts with the same checks, one row per plugin per host:
omx-clap-host (one process; an LV2 plugin through its LV2 adapter, a CLAP plugin as itself), plugin-hostd (a worker
per plugin), and the two references, mod-host and jalv, which take LV2 only (a CLAP plugin's row under them says so,
`not-applicable`).

```
plugin-qualify compare urn:zamaudio:ZamComp http://calf.sourceforge.net/plugins/Monosynth
plugin-qualify compare --all --out ./comparison
plugin-qualify compare --all --publish --host-class x86-64 --set fedora44 --out ./comparison
plugin-qualify compare summary ./comparison          # the summary again, from the records in a directory
```

Every host runs on one private JACK server (`jackd -d dummy`, at `--rate` and `--quantum`, 48000/256 by default;
`--server <name>` uses a running one instead), one plugin and one host at a time, with the same budget for each step
(`--timeout-ms`). For each plugin and host:

| check | how | observable |
|---|---|---|
| loads | the first `add` answers `resp 0` or more (jalv: its client reaches the graph) | every host |
| instantiates | the plugin's ports appear on the graph | every host |
| output | an effect gets a 440 Hz tone at -12 dBFS on every audio input, an instrument (lilv's `lv2:InstrumentPlugin`, or a plugin with MIDI in and no audio in) gets notes, keys 36 to 65 in turn; the peak of its outputs over `--window-ms` must be above -100 dBFS | every host; a plugin with no audio output, or no input to feed, is `not-observable` |
| cycles | `--cycles` loads and unloads (5); jalv: as many starts and stops | every host |
| soak | the plugin runs under its stimulus for `--soak` seconds (10) and its host is still there; the peak is read again at the end | every host |
| rtSafe | allocations, locks and system calls on the audio thread, counted by `rt_watch.so` (below) after 64 warm-up cycles; a try-lock never waits, so it is counted and reported but does not fail the check | every host whose processes load `rt_watch.so` and register a JACK process callback; otherwise `not-observable` |
| cpu | user and system time of all the host's processes over the soak, in percent of one core | every host |
| latency | the capture latency the host puts on the plugin's output port | omx-clap-host, plugin-hostd and jalv; mod-host sets no JACK latency callback, so it is `not-observable` there |

A check a host does not let us observe is `not-observable`, never `fail`. A host that is not installed gives every
plugin a `skipped` row with the reason, never no row. A host that dies is a crash, with the step (load, a cycle, the
run, the soak) and the signal. A row runs clean when the plugin loaded, instantiated, survived the cycles and the soak,
its host never died, and its output was not found silent.

`rt_watch.so` is the interposer the CLAP prober runs under (`native/rt-interpose.c`), built with its window around the
one thing every JACK host has: the process callback it gives `jack_set_process_callback()`. It is preloaded into each
host, counts per thread (a host's socket or UI thread is not its audio thread), and writes each process's counts when
the comparison sends it `SIGUSR2`. What it counts is the host's callback with the plugin in it, so the host's own work on
its audio thread counts too: the same window for every host.

`--out` writes one `<plugin>-<format>-<hash>.comparison.json` per plugin (`plugin-qualify.comparison-record/1`: the
plugin, its stimulus, the conditions, and per host its version, status, checks and figures) and
`comparison-summary.json` (`plugin-qualify.comparison-summary/1`: per host the plugins it ran, loads, runs clean, runs
real-time safe of those observed, crashes, its median CPU, and the plugins where each host does better than the
others, on running clean or on a clean audio thread). A run into a directory that holds a record made under the same
conditions keeps it (`--force` compares again), so a long run that stopped is started again where it stopped.

**`--publish`** makes a summary for the records (Open-Mixer/plugin-db-qualification, and from them the site's plugin
pages). It needs `--host-class` and `--set`, and it is refused, before anything runs and with each missing host named,
unless mod-host and jalv are both installed: a comparison is measured against them. Without `--publish` a run is a
local look, and its summary says it is not publishable.

The versions are the packages' (`rpm -qf`, `dpkg-query -S`). A host built outside a package is named by the one who runs
the comparison: `OMX_COMPARE_VERSION_MOD_HOST="zynthian 3f2c1ab"` names a `mod-host` found on the path.

### The installs

plugin-qualify does not pull in mod-host or jalv: install them, and the plugins to compare, yourself.

Fedora 45 (a `fedora:45` container does, started with `--shm-size=1g`: the JACK server maps about 100 MB of
`/dev/shm` and a container's default 64 MB runs out mid-run):

```
dnf install https://www.openmixer.org/rpm/openmixer-release.noarch.rpm
dnf install plugin-qualify plugin-hostd omx-clap-host jack-audio-connection-kit lilv-libs python3-lilv
dnf install mod-host jalv          # mod-host: the channel's build (0.10.6.f14a230-11.3.omx); jalv: Fedora's
CLAP_PATH=/usr/lib64/clap:/usr/lib/clap plugin-qualify compare --all --publish --host-class x86-64 --set fedora44 --out ./comparison
```

`CLAP_PATH` adds `/usr/lib64/clap`, where Fedora's CLAP packages install. The private server takes real-time priority
where the machine grants it (`ulimit -r`); the conditions of every record say what it got.

Debian trixie and Raspberry Pi OS:

```
apt install plugin-qualify plugin-hostd omx-clap-host jackd2 python3-lilv jalv
```

The channel has no Debian mod-host: on a Zynthian use its own (`/usr/local/bin/mod-host`) and name its revision with
`OMX_COMPARE_VERSION_MOD_HOST`.

### How long a comparison takes

About 20 seconds per plugin and host with the defaults (5 cycles, a 10-second soak, two 2-second windows), 80 seconds
for an LV2 plugin under the four hosts and 40 for a CLAP plugin under ours. `--cycles` and `--soak` shorten it; a
publishable run keeps the defaults so that its figures compare with the others.

## What the verdicts mean

- **suitable**: every dimension was measured and passed. Safe to run inside the engine's own
  process. This is the only verdict that counts as qualified.
- **conditional**: it works, with a caution (for example a high cost at small quanta, or an
  allocation, lock or syscall in `run()`). It is run isolated, and the deciding reason names the caution.
- **unknown**: something was not measured. An unmeasured plugin is never a pass.
- **unsuitable**: a measured failure: a crash, a memory error in the plugin's own binary, or a
  required feature the host does not provide. An allocation, lock or syscall in `run()` is not
  one: that plugin is **conditional**, and runs isolated.

The worst dimension decides. The text output prints the plugin, its verdict and the reason that
decided it.

## Reproducing a failure

1. Run the plugin alone: `plugin-qualify --format json --out ./out <uri>`.
2. The document in `./out` names the dimension that failed and, for a crash, the sanitizer class
   and the object of the faulting frame.
3. Run the ASan mod-host (`mod-host-asan` in the image) with just that plugin to get the full
   sanitizer report.

`fixtures/zero-path.lv2` is a known-bad plugin (a zero-size `atom:Path` overread). It should
rate **unsuitable**; if it does not, the sweep is not catching memory errors.

## For other projects (zynthian, MOD, packagers)

The measurements describe the plugin and never the host: latency and cost per rate, whether it
survives a thousand lifecycles and a three-hour soak, whether `run()` allocates, locks or makes
syscalls, and which LV2 features it requires. They are taken once. The **verdict** is a separate
step: the same measurements judged against a **host profile**, the facts that differ between
hosts. Two projects share the measurements and differ only in the profile they choose.

### Choosing a host profile

```
plugin-qualify --host-profile jalv ./my-synth.lv2                  # zynthian: one jalv process per plugin
plugin-qualify --host-profile mod-host ./my-fx.lv2                 # MOD: one shared mod-host process
plugin-qualify --host-profile omx-clap-host ./my-synth.clap        # omx-clap-host, alone or under plugin-hostd
plugin-qualify --host-profile jalv,mod-host,openmixer-console <uri>  # one verdict per profile
plugin-qualify --host-profile ./my-host.json <uri>                 # your own host
```

| profile | isolation | verdict | instruments | LV2 features read from | cost budget (P95 of a core, rate / quantum) |
|---|---|---|---|---|---|
| `openmixer-console` (default) | in-process (the console's RT thread) | judged from a declaration | no | the console's in-process table | 0.05 at 96000 / 256 |
| `jalv` | per-process | **measured by a run** (`jalv -n <name> <uri>`, headless) | yes | jalv 1.6.8 `src/jalv.c` (zynthian's fork passes the same list) | 0.25 at 48000 / 256 |
| `mod-host` | shared-process | **measured by a run** (`add`, `activate`, `remove` on mod-host's socket) | yes | mod-host f14a230 `src/effects.c` | 0.05 at 48000 / 128 |
| `omx-clap-host` | shared-process | judged from a declaration | yes | the console's in-process table (the same LV2 feature provider) | 0.05 at 48000 / 128 |

**Measured or declared.** A *declared* verdict is what the profile's feature list and cost budget make of
the one probe output. A *measured* verdict (`jalv`, `mod-host`, LV2 plugins) also runs the plugin under that
host, one admission per plugin, and its record entry carries `arm: "run"` and `measured: true`. A refusal
(`resp -102`), a crash (the signal), a host that dies on `add`, or a port type the host does not know makes the
plugin `unsuitable` for that host, with the code as the deciding reason (`mod-host.resp-102`,
`mod-host.signal-SIGABRT`, `mod-host.died-on-add`, `jalv.unknown-port-type`, `jalv.signal-SIGABRT`). A host
that is not installed leaves the verdict unmeasured (`unknown`, deciding `<host>.not-installed`). After any
death on mod-host the next admission starts a fresh host. `plugin-qualify judge` reads a probe output
that holds no run, so its `jalv` and `mod-host` entries stay `arm: "declaration"`.

**The console's two tiers.** Every record carries `tiers`: the *in-process* verdict (`openmixer-console`) and the
*isolated* verdict (`omx-clap-host`, an LV2 plugin through plugin-hostd's LV2 adapter), `offeredOn` (`in-process` when its
verdict qualified, `isolated` when its verdict qualified or is `conditional`) and, when neither, `dimmed` with the reason. A
`conditional` plugin, RT-unsafe for instance, is offered on the isolated tier with `runsAlone: true`: it runs in a worker of
its own, never grouped, and its pin says `isolated`. An LV2 plugin is run once under the adapter, and
that run decides its `omx-clap-host` verdict as a mod-host run decides mod-host's. An `lv2:InstrumentPlugin` is also played one
held note there, its output read at its JACK ports (`jack_peak`): at or under -120 dBFS it reads `unknown`
(`omx-clap-host.silent-under-note`), not qualified and not refused. A sampler or drum machine with nothing loaded is silent
by design, so before the notes an instrument that declares content (a `patch:writable` parameter whose `rdfs:range` is
`atom:Path`, as samplv1's sample and drumkv1's kit) is given a short sample of the run's own through that parameter
(`patch_set`). When it sounds on it, the run admits it and names the content loaded; when the host refuses the sample or
the plugin stays silent even so, the note test is not observable for it: the run admits it, and the record shows
`omx-clap-host.silent-needs-content` with the parameters and what the host answered, a reason that never decides the
verdict. No other host is asked instead. A level that could not be read reads `unknown` (`omx-clap-host.level-unmeasured`). A plugin that kills the isolated
host and qualifies in-process is offered in-process only. The tiers are judged for every plugin whether or not
`--host-profile` names them; mod-host and jalv are run only when `--host-profile` asks for them.

`omx-clap-host` offers a CLAP plugin the console's six host extensions and three more,
`clap.preset-load/2`, `clap.track-info/1` and `clap.remote-controls/2`. A CLAP plugin judged
under it is probed again with those three offered, so its verdict holds for the host it runs in.

The `jalv`, `mod-host` and `omx-clap-host` budgets are defaults, not a measurement of your board. State your own
by writing a profile file. Every field is required; a missing or mistyped field is refused and
never filled in with a default:

```json
{
  "id": "zynthian-v5",
  "lv2Features": ["http://lv2plug.in/ns/ext/urid#map", "http://lv2plug.in/ns/ext/urid#unmap",
                  "http://lv2plug.in/ns/ext/worker#schedule", "http://lv2plug.in/ns/ext/log#log",
                  "http://lv2plug.in/ns/ext/options#options",
                  "http://lv2plug.in/ns/ext/state#loadDefaultState",
                  "http://lv2plug.in/ns/ext/buf-size#powerOf2BlockLength",
                  "http://lv2plug.in/ns/ext/buf-size#fixedBlockLength",
                  "http://lv2plug.in/ns/ext/buf-size#boundedBlockLength"],
  "clapExtensions": null,
  "instruments": true,
  "cost": { "coreFractionCeiling": 0.3, "rate": 48000, "quantum": 256 },
  "latency": "uncompensated",
  "isolation": "per-process"
}
```

What each field changes. `lv2Features` is what the host passes to `instantiate`: a plugin that
requires anything else is **unsuitable** on that host. `clapExtensions` is `null` for a host with
no CLAP path. `instruments: true` means a MIDI input is fed, and a plugin with no audio input but
a MIDI input and an audio output rates as an instrument. `cost` is the per-instance ceiling, and
the rate and quantum the verdict is judged at. `latency: "compensated"` means the host aligns on
the plugin's latency, so a latency that moves with a control is a caution. `isolation` decides
whether spawned threads and a linked GUI toolkit count as cautions: they do only when the plugin
shares its process. An unmeasured dimension is **unknown** on every host.

With several profiles, the exit code is `0` only if every plugin qualifies under every profile.

### The JSON document

`--out <dir>` writes one interchange document per run (`lv2-plugin-measurements`, format 1.7,
the same format the OpenMixer console reads). The
`plugins` array holds the raw, host-free measurements. Beside it, `hostProfiles` holds each
profile the run judged against, in full, and `verdicts` holds one entry per plugin per profile:

```json
{ "uri": "urn:example:verb", "host": "jalv", "rating": "unknown", "qualified": false,
  "deciding": "hosting.stability.unsoaked" }
```

`host` is the `id` of an entry in `hostProfiles`. `deciding` is a stable code, absent when the
plugin is `suitable`. If you have your own host rules, re-derive them from `plugins` and do not
trust another host's verdict.

### As a library

`classifyPluginHosting(plugin, { rate, quantum, profile })` gives one verdict, and
`qualifyPlugins(measured, { profiles })` gives one per plugin per profile. `readHostProfile(json)`
validates a profile file, and `judgedDocument(run, plugins, profiles, verdicts)` builds the
document. All of them are exported from the package root. The package depends on no other
OpenMixer package.

### Pinning what was qualified

```
plugin-qualify --pins pins.txt ./my-synth.clap     # a pin and a verdict per plugin, in a file plugin-hostd loads
```

`--pins <file>` writes one line per qualified plugin, the same line as plugin-hostd's `pin_set` verb with the verdict as
a last word: the SHA-256 of every file the host loads, the parameter-layout fingerprint, and `verdict=in-process`
(suitable), `isolated` (conditional) or `refused` (unsuitable). A plugin with no verdict is pinned without one. Put the
file in plugin-hostd's settings as `pin_file` and an `add` of that plugin needs no `pin_set`; a changed file is refused
with -509. The verdict is the first `--host-profile`'s. A run that took no pin leaves an existing file alone.

### Qualifying every plugin on a machine

`plugin-qualify-sync` qualifies every plugin installed on the machine, and again each one whose files
change, and puts each record in the qualification store. plugin-hostd reads every pin and verdict from that store
(plugin-hostd's spec of 2026-11-28, the pins from the store), so the daemon runs in its default mode (`require_pins 1`)
and chains any plugin that qualified, the image's own and any installed later, with no pin file and nothing in its
settings; a record the sync writes while the daemon runs is read at the daemon's next idle tick.

The package ships it as a service that runs two minutes after boot and whenever a plugin directory
changes, once the directory has been quiet for a minute. A run finds every `.clap` under the CLAP
directories and every plugin of every bundle under the LV2 ones, and hashes each one's files as
plugin-hostd does for a pin. A plugin whose files hash as recorded is skipped. A new or changed one gets the
quick qualification through the probe runner, on the grid `grid` names (see "The measurement grid"): its pin, the RT-safety sweep, cost and latency, its
qualification record and its descriptor. The soak is not part of it, and every record it writes says so in
`notMeasured` (`hosting.stability.unsoaked`).

Each run of the runner (one cell of an LV2 plugin, one quantum of a CLAP one) has `budget_s` seconds, under `memory_limit`. One that crashes or hangs is recorded as `crashed` or `hung`, one that
fails the sweep is pinned `verdict=refused`, and the run goes on to the next. The record and the state are
written after every plugin, so a run cut short keeps what it finished. The last line counts the run:

```
qualified 2, skipped 0, refused 0, crashed 1, hung 1, unmeasured 0, distributed 0, 4.6 s
```

A plugin that is no longer found, or whose bytes changed, leaves nothing behind: its pin, its qualification
record (with the probe output copied beside it) and its descriptor are removed. Records the sync did not write
stay, and nothing is removed in a run that could not read a bundle, so a half-written install is no uninstall.
A run looks only where its settings point: a plugin outside every directory of its format that the run scans is
kept as it is (a run scoped to LV2 keeps every CLAP pin), and only one missing from a directory it scans is gone.
The sync sends plugin-hostd nothing: a record removed from the store is a pin the daemon no longer reads.

The settings are `/etc/omx/qualify.conf`, one `key value` per line, and each is also a flag
(`--budget-s 30`):

| key | default |
| --- | --- |
| `hostd_conf` | plugin-hostd's own settings file: `$XDG_CONFIG_HOME/plugin-hostd.conf`, else `~/.config/plugin-hostd.conf` |
| `descriptor_dir` | `/var/lib/omx/descriptors` |
| `state_file` | `/var/lib/omx/qualify-sync.json` |
| `budget_s` | `60` |
| `host_profile` | `omx-clap-host` |
| `grid` | `full`: every rate at every block size, 16 cells (`hosts`, or `--grid-hosts`: the cells of `host_profile` and of the console's two tiers, then 512 at every rate; or `<rate>/<quantum>,...`) |
| `cells_per_plugin_budget` | `0`, every cell of the grid |
| `memory_limit` | half of the machine's RAM (`off` for none) |
| `memory_notes` | `16`: the notes an instrument with no declared capacity holds in a `--memory-only` run |
| `audio_cpus` | none: `plugin-qualify-spool`'s audio cpus on a host with no console (a cpu list, `1-3`, as plugin-hostd's `audio_cores`); the console's answer wins, and with neither a quick check waits |
| `host_class` | the board's own, from the device tree (`rpi5`), else `x86-64` on an x86_64 machine; none elsewhere, and the run is refused until one is named |

Those are the service's (`--system`); run by a user, the files go under `$XDG_STATE_HOME/omx`.

The directories scanned are plugin-hostd's, never this file's: the run asks `plugin-hostd --search-path -c
<hostd_conf>` (plugin-hostd 0.20.3 and later) and scans the LV2 list (`lv2_path`, then `lv2_extra`) and the CLAP list it
prints, so a plugin the sync pins is one the daemon finds. `lv2_path`, `lv2_extra`, `clap_path` and `clap_extra` in this
file, or as flags, are refused with a pointer to plugin-hostd's settings file. When plugin-hostd takes `lv2_path` or
`clap_path` from its environment (`LV2_PATH`, `CLAP_PATH`) or its default rather than the file, the run says so: the
running daemon, started with another environment, may search other directories. Writing both lists in plugin-hostd's
settings file makes them agree exactly, since the file is over the environment. `--force` qualifies everything again, and `--no-distributed` takes no stored record. A second `plugin-qualify-sync` waits for the run in progress (a lock on `<state_file>.lock`); `--no-wait` exits 0 at once and leaves a marker, and the holder runs once more at its end over what changed meanwhile.

Every run starts by bringing each pin's files up to the ones `plugin-hostd --pin-files` names, measuring nothing: a pin
written before 0.17.3 lacks the preset files an LV2's manifest names, which plugin-hostd 0.15.0 also checks, and its add
answers -509 until then. The new list replaces the old one when no file both lists hold changed its hash and it still
holds the plugin's binary, so the verdict stands; a changed file is measured again by the run. `--refresh-pins` does only that, in the state, measuring
nothing (plugin-qualify#239).

The path unit names the standard folders (`/usr/lib/lv2`, `/usr/lib64/lv2`, `/usr/local/lib/lv2`,
`/usr/lib/clap`, `/usr/lib64/clap`). The other folders plugin-hostd searches (`plugin-hostd --search-path -c
<hostd_conf>`) are written into a drop-in of the unit by a systemd generator at boot and at every
`systemctl daemon-reload`, so plugin-hostd's settings file is the one place a machine's extra folders are written.

The path unit watches a folder, not the bundles inside it: a new bundle appearing in a watched folder is
seen at once, but a package's own files being replaced in place (an upgrade) is not a change of the folder
itself. A packaged plugin is still caught at once, by the distribution's install triggers over the standard
folders. An unpackaged bundle replaced in place in an extra folder is caught at the next run of
plugin-qualify-sync.timer, at most about 15 minutes after the change.

### The quick check of a plugin the host has never seen (plugin-qualify-spool)

plugin-hostd loads no plugin that has no verdict. When it is asked to add one, its insert passes audio through
untouched, and the daemon writes one request for a quick check into its spool, `qualify/` beside its pin store
(`$XDG_STATE_HOME/plugin-hostd/qualify/<name>.request`: the plugin's uri and the SHA-256 of every file it hashed).

`plugin-qualify-spool` answers those requests, one at a time, every 5 seconds (`--once` for a single pass):

- It asks the console which cpus its audio threads hold (`GET /console/rt-split`, at `PLUGIN_QUALIFY_CONSOLE`,
  default `http://127.0.0.1:8800/api`) and runs the check on the other cpus, at idle cpu and io priority, never in a
  worker. When the console does not answer, the check is not run and the request waits for the next pass.
- The check is `plugin-qualify-sync --plugin <uri>` with one cell of the grid, under `PLUGIN_QUALIFY_BUDGET_S`
  (600 s by default). It puts the plugin's record into the qualification store, `--system` when the runner is root.
  plugin-hostd reads the verdict there at its next idle tick, and the insert goes live with no restart, or stays
  bypassed if it was refused.
- A check that ran and ended with no figures is a refusal of those files: the store keeps a record of the files the
  daemon hashed and the reason, `probe.crashed` (killed by a signal), `probe.memory-limit` (it reached its memory
  limit) or `probe.timeout` (past its budget). plugin-hostd answers that plugin's `add` with `-516`, and says why in
  its log, until the operator chooses to run it anyway with `pin_accept`. A later run that takes figures for the
  plugin replaces the refusal.
- A check that failed in any other way (the plugin refused to instantiate) leaves the store as it was, and the plugin
  stays bypassed.

Every answer is kept beside its request as `<name>.verdict`, so a request is never checked twice. The runner writes
nothing the daemon owns: the operator's `pin_accept` choices are plugin-hostd's alone. What the operator sees of all
this is plugin-hostd's page on verdicts (`docs/verdicts.md` in plugin-hostd).

The packages do not install `plugin-qualify-spool` as a command or run it as a service yet (plugin-qualify#221); the
runner is `bin/plugin-qualify-spool.mjs` of the installed module. Until it runs, a plugin with no verdict waits for the
next plugin-qualify-sync pass, or for the operator's `pin_accept`. A full sync run that crashes on a plugin records it
differently, as below: `unknown` with `probe.crashed`, and no refusal.

### Keeping the records through an upgrade

An upgrade of plugin-qualify, of the plugins' libraries or of the judge's rules does not call for measuring every plugin
again. The figures in the records are carried across and judged again:

```bash
plugin-qualify-sync --system --rejudge
```

`--rejudge` measures nothing and needs no measuring tool. It reads every record of the scope's layer of the store, from
its rows alone (no probe output is kept), and passes them through the same judge a measurement goes through, under the rules of the running
version: a real-time violation under `run()` or under notes is `conditional` and pinned `isolated`, each host's budget is
read, and a plugin with no footprint is `unknown` on a host with a memory budget, never read as fitting. It also judges
each record for `omx-clap-host`, `openmixer-console` and the Pi boards `openmixer-pi-4gb` and `openmixer-pi-8gb`. The
verdicts, the tiers and the plugin's pin word are replaced and the record is put again; the figures and who took them stay as they
were. A record whose rows lack a figure the judge needs owes `qualify.sync.figures-unreadable` and is left as it is. The record gains a `rejudged` block with `at`, `by` (the version that judged) and `figures` (`tool`, `measuredAt`
and `runId`, as measured). A run that finds nothing to change writes nothing.

A verdict never says more than the figures do. An LV2 plugin's `omx-clap-host` verdict is decided by its run under the LV2
adapter (the record's `adapter` block). A record with no measured adapter run reads `unknown`
(`qualify.sync.adapter-run-owed`), is not offered on the isolated tier, and its pin has no verdict word: plugin-hostd loads
such a plugin without grouping it. The same goes for a `mod-host` or `jalv` verdict with no run under that host. A record
whose plugin's bytes changed, or whose probe output is not the copy it names, is left as it is. Everything left owing
is listed under `owes` in the record and in `qualify-owed.json` beside the state file (`--rejudge` prints each line too),
with the measurement it needs:

| `measurement` | code | what pays it |
|---|---|---|
| `adapter-run` | `qualify.sync.adapter-run-owed` | `--adapter-only`, then `--rejudge` |
| `host-run` | `qualify.sync.host-run-owed` | a run under that host; today, qualifying the plugin again with `--host-profile` |
| `qualification` | `qualify.sync.bytes-changed`, `qualify.sync.figures-unreadable`, `qualify.sync.no-figures` | qualifying the plugin again; the next run does so for changed bytes |

A probe that crashed took no figures: its record stays `unknown` with `probe.crashed`, no pin word and the state's
outcome `crashed`. A crash under a host's run stays `unsuitable` and `refused`.

Footprints older records lack are taken apart from everything else:

```bash
plugin-qualify-sync --system --memory-only   # the footprints, at the cells a Pi runs
plugin-qualify-sync --system --rejudge       # the verdicts that read them
```

`--memory-only` takes the footprint of each plugin the state holds (after instantiate, after activate, at rest, a second
instance, and notes held for an instrument) at 48 kHz in blocks of 128 and 256 frames, and nothing else: no sweep, no
cost, no latency, no lifecycle, no soak. It goes through the probe runner under the limits of an ordinary run (`budget_s`,
`memory_limit`), each plugin in processes of its own, an LV2 plugin in a world of its own bundle. An instrument that
declares its voice capacity holds that many notes; one that does not holds `memory_notes`, with basis `probe`. Only the
`memory` of those cells changes in the record, a cell it lacked joins with no other figure, and a `memoryRun` block says
which runner took them and when. A cell whose run failed holds a reason and no figure. A plugin whose footprints are
already merged is skipped, so a pass cut short can be run again; `--force` takes them again. The pass judges nothing:
`--rejudge` afterwards does.

The adapter runs a record owes are taken apart as well:

```bash
plugin-qualify-sync --system --adapter-only  # the runs, at the cells a Pi runs
plugin-qualify-sync --system --rejudge       # the verdicts they decide
```

`--isolated-only` runs the isolated step a record still owes: a plugin rated conditional, or one that crashed or hung in
the probe, added alone under a plugin-hostd of its own on a private JACK server, with a sine through it for 3 seconds. The
record's `run` keeps its id and gains the step, and the pin follows it; nothing else is measured. A step the machine could
not run stays owed.

**A timeout before the plugin instantiated is a load, not a run.** A plugin whose every cell timed out with no
`instantiate` step reached (a soundfont instrument loading its bank, a convolution reverb planning its FFTs, Pianoteq, on
a Raspberry Pi 5 under the 60 s budget: 38 of 1 425 plugins, 2026-12-02) is run once more, its first cell alone, under
four times the budget (`SLOW_LOAD_FACTOR`). One that instantiates then is a slow load, measured whole under the longer
clock, and its record's `limits` say so; one that times out again is a hang, recorded as the budget's run. Either way
the record's `run` gains a `slow-load` step (`instantiated` or `timed-out`), and a record of every cell timed out that
lacks the step, a judge's from before the run, is measured again (`rules-newer`). A hang costs a sweep one longer run
beyond its cells, never a longer run per cell.

**The CLAP thread pool is granted by measuring it.** omx-clap-host can run a plugin's `clap.thread-pool` tasks on helper
threads, one per core of the worker's cpu set but one, and plugin-hostd starts a worker with the pool only for a plugin
whose pin says `pool=cores`. The pool step is the one place that writes that word. A CLAP plugin that was not refused is
asked whether it offers the extension; one that does not has no word and runs serial. One that does is run by the prober
with a real pool of helper threads (`clap-qualify --pool`, one helper per core but one, at most seven) under the
interposer, which counts what its tasks do on a thread that is not the audio thread: a plugin that allocates, takes a
lock or makes a system call there gets `pool=off`, and so does one whose tasks were never seen on a helper. Then it is
added alone under a plugin-hostd of its own on a private JACK server, at the host's rate and quantum, with its pin set
`pool=off` and with it set `pool=cores`, the same notes held for 3 seconds each time. The two modes are taken in turn
twice and each is read at its best window, since what else runs on the machine can only make a window worse. The plugin
gets `pool=cores` when the worker really started with the pool, its output stayed finite and sounding, the best window
with the pool took no more xruns than the best without it, and the server's DSP load fell to at most 85 % of the load
without it and by at least 3 points of the cycle. A plugin that was measured and fails any of these gets `pool=off`, the
word that says it was looked at. The step runs in the same pass as the isolated step; `--pool-only` runs the one a
record still owes, and a step the machine could not run stays owed. The figures are in the record's `run`, and
`--rejudge` keeps the word.

`--adapter-only` starts each LV2 plugin the state holds under a fresh omx-clap-host, `add` then `remove` through the LV2
adapter, once per cell: 48 kHz in blocks of 128 and 256 frames. Each cell has a private JACK server (`jackd -d dummy`, so
`jackd` must be installed), so the device's live server is never touched. A command has `budget_s` seconds, the host's
address space is limited as a direct spawn's is, and it is killed with whatever it started. Only the record's `adapter`
block changes: `versions` (omx-clap-host and plugin-hostd, read from `--version`), `measuredAt`, `cells`, and at its top
what the judge reads. A crash or a command that gets no answer in time is the plugin's recorded outcome, at the cell it
happened, and reads `unsuitable` at the next `--rejudge`. A host that could not be run decides nothing: the block says
`measured: false`, and the run stays owed and is tried again. The pass refuses to start, writing nothing, when a host does
not say its version or there is no `jackd`. A plugin whose block was taken at these host versions is skipped, so a pass
cut short can be run again; a host upgrade or `--force` takes them again. A plugin whose probe failed is skipped: it has
no verdict a run could decide.

**A leak is not measured.** Growth over time takes a soak, which this pass does not run: every record it writes names
`memoryGrowth` under `notMeasured`, and the last line says `leaks not measured`.

On a Raspberry Pi 5 a plugin takes under 0.6 s at the median, 5 s at the 90th percentile and 22 s at the 99th; about an
hour at most for the 1,542 plugins of the Zynthian set. Those are upper bounds: twice the time the October 2026 records say a
whole pass at one cell took, which also ran 30 lifecycles, the sweep, the latency and the cost. A plugin that hangs
takes `budget_s` a cell. The test fixtures take 0.1 s each, both cells, on an x86-64 desktop.

### Records the store holds

A device that ships with a known plugin set need not measure it again at first start. The qualification records of that
set are in the qualification store, which the sync reads through `plugin-qualification-db`; it takes from them every
plugin whose files are the bytes that were measured. The sync's own records are in the same store, in the scope's own
layer (the system layer under `--system`, the user's otherwise), put there by the sync through
`plugin-qualification-db-write`. A record the scope's layer holds shadows the whole record of the same key that the base
holds. The host class the records are read under is `host_class` in the settings, or, when it is unset, the board's own
name read from the device tree (`rpi5` on a Raspberry Pi 5), else `x86-64` on an x86_64 machine; where none gives one, the
run says so and stops.

Before a plugin is measured, the sync asks the store for the records of it: a CLAP record whose binary has the same name
below its install root, or an LV2 record of the same plugin uri. The name only finds the record; a record applies when,
and only when:

- the files of the installed item are exactly the record's list (`binary.files`): the same paths below the install
  root and, computed on the device, the same SHA-256 for each, none missing and none beside them. Where the item is
  installed (`/usr/lib/clap`, `/usr/lib64/clap`, a home's `.clap`) decides nothing;
- it holds a verdict for the sync's `host_profile`, and that verdict ended `qualified`, `refused`, `crashed` or
  `hung`. One that could not be measured at the source (`unmeasured`) is measured here;
- its probe took the latency figure, or named why it could not. A record from a probe that ran before the latency
  pass (plugin-hostd-probe 0.12 on an LV2 plugin) holds neither, and is measured here: its plugin would otherwise read
  "latency unknown" for a figure today's probe takes;
- it holds every step its outcome calls for, and its rows hold every figure the judge reads.

Two sets of the base may hold one plugin's record (the same bytes, offer and host class) at one cell: a reference set
(`fedora44-rt-48000-64`, measured with real-time priority) beside a provisional one (`fedora44-48000-64`), or a set
measured again at one cell (`zynthian-vangelis-48000-256`, 2026-11-08) beside the set measured over its whole grid
(`zynthian-vangelis`, 2026-11-06). The record taken is the one that answers the machine's cell, the first cell the sync
runs at (the grid's first, else the host profile's cost cell). The rule is the store's: the reference tier answers, and within
one tier the set measured later. Its one holder is the claim plugin-db-qualification's base build writes, which its
reader follows. The sync asks the reader for the record that claims that cell, whole (`plugin-qualification-db query
--json --records --rate R --quantum Q`, plugin-db-qualification 2026112001), and takes that record. Neither the set's
name nor the order of the reader's lines picks it, and plugin-qualify holds no copy of the rule (#152). A record that
answers the machine's cell but was not measured at every cell the sync runs at is not taken. The plugin is measured,
and the run says `stored: <key>: set <set> claims <cell>, measured at <cells> only; measured here`.

The verdicts of a record that applies are not taken as the measuring device's plugin-qualify wrote them: its figures
are judged again from its rows under this version's rules, as `--rejudge` judges a device's own records after an upgrade.
A plugin an older judge refused for an RT-safety violation alone is taken as `conditional`, pinned `isolated` and runs
alone in a worker of its own. A record this version's judge cannot decide for the host (an LV2 plugin with no run under
omx-clap-host's adapter) is measured here.

A plugin whose stored records apply is not measured: the records are put in the scope's layer, its pin is built from the
record's list, layout and tested version (the probe output is not kept), its descriptor is written, and the run says

```
stored: http://distrho.sf.net/plugins/3BandEQ: applied (zynthian-vangelis)
```

Each entry of a record's `binary.files` states the scheme of its digest (`elf-load/1` of an ELF file, the segments the
loader maps, so a debug-only rebuild keeps it; `file/1`, all the bytes, of every other file and of every record written
before the schemes, which states none). The sync compares each stored entry with the installed file IN ITS SCHEME
(`pin_digest` gives both: its own scheme by default, `pin_digest --scheme file/1 <file>...` the whole file's, one call for
the files that need it; nothing in this package hashes a byte). A record whose `file/1` entries of ELF files are the
installed files' whole-file digests was measured on those very bytes, so it is carried over, not measured: the same
record with those entries' `elf-load/1` digests and scheme, under the key of the binary's new digest, the old row kept,
and the run says

```
stored: <uri>: its file/1 digests are the installed files'; recorded as elf-load/1, not measured
```

and counts it in the summary (`recorded as elf-load/1 N`, beside `distributed`). A later run finds the `elf-load/1`
record and takes it directly, putting nothing. A record whose files are other bytes is not carried over: the plugin is measured.

A plugin with a stored record whose files differ is measured as before, and the run says
`stored: <uri>: binary differs`; one with no stored record is measured without a word, and so is every plugin when the
store holds no record at all. The summary counts the plugins taken from the store, `distributed N`, apart from the ones
measured and skipped. A later run treats a taken plugin like one it measured: skipped while its files are unchanged,
measured when they change. `--force` measures everything and takes no stored record; `--no-distributed` keeps the store's
records out of a run.

A record set is per machine class, rate and quantum. The packages that install a run's sets are built by
`plugin-qualify-records-package`, from the run's root (each `b<rate>-<quantum>/qualification` under it is one cell) or
from one records directory per cell: record documents with the probe outputs they judged, as `plugin-qualify --out`
writes them. The sync reads none of these directories; it reads the store:

```
plugin-qualify-records-package run/ --host-class x86-64 --set fedora44 --provenance provenance.json --out .
plugin-qualify-records-package out/ --cell 48000/256 --host-class rpi5 --set zynthian-vangelis \
  --provenance provenance.json --out .
```

A directory's cell is the one its base is named for (`b48000-512`), else `--cell`, else the one cell every record's
grid holds; a directory whose records hold several cells and that names none is refused, and so are two directories
of one cell. Each cell's set is `<set>-<rate>-<quantum>`, and its `provenance.json` names that cell in its `grid`. A record whose grid
does not hold its set's cell is left out and named. A sync applies a set only at the cell its records were measured at.

It writes `plugin-db-qualification-<host class>-<set>-<rate>-<quantum>_<version>_all.deb` per cell, a package of plugin-db's qualification
layer, the version the build date (`2026.10.29`) unless `--version` names one. The package installs the records under
`/usr/share/omx/qualification/<host class>/<set>-<rate>-<quantum>/` with `provenance.json`, depends on the minor of the plugin-qualify
that wrote it up to the next minor (`plugin-qualify (>= 0.19.0~), plugin-qualify (<< 0.20~)`), and is `Architecture: all`. `--provenance` names a JSON file (or holds the JSON itself) with what the tool
cannot know: the image, the package versions and the source revisions of the device. The tool adds the set, the host
class, the package and the date. A record whose probe output is missing or does not match its SHA-256 is left out
and named; a record of a plugin that could not be measured (`*.unmeasured.json`) is left out, since it never
applies. The tool builds the Debian package only; an RPM of a set is not built yet.

### The container image

```
podman build -t plugin-qualify -f Containerfile .
podman run --rm -v "$PWD/my-plugins:/plugins:ro" -e LV2_PATH=/plugins -v "$PWD/out:/out" \
  plugin-qualify --host-profile jalv --all --out /out
```

The image has lilv, the distribution's mod-host and an AddressSanitizer build of mod-host.

**Status:** the pure steps are in place and tested: target resolution, profile resolution, the
verdict, the document and the exit code. The command-line entry point does not yet drive the
measuring tools (`tools/lv2-measure.mjs`, the mod-host sweep). A run that would measure exits
`2` and names the missing step, rather than rate a plugin on less than was asked.

## The qualification store (plugin-qualify-sync)

**Status:** implemented; the contract is the store spec, `qualification-sqlite.md` of Open-Mixer/plugin-db-qualification
(at 13619143e: sections 3.7, 6.1, 6.2 and the cases C1 to C9 and C6b of section 8).

The store replaces two things: the distributed JSON layer (`<dir>/<host class>/<set>/*.qualification.json`, read by
`readDistributedLayer`) and the JSON files of `qualification_dir` (`*.qualification.json`, `*.probe.json`,
`*.unmeasured.json`). After the switch no function reads or writes either; none reads the store and a directory together,
and none falls back from one to the other.

**Where the sync reads and writes.** The scope is the one of `--system`: the system layer
(`/var/lib/omx/qualification/qualification.sqlite`) under `--system`, the user's layer otherwise, each beside the shipped
base that the reader merges under it.

- Writes go through `plugin-qualification-db-write`: `put --scope user|system` takes one record, the JSON document of
  `plugin-qualify.qualification-record/1`, on standard input; `delete --scope user|system --sha256 .. --format .. --uri ..
  --offer .. --host-class ..` removes the layer's record of that key. A refusal names its code, and the sync surfaces it
  to the user as it was given.
- Reads go through `plugin-qualification-db`: `query --json` (one line per cell, with the per-file list), `query --json
  --records [--layer user]` (one line per record, naming its `set`), `query --json --records --rate R --quantum Q` (the
  record that claims the cell, the store's tier/date rule applied by the reader) and `counts --layer user --json`. Standard output is read line by line,
  and a line that is not what the verb prints is refused as `store-output`.
- An absent base is an empty base layer. No base is shipped until the records are migrated, and the sync writes its own
  layer from the first run. With no base file the reader answers from the scope's layer alone, exits 0 and writes one line
  on standard error, `plugin-qualification-db: base-absent: <path>: the base layer is empty`. The sync never reads that
  line as a record, and logs it once a run: `qualification store: base-absent: <path>: the base layer is empty; the user
  layer's records alone are read`. A base that exists and cannot be used is refused by its name
  (`qualification-db.unreadable`, `qualification-db.not-a-store`, `qualification-db.schema-other`).
- The record document is the interchange between the sync's judge and the writer. Nothing keeps it as a file.

**Removed, with no alias:** the settings `qualification_dir` and `distributed_dir` (the places are the store's), the
probe copy beside a record, the `.unmeasured.json` file (the plugin's outcome and code are in the sync state), and
`readDistributedLayer`, `matchDistributed` and `applyDistributed` (`distributed-records.ts` keeps only the host class and the
helpers the sync and its commands share). The state schema
becomes `plugin-qualify.sync-state/2`: a state of the older schema is moved aside as an unreadable one is, and every plugin
is qualified again. Records an older `qualification_dir` holds are not read, imported or removed.

**The pin.** An item (one `.clap` file, or one LV2 plugin) has an install root: the directory of the `.clap`, or the
bundle. Paths are relative to it, `/`-separated, with no leading `/` and no `.` or `..` segment; an absolute path is
refused as `path-absolute`, and nothing makes one relative. A record matches an installed item when the format and the
plugin agree (the uri for LV2; the id and the binary's path below the root for a `.clap`) and the item's files are EXACTLY
the record's list: the same paths, the same SHA-256 for each as hashed on this machine, none missing and none beside them.
The record's name, set, host class and measured path decide nothing. The key is the SHA-256 of the list's entry at the
record's binary path. The pin handed to plugin-hostd is built from the record's list, layout and tested version. The pin
replaces `probe.sha256`: nothing matches on, checks against or builds a pin from the probe output's bytes.

**Rejudge from rows.** `plugin-qualify-sync --rejudge` judges every record of the scope's user layer again from the
record the reader exports and nothing else; probe bytes are not kept beside the store. Every field the judge reads has a
column in the spec's section 6.2 table. A record that lacks a figure the judge needs (a missing count under an
interposer) owes `qualify.sync.figures-unreadable` and is not judged again;
nothing is guessed. The proof is the case C6b: over a corpus of records, the verdicts, tiers and cost of the row judge
are byte-equal to those of the probe judge, and leaving out any one mapped column makes it differ.

**Prune and counts.** `pruneStale` lists the user layer's records, removes by `delete` those of a plugin that left the
state and those of a kept plugin's other bytes, keeps a record another plugin of the state still names, and never touches
the base; the descriptor half is unchanged. `pluginCounts` is `counts --layer user --json`, and the line it prints is
unchanged.

**Record writer.** A CLAP record carries `hostExtensions`, the extensions the run offered the plugin, which the judge reads
(a profile is judged only against the extensions it offers). A CLAP record whose probe ended before the offer holds none,
and the judge reads a missing list as an empty one, as it does the probe output's. The thread fields of the real-time probe
(`ownThreads`, `otherThreads`) follow when the probe change that adds them lands.
