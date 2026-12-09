// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * `plugin-qualify-sync`: every plugin on the machine qualified once, and again only when its files change, so
 * plugin-hostd can run with `require_pins 1` and chain what it was given.
 *
 * A run finds every plugin binary on the search paths (each `.clap` under the CLAP directories, each plugin of each
 * `.lv2` bundle under the LV2 ones), and takes each one's file set as plugin-hostd collects it for a pin: the `.clap`
 * alone, or the bundle's `manifest.ttl` and every file the manifest names for the plugin. A plugin whose files hash
 * as recorded is skipped. Every other one gets the quick qualification: the probe runner's pin, RT-safety sweep, cost
 * and latency, then its descriptor; no soak, which its record says. Each plugin runs in processes of its own under a
 * wall clock, so a crash, a hang or a refusal is recorded and the run goes on to the next one.
 *
 * What a run leaves: the state file (what was qualified, from which bytes, and how it ended), the qualification
 * records in the qualification store (put through `plugin-qualification-db-write`; no record is a file) and the descriptors in
 * their directory. plugin-hostd reads every pin and verdict from the store (its spec of 2026-11-28, pins from the store):
 * the sync writes no pin file and sends the daemon nothing. What a gone plugin left in the records and the descriptors is removed.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import { withRunHome } from "./run-home.js";
import { clapQualifyTools } from "./clap-qualify.js";
import { hostClassOf, outcomeOfVerdict, readBoardModel, readMachine, recordCells } from "./distributed-records.js";
import { matchStored, pinOfStored, storedUri, type PinNow } from "./pin-match.js";
import { QualificationStore, StoreError, keyId, keyLabel, shadowKeyOf, type ShadowKey, type StoredRecord, type StoredResult } from "./qualification-store.js";
import { rowsUnreadable } from "./row-judge.js";
import { parseClapScan } from "./clap-loader.js";
import { SPAWNED_SEARCH_PATH, hostdSearchPath, searchPathWarnings, type SearchPathRun } from "./hostd-search-path.js";
import { HOSTING_CODE } from "./hosting-codes.js";
import { shippedHostProfile, type HostProfile } from "./host-profiles.js";
import { NO_JACK_SERVER, jackServersSeen, type AdmissionRuns } from "./host-admission.js";
import { VERSION } from "./judgement-line.js";
import { iriPath, lv2BundlesOnPath, manifestPlugins } from "./lv2-loader.js";
import type { PluginDbRun } from "./plugin-db-cli.js";
import { storeJudgedLayers } from "./plugin-db-store.js";
import { judgmentPinEntries, pinKeyOf, pinClearLine, pinLineUri, pinsFile, type PinEntry } from "./pins-file.js";
import { POOL_RESULT, completePool, judgePoolRun, pinAfterPool, pinFromRecordWithPool, poolEnv, spawnedPoolRunner, type PoolRunner } from "./qualify-pool.js";
import { SPAWNED_PIN_FILES, hostdPinFiles, type PinFilesRun } from "./hostd-pin-files.js";
import { migratedFrom, migratedRecord } from "./elf-migration.js";
import { localeOf, reasonText } from "./text-catalog.js";
import type { Judgment } from "./probe-judge.js";
import { probeRunnerTool, qualifyTargets, type ProbeRun } from "./probe-runner.js";
import { GRID_FULL, cellKey, hostCells, parseGridSpec, type GridCell, type GridSpec } from "./measurement-grid.js";
import { adapterPass, type AdapterPassOptions, type AdapterPassResult } from "./qualify-adapter-pass.js";
import { ISOLATED_RESULT, RUN_STEP, SLOW_LOAD_RESULT, baseSteps, completeIsolated, isolatedCell, missingSteps, judgeIsolatedRun, owesIsolated, pinAfterStep, spawnedIsolatedRunner, type IsolatedRunner } from "./qualify-isolated.js";
import { lv2World, rejudgeFromRows, rejudgeState, rejudgeToolName, memoryPass, type MemoryPassResult, type RejudgeResult } from "./qualify-rejudge.js";
import { memoryBoundOf, parseMemoryLimit, type MemoryBound } from "./memory-bound.js";
import { QUALIFICATION_RECORD_SCHEMA, buildQualificationRecord, descriptorNamePart, latencyNeverTaken, probeCopyFileName, storedForm, type NotMeasured, type QualificationRecord, type RunStep } from "./qualification-record.js";
import { sha256Hex } from "./probe-output.js";
import { pinDigestsOf, pinFileOf, wholeDigestsUnder, wholeFileDigests, type PinDigest, type PinFileDigest } from "./pin-digest.js";
import { ADMIT_STEP_MS_ENV, DESCRIPTOR_DIR_STATE_SUBDIR, FILE_SCHEME_ELF_LOAD, FILE_SCHEME_FILE, fileSchemeOf, DESCRIPTOR_DIR_SYSTEM, MEMORY_PASS_PROBE_NOTES, QUALIFY_QUANTA, QUALIFY_RATES } from "./qualify-declarations.js";
import { toolsDir } from "./tool-paths.js";
import { writeFileWhole } from "./whole-file.js";
import { withContractPathHelp } from "./qualification-domain.js";
import { type ReasonText, TEXT_CODE, type TextRef } from "./text-codes.js";
import { probeOutcome } from "./probe-domain.js";
import { clapUri } from "./hosting-suitability.js";

// --- the settings -----------------------------------------------------------------------------------------------------

/** The settings file a system service reads, `key value` per line. */
export const SYNC_CONF = "/etc/omx/qualify.conf";

export interface SyncSetting {
  readonly key: string;
  readonly meaning: string;
  /** The default as `--help` and docs/overview.md print it. */
  readonly default: string;
}

/** Every setting, declared once: the settings file, the flags (`--pin-file` for `pin_file`) and `--help` read this. */
export const SYNC_SETTINGS: readonly SyncSetting[] = [
  { key: "hostd_conf", meaning: "plugin-hostd's settings file: the LV2 and CLAP directories scanned are the ones plugin-hostd --search-path -c <file> prints", default: "plugin-hostd's own (its XDG_CONFIG_HOME/plugin-hostd.conf, else ~/.config/plugin-hostd.conf)" },
  { key: "descriptor_dir", meaning: "where the scanned descriptors go", default: `${DESCRIPTOR_DIR_SYSTEM} (system), else $XDG_STATE_HOME/${DESCRIPTOR_DIR_STATE_SUBDIR}` },
  { key: "state_file", meaning: "what was qualified, from which bytes, and how it ended", default: "/var/lib/omx/qualify-sync.json (system), else $XDG_STATE_HOME/omx/qualify-sync.json" },
  { key: "budget_s", meaning: "the wall clock one run gets (one cell of an LV2 plugin, one quantum of a CLAP one), in seconds; past it the plugin is recorded as hung", default: "60" },
  { key: "host_profile", meaning: "the host the verdict is for (a shipped profile id)", default: "omx-clap-host" },
  { key: "grid", meaning: "the cells measured: full (every rate at every block size, 16 cells), hosts (the fast option: the host's and the console tiers' rate/quantum, then 512 at every rate; also --grid-hosts), or <rate>/<quantum>,...", default: "full" },
  { key: "cells_per_plugin_budget", meaning: "measure at most the first n cells of the grid a plugin; 0 is every cell", default: "0" },
  { key: "memory_limit", meaning: "the memory bound of every run: bytes, or with K, M, G; off for none; past it a cell is probe.oom", default: "half of the RAM, and under the unit's memory cap" },
  { key: "memory_notes", meaning: "the notes an instrument that declares no voice capacity holds in a --memory-only run, 1 to 128 (basis probe)", default: String(MEMORY_PASS_PROBE_NOTES) },
  { key: "settle_s", meaning: "wait until the plugin directories have been quiet this long before a run", default: "0" },
  { key: "audio_cpus", meaning: "plugin-qualify-spool's audio cpus on a host with no console (a cpu list, 1-3): a quick check runs on the other cpus; the console's own answer wins when there is one; plugin-hostd's audio_cores, written the same", default: "none: the console's, else the check waits" },
  { key: "host_class", meaning: "the machine class the stored records are read and written for (a word of the store: rpi5, x86-64)", default: "the board's own from the device tree (rpi5 on a Raspberry Pi 5), else none" },
];

/** The search path settings that moved to plugin-hostd's settings file (plugin-qualify#9): refused here, with where they went. */
export const MOVED_TO_HOSTD = ["lv2_path", "lv2_extra", "clap_path", "clap_extra"] as const;

const movedText = (key: string): string =>
  `${key} is plugin-hostd's setting now: write it in plugin-hostd's settings file (plugin-hostd.conf, named here by hostd_conf); the directories scanned are the ones plugin-hostd --search-path prints${key === "clap_extra" ? " (plugin-hostd has no clap_extra: add the directories to clap_path)" : ""}`;

export interface SyncSettings {
  /** `--system`: the system scope's layer of the store, not the user's. */
  readonly system: boolean;
  /** The LV2 directories, as plugin-hostd searches them with hostd_conf (plugin-hostd --search-path). */
  readonly lv2Dirs: readonly string[];
  /** The CLAP directories, as plugin-hostd searches them with hostd_conf. */
  readonly clapDirs: readonly string[];
  readonly descriptorDir: string;
  readonly stateFile: string;
  readonly budgetS: number;
  readonly hostProfile: HostProfile;
  /** The cells measured, and at most how many a plugin (0: every cell). */
  readonly grid: GridSpec;
  readonly cellsPerPluginBudget: number;
  /** The memory bound of every run; `undefined` is `off`. */
  readonly memory?: MemoryBound;
  /** The notes an instrument with no declared capacity holds in a memory-only run. */
  readonly memoryNotes: number;
  readonly settleS: number;
  /** The machine class of the records the store holds for this machine. */
  readonly hostClass: string;
  /** False under `--no-distributed`: no shipped record is taken. */
  readonly distributed: boolean;
}

/** A settings file read: one `key value` per line, `#` starts a comment; a key alone is the empty value. An unknown key is refused by line. */
export function parseSyncConf(text: string, source = SYNC_CONF): { ok: true; values: Map<string, string> } | { ok: false; error: string } {
  const known = new Set(SYNC_SETTINGS.map((s) => s.key));
  const values = new Map<string, string>();
  const lines = text.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const m = /^(\S+)(?:\s+(.*))?$/.exec(line)!;
    const key = m[1]!;
    if ((MOVED_TO_HOSTD as readonly string[]).includes(key)) return { ok: false, error: `${source}:${String(n + 1)}: ${movedText(key)}` };
    if (!known.has(key)) return { ok: false, error: `${source}:${String(n + 1)}: ${key} is not a setting` };
    values.set(key, (m[2] ?? "").trim());
  }
  return { ok: true, values };
}

export interface SyncArgs {
  readonly config?: string;
  readonly system: boolean;
  readonly force: boolean;
  readonly noDistributed: boolean;
  readonly noWait: boolean;
  /** `--refresh-pins`: refresh the pins' files from plugin-hostd and measure nothing (the package's upgrade runs it). */
  readonly refreshPins: boolean;
  /** `--rejudge`: the verdicts, tiers and pins derived again from the records' figures, measuring nothing. */
  readonly rejudge: boolean;
  /** `--memory-only`: the footprint of each recorded plugin at the Pi's cells, merged into its record. */
  readonly memoryOnly: boolean;
  /** `--adapter-only`: the run of each LV2 plugin under the adapter at the Pi's cells, merged into its record. */
  readonly adapterOnly: boolean;
  /** `--isolated-only`: the missing isolated step of each record already judged, extending its run. */
  readonly isolatedOnly: boolean;
  /** `--pool-only`: the pool step of each CLAP record already judged that owes it, extending its run and giving its pin the word. */
  readonly poolOnly: boolean;
  /** `--plugin <target>`: qualify that one plugin (plugin-hostd's uri of it), never another: plugin-hostd's ask. */
  readonly plugin?: string;
  /** `--under-load`: the engine runs while the plugin is measured; its run condition is {@link MEASURED_UNDER_LOAD}. */
  readonly underLoad: boolean;
  /** `--queue`: list the installed plugins a run would measure, with the reason; measure and write nothing (#204). */
  readonly queue: boolean;
  readonly help: boolean;
  /** The settings given as flags, by key. */
  readonly values: ReadonlyMap<string, string>;
}

export const flagOf = (key: string): string => `--${key.replace(/_/g, "-")}`;

export function parseSyncArgs(argv: readonly string[]): { ok: true; args: SyncArgs } | { ok: false; error: string } {
  const byFlag = new Map(SYNC_SETTINGS.map((s) => [flagOf(s.key), s.key]));
  const values = new Map<string, string>();
  let config: string | undefined;
  let system = false;
  let force = false;
  let noDistributed = false;
  let noWait = false;
  let refreshPinsOnly = false;
  let rejudge = false;
  let memoryOnly = false;
  let adapterOnly = false;
  let isolatedOnly = false;
  let poolOnly = false;
  let plugin: string | undefined;
  let underLoad = false;
  let queue = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--system") system = true;
    else if (a === "--force") force = true;
    else if (a === "--no-distributed") noDistributed = true;
    else if (a === "--no-wait") noWait = true;
    else if (a === "--refresh-pins") refreshPinsOnly = true;
    else if (a === "--rejudge") rejudge = true;
    else if (a === "--memory-only") memoryOnly = true;
    else if (a === "--adapter-only") adapterOnly = true;
    else if (a === "--isolated-only") isolatedOnly = true;
    else if (a === "--pool-only") poolOnly = true;
    else if (a === "--under-load") underLoad = true;
    else if (a === "--queue") queue = true;
    else if (a === "--plugin") {
      const v = argv[++i];
      if (v === undefined) return { ok: false, error: `${a} needs a value` };
      plugin = v;
    } else if (a === "--help") help = true;
    else if (a === "--grid-hosts") values.set("grid", "hosts");
    else if (a === "--config" || byFlag.has(a)) {
      const v = argv[++i];
      if (v === undefined) return { ok: false, error: `${a} needs a value` };
      if (a === "--config") config = v;
      else values.set(byFlag.get(a)!, v);
    } else if (MOVED_TO_HOSTD.some((k) => flagOf(k) === a)) return { ok: false, error: `${a}: ${movedText(a.slice(2).replace(/-/g, "_"))}` };
    else return { ok: false, error: `unknown argument ${a}` };
  }
  if (rejudge && (memoryOnly || adapterOnly || isolatedOnly || poolOnly || force || refreshPinsOnly)) return { ok: false, error: "--rejudge measures nothing: it goes with none of --memory-only, --adapter-only, --isolated-only, --pool-only, --force and --refresh-pins" };
  if ([memoryOnly, adapterOnly, isolatedOnly, poolOnly, refreshPinsOnly].filter(Boolean).length > 1) return { ok: false, error: "--memory-only, --adapter-only, --isolated-only, --pool-only and --refresh-pins are different runs: one at a time" };
  if (underLoad && plugin === undefined) return { ok: false, error: "--under-load marks plugin-hostd's ask: it goes with --plugin only" };
  if (plugin !== undefined && (rejudge || memoryOnly || adapterOnly || isolatedOnly || poolOnly || refreshPinsOnly)) return { ok: false, error: "--plugin qualifies one plugin as a scan does: it goes with none of --rejudge, --memory-only, --adapter-only, --isolated-only, --pool-only and --refresh-pins" };
  if (queue && (plugin !== undefined || underLoad || force || rejudge || memoryOnly || adapterOnly || isolatedOnly || poolOnly || refreshPinsOnly)) return { ok: false, error: "--queue measures nothing: it goes with none of --plugin, --under-load, --force, --rejudge, --memory-only, --adapter-only, --isolated-only, --pool-only and --refresh-pins" };
  return { ok: true, args: { ...(config === undefined ? {} : { config }), ...(plugin === undefined ? {} : { plugin }), underLoad, queue, system, force, noDistributed, noWait, refreshPins: refreshPinsOnly, rejudge, memoryOnly, adapterOnly, isolatedOnly, poolOnly, help, values } };
}

export function syncHelpText(): string {
  return withContractPathHelp(syncHelpTextBody());
}

function syncHelpTextBody(): string {
  const rows = SYNC_SETTINGS.map((s) => `  ${`${flagOf(s.key)} <value>`.padEnd(36)}${s.meaning}${s.default === "" ? "" : ` (default: ${s.default})`}`);
  return [
    "plugin-qualify-sync: qualify every plugin on the search paths once, and again when its files change",
    "",
    `  ${"--config <file>".padEnd(36)}the settings file (default: ${SYNC_CONF}; a missing file is the defaults)`,
    "  --system                            a system service's directories, under /var/lib/omx",
    "  --force                             qualify every plugin again, recorded or not; no shipped record is taken",
    "  --no-wait                           a run in progress is not waited for: exit 0, and the holder runs once more at its end",
    "  --no-distributed                    take no shipped record: every plugin not recorded is measured",
    "  --refresh-pins                      only bring every pin's files up to the ones plugin-hostd names, measuring nothing",
    "  --rejudge                           derive every record's verdicts, tiers and pin again from the figures it holds; measures nothing",
    "  --memory-only                       measure only the footprint of each recorded plugin at the Pi's cells and merge it; with --force, those already merged too",
    "  --isolated-only                     run only the isolated step each record still owes, adding it to the record's run",
    "  --pool-only                         run only the pool step each CLAP record still owes: a plugin that asks for the thread pool is run with it off and on, and its pin gets pool=cores or pool=off",
    "  --adapter-only                      run each LV2 plugin only under omx-clap-host's LV2 adapter at the Pi's cells, on private JACK servers, and merge it; with --force, those already done too",
    "  --plugin <target>                   qualify this one plugin (a CLAP clap:<path>#<id> or an LV2 uri) as a scan does, and no other",
    "  --under-load                        with --plugin: the engine runs meanwhile; no figure is stored as a quiet machine's, the next scan measures it again",
    "  --queue                             list, for this machine's class and cells, every installed plugin a run would measure and why (no-record, cell-unmeasured, host-unmeasured, rules-newer, unmeasured-at-source, unmeasured-here, file-unreadable); measures and writes nothing",
    "  --grid-hosts                        the fast grid, the same as --grid hosts (7 cells with the shipped hosts)",
    "  --help                              this text",
    ...rows,
    "",
    "every setting is also a line of the settings file, its key as the first word",
    "exit 0 the run went through (whatever the verdicts), 1 every plugin measured was left unmeasured by the machine or a record was refused by the store's writer (each named, the rest stored and pinned), 2 it could not run",
    "",
  ].join("\n");
}

const dirList = (text: string): string[] => text.split(":").filter((d) => d !== "");

/** The settings of a run: a flag over the settings file over the default. */
export function resolveSyncSettings(
  file: ReadonlyMap<string, string>,
  args: SyncArgs,
  env: Readonly<Record<string, string | undefined>>,
  home: string = homedir(),
  boardModel: () => string | undefined = readBoardModel,
  machineArch: () => string | undefined = readMachine,
  searchPathRun: SearchPathRun = SPAWNED_SEARCH_PATH,
): { ok: true; settings: SyncSettings; warnings: TextRef[] } | { ok: false; error: string } {
  const get = (key: string): string | undefined => args.values.get(key) ?? file.get(key);
  const state = env["XDG_STATE_HOME"] !== undefined && env["XDG_STATE_HOME"] !== "" ? env["XDG_STATE_HOME"] : join(home, ".local", "state");
  const place = (key: string, system: string, user: string): string => {
    const v = get(key);
    return v !== undefined && v !== "" ? v : args.system ? system : join(state, user);
  };
  const hostdConfNamed = get("hostd_conf");
  const hostdConf = hostdConfNamed !== undefined && hostdConfNamed !== "" ? hostdConfNamed : undefined;
  const search = hostdSearchPath(hostdConf, env, searchPathRun);
  if (!search.ok) return { ok: false, error: `the directories to scan: ${reasonText(search.error)}` };
  const number = (key: string, min: number): number | undefined => {
    const v = Number(get(key) ?? SYNC_SETTINGS.find((s) => s.key === key)!.default);
    return Number.isFinite(v) && v >= min ? v : undefined;
  };
  const budgetS = number("budget_s", 1);
  const settleS = number("settle_s", 0);
  if (budgetS === undefined) return { ok: false, error: "budget_s must be a number of seconds, 1 or more" };
  if (settleS === undefined) return { ok: false, error: "settle_s must be a number of seconds" };
  const gridText = get("grid");
  const grid = gridText === undefined || gridText === "" ? { ok: true as const, spec: GRID_FULL } : parseGridSpec(gridText);
  if (!grid.ok) return { ok: false, error: `grid: ${grid.error}` };
  const cellsPerPluginBudget = number("cells_per_plugin_budget", 0);
  if (cellsPerPluginBudget === undefined || !Number.isInteger(cellsPerPluginBudget)) return { ok: false, error: "cells_per_plugin_budget must be a whole number, 0 or more" };
  const memoryText = get("memory_limit");
  const memoryLimit = memoryText === undefined || memoryText === "" ? undefined : parseMemoryLimit(memoryText);
  if (memoryLimit !== undefined && !memoryLimit.ok) return { ok: false, error: `memory_limit: ${memoryLimit.error}` };
  const memory = memoryBoundOf(memoryLimit?.bytes);
  const memoryNotes = number("memory_notes", 1);
  if (memoryNotes === undefined || !Number.isInteger(memoryNotes) || memoryNotes > 128) return { ok: false, error: "memory_notes must be a whole number of notes, 1 to 128" };
  const profileId = get("host_profile") || "omx-clap-host";
  const hostProfile = shippedHostProfile(profileId);
  if (hostProfile === undefined) return { ok: false, error: `host_profile ${profileId} is not a shipped host profile` };
  const once = (dirs: readonly string[]): string[] => [...new Set(dirs.map((d) => resolve(d)))];
  const classNamed = get("host_class");
  const hostClass = hostClassOf(classNamed, boardModel, machineArch);
  if (hostClass === undefined) return { ok: false, error: "host_class is unset and this machine has none: name it in host_class (the store keys its records by it)" };
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(hostClass)) return { ok: false, error: `host_class ${hostClass} is not a word of the store` };
  return {
    ok: true,
    warnings: searchPathWarnings(search.path, hostdConf),
    settings: {
      system: args.system,
      lv2Dirs: once(search.path.lv2),
      clapDirs: once(search.path.clap),
      descriptorDir: place("descriptor_dir", DESCRIPTOR_DIR_SYSTEM, DESCRIPTOR_DIR_STATE_SUBDIR),
      stateFile: place("state_file", "/var/lib/omx/qualify-sync.json", join("omx", "qualify-sync.json")),
      budgetS,
      hostProfile,
      grid: grid.spec,
      cellsPerPluginBudget,
      ...(memory === undefined ? {} : { memory }),
      memoryNotes,
      settleS,
      hostClass,
      distributed: !args.noDistributed,
    },
  };
}

// --- what is on the machine -------------------------------------------------------------------------------------------

/** One thing that is qualified as a unit: a `.clap` file (every plugin in it), or one plugin of an LV2 bundle. */
export interface SyncItem {
  /** `clap:<path of the .clap>`, or `lv2:<uri>`. */
  readonly key: string;
  readonly format: "clap" | "lv2";
  /** The directory the files are relative to: the `.clap`'s, or the bundle. */
  readonly root: string;
  /** The files plugin-hostd's pin holds, relative to `root`. */
  readonly files: readonly string[];
  /** The LV2 plugin's uri. */
  readonly uri?: string;
  /** The LV2 plugin's binary as lilv loads it, an absolute path that may lie outside `root` (a complement's). */
  readonly binary?: string;
}

/** One LV2 plugin as lilv resolves it over the whole search path: the bundle its version rule takes, and its binary. */
export interface Lv2Resolved {
  readonly uri: string;
  readonly bundle: string;
  readonly binary?: string | null;
}

/** The bundles lilv takes over `dirs`, or why it could not say. A stand-in in tests. */
export type Lv2Resolve = (dirs: readonly string[]) => readonly Lv2Resolved[] | { readonly problem: string };

/** lilv itself, one world over the whole search path (tools/lv2_resolve.py), as every host built on it resolves (#199). */
export const LILV_RESOLVE: Lv2Resolve = (dirs) => {
  const r = spawnSync("python3", [join(toolsDir(), "lv2_resolve.py")], {
    encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 64 << 20, env: { ...process.env, LV2_PATH: dirs.join(":") },
  });
  if (r.error !== undefined || r.status !== 0) return { problem: (r.stderr ?? "").trim().split("\n").pop() || (r.error?.message ?? `exit ${String(r.status)}`) };
  try {
    return (JSON.parse(r.stdout) as { plugins: Lv2Resolved[] }).plugins;
  } catch (e) {
    return { problem: `lv2_resolve.py printed no JSON: ${(e as Error).message}` };
  }
};

/** Whether `path` exists and is, through its links, the file `target` is. */
function linksTo(path: string, target: string): boolean {
  try {
    return realpathSync(path) === realpathSync(target);
  } catch {
    return false;
  }
}

const CLAP_SUFFIX = ".clap";

/** Every `.clap` under a directory, its subdirectories included, in name order; a directory reached twice is walked once. */
function clapFiles(dir: string, seen: Set<string>, problems: string[]): string[] {
  let real: string;
  try {
    real = resolve(dir);
    const st = statSync(real);
    if (!st.isDirectory() || seen.has(`${st.dev}:${st.ino}`)) return [];
    seen.add(`${st.dev}:${st.ino}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`cannot read ${dir}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
    return [];
  }
  let names: string[];
  try {
    names = readdirSync(real).sort();
  } catch (e) {
    problems.push(`cannot read ${dir}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue; // a dangling link
    }
    if (st.isDirectory()) out.push(...clapFiles(path, seen, problems));
    else if (st.isFile() && name.endsWith(CLAP_SUFFIX)) out.push(path);
  }
  return out;
}

/**
 * Every item on the search paths. A `.clap` is one item; an LV2 plugin is one item, found in the first bundle on the
 * LV2 directories that declares it, as plugin-hostd finds it. A directory that cannot be read is a problem named, and
 * the others are still walked.
 */
export function discoverSyncItems(
  settings: Pick<SyncSettings, "lv2Dirs" | "clapDirs">,
  lv2Resolve?: Lv2Resolve,
): { items: SyncItem[]; problems: string[]; notes: string[] } {
  const items: SyncItem[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  const clap = new Set<string>();
  for (const dir of settings.clapDirs) {
    for (const file of clapFiles(dir, seen, problems)) {
      const path = resolve(file);
      if (clap.has(path)) continue;
      clap.add(path);
      items.push({ key: `clap:${path}`, format: "clap", root: dirname(path), files: [basename(path)] });
    }
  }
  // the bundle lilv takes for each plugin uri; without lilv, the first bundle found (and the log says so)
  const resolved = lv2Resolve === undefined || settings.lv2Dirs.length === 0 ? undefined : lv2Resolve(settings.lv2Dirs);
  const taken = new Map<string, Lv2Resolved>();
  if (resolved !== undefined && "problem" in resolved) notes.push(`lilv could not resolve the LV2 plugins (${resolved.problem}); each is keyed by the first bundle found`);
  else if (resolved !== undefined) for (const p of resolved) taken.set(p.uri, p);
  const lv2 = new Set<string>();
  for (const dir of settings.lv2Dirs) {
    let bundles: string[];
    try {
      bundles = lv2BundlesOnPath({ LV2_PATH: dir });
    } catch (e) {
      problems.push(`cannot read ${dir}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
      continue;
    }
    for (const bundle of bundles) {
      let ttl: string;
      try {
        ttl = readFileSync(join(bundle, "manifest.ttl"), "utf8");
      } catch (e) {
        problems.push(`cannot read ${join(bundle, "manifest.ttl")}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
        continue;
      }
      for (const p of manifestPlugins(ttl)) {
        const lilv = taken.get(p.uri);
        // lilv takes another bundle for this uri: this one is not the plugin a host loads
        if (lilv !== undefined && resolve(lilv.bundle) !== resolve(bundle)) continue;
        if (lv2.has(p.uri)) continue;
        lv2.add(p.uri);
        const binary = lilv?.binary ?? (p.binary === undefined ? undefined : join(bundle, p.binary));
        const files = ["manifest.ttl", ...p.files.filter((f) => f !== "manifest.ttl")];
        // a binary named by an absolute IRI (a complement's) is tracked through the bundle's link to it, when it has one
        if (binary !== undefined && !files.some((f) => iriPath(f) === basename(binary)) && linksTo(join(bundle, basename(binary)), binary)) files.push(basename(binary));
        items.push({ key: `lv2:${p.uri}`, format: "lv2", root: bundle, files, uri: p.uri, ...(binary === undefined ? {} : { binary }) });
      }
    }
  }
  return { items, problems, notes };
}

// --- the file set -----------------------------------------------------------------------------------------------------

/** One file of a set: its SHA-256, as plugin-hostd's `pin.h` digests it, and the stat it was taken at. */
export interface FileDigest extends PinFileDigest {
  // a state written by plugin-qualify 0.23.3 and before states no scheme (its digests are whole files', 0.23.1 and before, or loaded
  // segments', 0.23.2 and 0.23.3): such an entry is compared as it always was, then as a whole file's
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

/** The digest a pin holds for the file, plugin-db's own (pin-digest.ts): elf-load/1 of an ELF file, file/1 of any other. */
export function fileSha256(path: string): string {
  return pinDigestsOf([path])[0]!.sha256;
}

/**
 * The digests of the files under `root`, as a pin holds them (plugin-db's, pin-digest.ts). A file whose size,
 * modification time and inode are the ones `known` holds keeps that digest without being read again, so a run over an
 * unchanged machine reads no binary; the others are digested in one call. `undefined` when a file is gone or cannot be read,
 * or changed while it was read (its stat after the digest is not the one before: #258).
 */
/**
 * Whether the digests of a recorded set are those of the files now, each compared IN ITS OWN SCHEME (store spec 3.8): an entry
 * whose scheme is the file's now compares as it is; an entry that is `file/1`, or states none (a state of plugin-qualify
 * 0.23.1 and before holds whole files' digests), of a file that is ELF now is compared with the file's whole-file digest
 * after it was compared as it always was, so a file touched and not changed is not a changed file. One `pin_digest` call
 * for every file that needs it.
 */
// The plain digest is tried first. An entry that states a scheme took it from pin_digest's own line, so a state entry stating file/1
// with an ELF file's elf-load/1 digest cannot exist (the mislabelled row of 0.23.2 to 0.23.4 is the store's, not the state's: that
// state states no scheme at all, which `directly` compares as it is).
const directly = (e: FileDigest, f: FileDigest): boolean => e.sha256 === f.sha256 && (e.scheme === undefined || f.scheme === undefined || e.scheme === f.scheme);
const wholeKind = (e: FileDigest, f: FileDigest): boolean => (e.scheme === undefined || e.scheme === FILE_SCHEME_FILE) && f.scheme === FILE_SCHEME_ELF_LOAD;

function sameDigests(root: string, recorded: readonly FileDigest[], now: readonly FileDigest[]): boolean {
  if (now.length !== recorded.length) return false;
  const direct = directly;
  const pending = now.filter((f) => !recorded.some((e) => e.path === f.path && direct(e, f)));
  if (pending.length === 0) return true;
  const named = pending.map((f) => ({ f, e: recorded.find((e) => e.path === f.path) }));
  if (named.some((n) => n.e === undefined || !wholeKind(n.e, n.f))) return false;
  const whole = wholeDigestsUnder(root, named.map((n) => n.f.path));
  return whole !== undefined && named.every((n) => whole.get(n.f.path) === n.e!.sha256);
}

export function digestFiles(root: string, files: readonly string[], known: readonly FileDigest[] = []): FileDigest[] | undefined {
  const out: (Omit<FileDigest, "sha256" | "scheme"> & { sha256?: string; scheme?: string; full: string })[] = [];
  for (const path of [...new Set(files)].sort()) {
    // a name may be an IRI's word (the pin keeps `libSurge%20XT.so`); the file is the path it decodes to, and a name
    // that is a file as written (a .clap with a % in it) is read as written when the decoded one is not there
    const full = pinFileOf(root, path);
    try {
      const st = statSync(full);
      if (!st.isFile()) return undefined;
      const prior = known.find((k) => k.path === path);
      const same = prior !== undefined && prior.size === st.size && prior.mtimeMs === st.mtimeMs && prior.ino === st.ino;
      out.push({ path, ...(same ? { sha256: prior.sha256, ...(prior.scheme === undefined ? {} : { scheme: prior.scheme }) } : {}), size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, full });
    } catch {
      return undefined;
    }
  }
  const todo = out.filter((f) => f.sha256 === undefined);
  let digests: { sha256: string; scheme: string }[];
  try {
    digests = pinDigestsOf(todo.map((f) => f.full));
  } catch {
    return undefined;
  }
  // a digest is of a settled file only: one whose stat after it was read is the stat it was taken at. A file an install
  // is still writing has none here (the run waits for quiet first, settle_s; this is what it cannot see), never one of
  // bytes the file no longer holds (#258)
  for (const f of todo) {
    try {
      const st = statSync(f.full);
      if (st.size !== f.size || st.mtimeMs !== f.mtimeMs || st.ino !== f.ino) return undefined;
    } catch {
      return undefined;
    }
  }
  todo.forEach((f, i) => {
    f.sha256 = digests[i]!.sha256;
    f.scheme = digests[i]!.scheme;
  });
  return out.map(({ full: _full, sha256, ...f }) => ({ ...f, sha256: sha256! }));
}

// --- the state --------------------------------------------------------------------------------------------------------

export const SYNC_STATE_SCHEMA = "plugin-qualify.sync-state/2";

/** How the quick qualification of one plugin ended. */
/**
 * The run condition of a qualification measured while the engine plays (the qualify domain's QUALIFY_RUN_CONDITIONS,
 * contract.d/qualify/qualify.json): plugin-hostd's ask (omx-panel docs/descriptions-store.md, section 7). Absent is a
 * quiet machine. Its figures are never read as a quiet machine's: none is put into the store, so the planner reads the
 * plugin's cost as unknown; its verdicts and pin are used; the next scan with the engine idle measures it again whole.
 */
export const MEASURED_UNDER_LOAD = "measured-under-load" as const;
export type RunCondition = typeof MEASURED_UNDER_LOAD;

export const SYNC_OUTCOMES = ["qualified", "refused", "crashed", "hung", "unmeasured"] as const;
export type SyncOutcome = (typeof SYNC_OUTCOMES)[number];

/** The codes of a plugin the sync could not measure, beside the probe runner's own. */
export const SYNC_CODE = {
  /** The scanner died loading the `.clap`: no plugin of it could be listed. */
  scanCrashed: "qualify.sync.scan-crashed",
  /** The scanner did not finish listing the `.clap` in its time. */
  scanHung: "qualify.sync.scan-hung",
  /** The scanner listed the plugin but could not create or init it. */
  scanRefused: "qualify.sync.scan-refused",
  /** The probe runner wrote no document to judge. */
  notMeasured: "qualify.sync.not-measured",
} as const;

/** The start of the reason of a plugin whose record the store's writer refused (#258): its measurement is in no store. */
export const STORE_REFUSED = "the store's writer refused its record";

/**
 * Why a plugin is unmeasured because of the machine it ran on rather than what it is (#192): an EACCES, EPERM or
 * ENOSPC the run hit, a measurement that could not run or wrote no document, or a record the store's writer refused
 * (#258: the writer, not the plugin, said no, and it is said with the writer's code). Such a plugin is measured again by
 * the next run although its files are unchanged; a reason of the plugin's own (probe.limit.not-implemented, no such
 * plugin, a crash) is not. `undefined` for every other outcome.
 */
export function machineReason(p: Pick<SyncPlugin, "outcome" | "code" | "detail">): string | undefined {
  if (p.outcome !== "unmeasured" || p.code !== SYNC_CODE.notMeasured) return undefined;
  const said = typeof p.detail === "string" ? p.detail : "";
  if (said.startsWith(STORE_REFUSED)) return said;
  const errno = /\b(EACCES|EPERM|ENOSPC)\b/.exec(said)?.[1];
  if (errno !== undefined) return errno;
  if (said.startsWith(NO_JACK_SERVER)) return NO_JACK_SERVER;
  return /wrote no document|cannot run the probe runner/.test(said) ? TEXT_CODE.syncNoDocument : undefined;
}

/**
 * What a measurement left unmeasured for want of a JACK server needs, as one line: the sync's version (an upgrade is an
 * install event) and the JACK servers a client could reach ({@link jackServersSeen}). Read from the file system, starting
 * nothing (plugin-qualify#264).
 */
export function machinePrecondition(env: Readonly<Record<string, string | undefined>>): string {
  return `plugin-qualify ${VERSION} ${jackServersSeen(env)}`;
}

/**
 * The reason of the machine a recorded entry is measured again for, or `undefined` when it is not (#192, plugin-qualify#264).
 * An errno or a measurement that wrote no document is retried by the next run; a plugin left unmeasured for want of a JACK
 * server is retried only when what it needs changed since (`now()`, {@link machinePrecondition}, read at most once): an entry
 * that recorded no precondition (a state of 0.23.6 and before) is retried once, and records it.
 *
 * Pre: `entry` is recorded as it is (its files unchanged). Post: `now` is called only for an entry of {@link NO_JACK_SERVER}.
 */
export function machineRetry(entry: Pick<SyncEntry, "plugins" | "unmeasuredWhile">, now: () => string): string | undefined {
  const why = entry.plugins.map(machineReason).find((r) => r !== undefined);
  if (why === NO_JACK_SERVER && entry.unmeasuredWhile !== undefined && entry.unmeasuredWhile === now()) return undefined;
  return why;
}

/**
 * The figure the records of a recorded entry never took, or `undefined`: a record whose probe ran before that figure's
 * pass ({@link latencyNeverTaken}) owes a measurement, and the sync measures the entry again although its bytes are the
 * ones it recorded. A record that cannot be read owes nothing here: the sync's other checks deal with it.
 */
export function figureOwed(entry: Pick<SyncEntry, "plugins">, store: QualificationStore): "latency" | undefined {
  for (const p of entry.plugins) {
    if (p.record === undefined) continue;
    const r = store.record(p.record);
    if (r !== undefined && r.schema === QUALIFICATION_RECORD_SCHEMA && latencyNeverTaken(r)) return "latency";
  }
  return undefined;
}

/** The reason a recorded entry is measured again when no record of its bytes is in the store (#258). */
export const RECORD_LOST = "no record of its bytes is in the store";

/** The binary digests of every record of the store's scope, the user layer and the base, read once per store. */
const storedDigestsOf = new WeakMap<QualificationStore, ReadonlySet<string>>();
function storedDigests(store: QualificationStore): ReadonlySet<string> {
  let shas = storedDigestsOf.get(store);
  if (shas === undefined) {
    shas = new Set(store.scopeRecords().map((r) => r.sha256));
    storedDigestsOf.set(store, shas);
  }
  return shas;
}

/**
 * {@link RECORD_LOST} when an entry this machine measured has a plugin written `qualified` and no record of the store,
 * in either layer, is of its bytes: neither of the binary its record key names nor of any file the entry holds. A run of
 * plugin-qualify 0.23.4 and before wrote a plugin `qualified` whose record the writer had refused (#258): the state says
 * recorded, the store holds nothing of those bytes, and plugin-hostd has no verdict; such an entry is measured again
 * once, by the next run. An entry taken from the store (`distributed`) is never asked. One query of the store a run.
 */
export function recordLost(entry: Pick<SyncEntry, "plugins" | "distributed" | "files">, store: QualificationStore): typeof RECORD_LOST | undefined {
  if (entry.distributed !== undefined) return undefined;
  const qualified = entry.plugins.filter((p) => p.outcome === "qualified" && p.record !== undefined);
  if (qualified.length === 0) return undefined;
  const shas = storedDigests(store);
  return qualified.some((p) => shas.has(p.record!.sha256)) || entry.files.some((f) => shas.has(f.sha256)) ? undefined : RECORD_LOST;
}

/**
 * Whether a recorded entry may owe its carrying over to `elf-load/1` (#224): a file of it is stated `file/1` (or states nothing)
 * and is an ELF file now (its first four bytes), the only kind whose digest changed scheme. Decided from the state and the file's
 * head, reading nothing of the store and hashing nothing: the sync then digests that entry's files and asks the store about that
 * entry alone ({@link takeStored}, `migrateOnly`). An entry already carried over states `elf-load/1` and is never asked.
 */
export function migrationMayBeOwed(root: string, entry: Pick<SyncEntry, "files">): boolean {
  return entry.files.some((f) => {
    if (fileSchemeOf(f) !== FILE_SCHEME_FILE) return false;
    try {
      const fd = openSync(pinFileOf(root, f.path), "r");
      try {
        const head = Buffer.alloc(4);
        return readSync(fd, head, 0, 4, 0) === 4 && head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  });
}

/** What the quick qualification never measures, stated in every record it writes. */
export const QUICK_NOT_MEASURED: readonly NotMeasured[] = [{ dimension: "stability", code: HOSTING_CODE.stabilityUnsoaked }];

export interface SyncPlugin {
  /** plugin-hostd's uri of the plugin (`clap:<path>#<id>` or the LV2 uri), or `clap:<path>` when no plugin could be listed. */
  readonly uri: string;
  readonly outcome: SyncOutcome;
  /** The code that decided a plugin that is not qualified. */
  readonly code?: string;
  readonly detail?: ReasonText;
  /** Why its descriptor was not written, when the descriptor writer failed or timed out on it. */
  readonly descriptorProblem?: string;
  /** Its pin, when the run took a whole one. */
  readonly pin?: PinEntry;
  /** The shadow key of its record in the store. */
  readonly record?: ShadowKey;
}

export interface SyncEntry {
  readonly format: "clap" | "lv2";
  readonly root: string;
  /** Every file the item's pin and its manifest hold, as they were when it was qualified. */
  readonly files: readonly FileDigest[];
  readonly plugins: readonly SyncPlugin[];
  readonly qualifiedAt: string;
  readonly seconds: number;
  /** The shipped set the plugins were taken from, when they were not measured here. */
  readonly distributed?: string;
  /** How the machine was when the item was measured; absent: quiet. */
  readonly runCondition?: RunCondition;
  /**
   * For an item the machine left unmeasured for want of a JACK server ({@link NO_JACK_SERVER}): what a JACK client could
   * reach then, and the sync's version ({@link machinePrecondition}). It is measured again only when that line changes
   * (plugin-qualify#264), never on every pass.
   */
  readonly unmeasuredWhile?: string;
}

export interface SyncState {
  readonly schema: typeof SYNC_STATE_SCHEMA;
  readonly entries: Readonly<Record<string, SyncEntry>>;
}

const EMPTY_STATE: SyncState = { schema: SYNC_STATE_SCHEMA, entries: {} };

/** The state file, or an empty state when there is none. One that does not read is moved aside and the run starts over. */
export function readSyncState(path: string, log: (line: string) => void = () => {}): SyncState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_STATE;
    throw e;
  }
  try {
    const state = JSON.parse(text) as SyncState;
    if (state.schema === SYNC_STATE_SCHEMA && typeof state.entries === "object" && state.entries !== null) return state;
  } catch {
    // read as corrupt below
  }
  renameSync(path, `${path}.unreadable`);
  log(`${path} does not read as a sync state: moved to ${path}.unreadable, and every plugin is qualified again`);
  return EMPTY_STATE;
}

/** Whether an item is recorded from the bytes it has now: every file of its set, and every file of its recorded pin, unchanged. */
export function recordedAsIs(item: SyncItem, entry: SyncEntry | undefined): { same: boolean; files?: FileDigest[] } {
  if (entry === undefined || entry.root !== item.root) return { same: false };
  const names = [...new Set([...item.files, ...entry.files.map((f) => f.path)])];
  const now = digestFiles(item.root, names, entry.files);
  if (now === undefined) return { same: false };
  return { same: sameDigests(item.root, entry.files, now), files: now };
}

/**
 * The entry of an LV2 plugin a host now loads from another bundle than it was qualified in, when its binary is the
 * same bytes (#199): the entry with the new bundle and the new bundle's file digests, its verdicts and records kept.
 * `undefined` when the item is not that case: not LV2, no entry, the same bundle, a binary that cannot be read, or one
 * whose bytes differ from the recorded binary's (then it is measured again).
 */
export function sameBinaryElsewhere(item: SyncItem, entry: SyncEntry | undefined): SyncEntry | undefined {
  if (item.format !== "lv2" || entry === undefined || item.binary === undefined || resolve(entry.root) === resolve(item.root)) return undefined;
  const was = entry.files.find((f) => basename(iriPath(f.path)) === basename(item.binary!));
  if (was === undefined) return undefined;
  let now: FileDigest;
  try {
    now = { path: was.path, ...pinDigestsOf([item.binary])[0]!, size: 0, mtimeMs: 0, ino: 0 };
    // a whole-file digest of an ELF binary recorded before the schemes is the same bytes when it is the file's now
    if (!directly(was, now) && !(wholeKind(was, now) && wholeFileDigests([item.binary])[0] === was.sha256)) return undefined;
  } catch {
    return undefined;
  }
  const files = digestFiles(item.root, item.files);
  if (files === undefined) return undefined;
  return { ...entry, root: item.root, files };
}

// --- one item ---------------------------------------------------------------------------------------------------------

export interface SyncContext {
  readonly settings: SyncSettings;
  /** The qualification store of the run's scope: the only place a record is read or written. */
  readonly store: QualificationStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (line: string) => void;
  /** The run of `plugin-hostd --pin-files`, a stand-in in tests. */
  readonly pinFilesRun?: PinFilesRun;
  /** The isolated step, a stand-in in tests. */
  readonly isolatedRunner?: IsolatedRunner;
  /** The pool step, a stand-in in tests. */
  readonly poolRunner?: PoolRunner;
  /** The LV2 admissions (mod-host, jalv, the adapter), a stand-in in tests; absent, the installed hosts. */
  readonly admissions?: AdmissionRuns;
  /** The engine runs meanwhile ({@link MEASURED_UNDER_LOAD}): no record is put into the store. */
  readonly underLoad?: boolean;
  /** The records the store's writer refused this run, by key label: named and skipped, never the end of the run (#205). */
  readonly refusedRecords?: string[];
  /** The records carried over from `file/1` to `elf-load/1` this run, by key label, measured by nothing (store spec 3.8). */
  readonly migratedRecords?: string[];
}

/**
 * The pin of a judged run with the files plugin-hostd collects for its plugin (plugin-qualify#228): the probe's list is
 * the probe's view, and an add checks the daemon's, so a pin holds the daemon's. No pin when plugin-hostd cannot name
 * them; the plugin is then pinned on its first add (pin_mode first-use), and the log says why.
 *
 * Pre: `binary` is the record's `binary.path` in the store's form (relative to the item's root, as the pin writes it), or
 * undefined where no record names it. Post: a pin returned holds `binary` among its files whenever `binary` is given: a
 * list without it pins no code and its record is refused by the store (`binary-not-in-files`, plugin-qualify#274), so it
 * is no pin of the plugin (`qualify.pin.hostd-no-binary`), the same as a list plugin-hostd cannot name.
 */
export function withHostdFiles(
  ctx: Pick<SyncContext, "settings" | "env" | "log" | "pinFilesRun">,
  pin: PinEntry | undefined,
  binary: string | undefined,
  digest?: (paths: readonly string[]) => PinDigest[],
): PinEntry | undefined {
  if (pin === undefined || pin.integrity.files === undefined) return pin;
  const r = hostdPinFiles(pin.uri, ctx.settings.lv2Dirs, ctx.env, ctx.pinFilesRun ?? SPAWNED_PIN_FILES, ...(digest === undefined ? [] : [digest]));
  if (!r.ok) {
    ctx.log(`${pin.uri}: not pinned: ${reasonText(r.detail, localeOf(ctx.env))}`);
    return undefined;
  }
  if (binary !== undefined && !r.files.some((f) => f.path === binary)) {
    ctx.log(`${pin.uri}: not pinned: ${reasonText(noBinary(binary), localeOf(ctx.env))}`);
    return undefined;
  }
  return { ...pin, integrity: { ...pin.integrity, files: r.files } };
}

/** Why a list plugin-hostd named is no pin of the plugin: it holds no entry of the plugin's binary (#274). */
const noBinary = (binary: string): ReasonText => ({ code: TEXT_CODE.pinHostdNoBinary, args: { binary } });

/**
 * Every pin of the state with the files plugin-hostd collects for its plugin now, measured again by nothing
 * (plugin-qualify#239). A pin written before plugin-qualify 0.17.3 holds the probe's view of an LV2 (binary, plugin
 * TTL, manifest) and not the preset files plugin-hostd 0.15.0 also checks, so its add answers -509 until the plugin
 * is qualified again: hours on a device with hundreds. The new list replaces the old one when no file both lists
 * hold changed its hash, so the verdict stands for the same bytes; a changed file is the sync's to measure again,
 * and that pin is left as it is. A plugin plugin-hostd cannot name the files of keeps its pin.
 */
export function refreshPins(ctx: SyncContext, state: SyncState): { state: SyncState; refreshed: string[]; waiting: string[] } {
  const refreshed: string[] = [];
  // the keys of the entries whose pin holds other bytes than plugin-hostd now names: the run this refresh opens measures them
  const waiting = new Set<string>();
  const entries: Record<string, SyncEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    const plugins = entry.plugins.map((plugin) => {
      const pin = plugin.pin;
      if (pin === undefined || pin.integrity.files === undefined) return plugin;
      const r = hostdPinFiles(pin.uri, ctx.settings.lv2Dirs, ctx.env, ...(ctx.pinFilesRun === undefined ? [] : [ctx.pinFilesRun]));
      if (!r.ok) {
        ctx.log(`${pin.uri}: pin files not refreshed: ${reasonText(r.detail, localeOf(ctx.env))}`);
        return plugin;
      }
      const old = new Map(pin.integrity.files.map((f) => [f.path, f.sha256]));
      const oldFiles = new Map(pin.integrity.files.map((f) => [f.path, f]));
      const changed = r.files.filter((f) => old.has(f.path) && old.get(f.path) !== f.sha256).map((f) => f.path);
      const same = r.files.length === old.size && r.files.every((f) => old.get(f.path) === f.sha256);
      if (same) return plugin;
      if (changed.length > 0) {
        ctx.log(`${pin.uri}: ${changed.join(", ")} changed since it was qualified; its pin waits for the sync`);
        // a pin of whole files' digests (file/1, or none stated) against an ELF file's elf-load/1 digest is the same bytes when the
        // whole file is the pin's: the sync carries that over without a measurement (#224), it is no pin waiting to be measured
        const moved = changed.filter((path) => {
          const was = oldFiles.get(path)!;
          const now = r.files.find((f) => f.path === path)!;
          return !(wholeKind(was as FileDigest, now as FileDigest) && wholeFileDigests([pinFileOf(r.root, path)])[0] === was.sha256);
        });
        if (moved.length > 0) waiting.add(key);
        return plugin;
      }
      const added = r.files.filter((f) => !old.has(f.path)).map((f) => f.path);
      const gone = [...old.keys()].filter((path) => !r.files.some((f) => f.path === path));
      // a list that drops the plugin's binary is no pin of it (#274): the old pin stands; the record is read only then
      const binary = gone.length === 0 || plugin.record === undefined ? undefined : ctx.store.record(plugin.record)?.binary.path;
      if (binary !== undefined && gone.includes(binary)) {
        ctx.log(`${pin.uri}: pin files not refreshed: ${reasonText(noBinary(binary), localeOf(ctx.env))}`);
        return plugin;
      }
      ctx.log(`${pin.uri}: pin files refreshed${added.length ? `, ${added.join(", ")} added` : ""}${gone.length ? `, ${gone.join(", ")} gone` : ""}`);
      refreshed.push(pin.uri);
      return { ...plugin, pin: { ...pin, integrity: { ...pin.integrity, files: r.files } } };
    });
    entries[key] = refreshed.length === 0 ? entry : { ...entry, plugins };
  }
  return { state: refreshed.length === 0 ? state : { schema: SYNC_STATE_SCHEMA, entries }, refreshed, waiting: [...waiting] };
}

/** A judged run's outcome for the host: qualified, refused, or why it was not measured. */
function outcomeOf(judgment: Judgment, host: string): { outcome: SyncOutcome; code?: string } {
  const v = judgment.hosts.find((h) => h.verdict.host === host)?.verdict;
  if (v === undefined) return { outcome: "unmeasured", code: SYNC_CODE.notMeasured };
  const code = v.deciding;
  if (!v.measured) return { outcome: code === probeOutcome("probeCrashed") ? "crashed" : code === probeOutcome("probeTimeout") ? "hung" : "unmeasured", ...(code === undefined ? {} : { code }) };
  if (v.rating === "suitable" || v.rating === "conditional") return { outcome: "qualified", ...(code === undefined ? {} : { code }) };
  return { outcome: v.rating === "unsuitable" ? "refused" : "unmeasured", ...(code === undefined ? {} : { code }) };
}

/** The directories the sync scanned, as the plugin-hostd a step starts reads them: with neither variable set it searches
 * only its own defaults, and every plugin of `lv2_extra` or of a directory the settings add is refused at add. */
export const hostdSearchEnv = (settings: Pick<SyncSettings, "lv2Dirs" | "clapDirs">): Record<string, string> => ({
  LV2_PATH: settings.lv2Dirs.join(":"),
  CLAP_PATH: settings.clapDirs.join(":"),
});

/** The step's environment: the sync's directories, and each of its commands has the sync's budget. */
export const isolatedEnv = (ctx: Pick<SyncContext, "env" | "settings">): Readonly<Record<string, string | undefined>> => ({
  ...ctx.env,
  ...hostdSearchEnv(ctx.settings),
  [ADMIT_STEP_MS_ENV]: String(ctx.settings.budgetS * 1000),
});

/**
 * The probe's own list of files, each stating the scheme of its digest. The probe output names none (its schema holds none), and
 * a digest of an ELF file is plugin-db's `elf-load/1` there as everywhere: the scheme is `pin_digest`'s for the same file on this
 * machine, stated only where that digest is the probe's (the same bytes); a file not found or digested otherwise is left as it was.
 */
function schemed<F extends { readonly path: string; readonly sha256: string; readonly scheme?: string }>(item: SyncItem, files: readonly F[]): F[] {
  try {
    const digests = pinDigestsOf(files.map((f) => pinFileOf(item.root, f.path)));
    return files.map((f, i) => (f.scheme !== undefined || digests[i]!.sha256 !== f.sha256 ? f : { ...f, scheme: digests[i]!.scheme }));
  } catch {
    return [...files];
  }
}

/**
 * The record a judged run puts into the store: its list is the files of the pin as plugin-hostd names them (the store
 * spec's section 3.7), the probe's own (`own`) when there is no pin; its binary in the store's form, its run.
 */
export function recordToPut(record: QualificationRecord, pin: PinEntry | undefined, own: QualificationRecord["binary"]["files"], run: QualificationRecord["run"]): QualificationRecord {
  return storedForm({ ...record, binary: { ...record.binary, files: pin?.integrity.files ?? own }, run });
}

/** Each judged run of a pass as the plugins it qualified: the record written, the pin taken, the outcome. */
function judgedPlugins(ctx: SyncContext, item: SyncItem, runs: readonly { bytes: Buffer; judgment: Judgment; stderr?: readonly Buffer[] }[], describeProblem?: string, slowLoad?: RunStep): SyncPlugin[] {
  const host = ctx.settings.hostProfile.id;
  const entries = runs.map(({ bytes, judgment }) => {
    // the probe output is evidence the record names (its name, SHA-256 and size); no copy of it is kept beside the store
    const record = buildQualificationRecord(judgment, { file: probeCopyFileName(judgment.output), sha256: sha256Hex(bytes), bytes: bytes.length }, QUICK_NOT_MEASURED);
    const key: ShadowKey = { sha256: record.binary.sha256, format: record.plugin.format, uri: record.plugin.id, offer: judgment.output.offer.id, hostClass: ctx.settings.hostClass };
    const steps = baseSteps(record, describeProblem);
    // the slow-load run happened: the record says so, and a record of every cell timed out that lacks it is a judge's of before the run
    if (slowLoad !== undefined) steps.push(slowLoad);
    let pin = withHostdFiles(ctx, judgmentPinEntries(judgment, host)[0], record.binary.path);
    let { outcome, code } = outcomeOf(judgment, host);
    if (owesIsolated(record)) {
      // in this same pass: a record's verdict=isolated is a run seen alone, never a rating alone
      const uri = pin?.uri ?? judgment.output.plugin.id;
      const runner = ctx.isolatedRunner ?? spawnedIsolatedRunner();
      const step = judgeIsolatedRun(runner(uri, isolatedCell(record, host), isolatedEnv(ctx)));
      steps.push(step);
      pin = pinAfterStep(pin, step);
      // a crash or a hang in the probe stays what it was unless the step saw the plugin run: only a rating waited on the step
      if (step.result === ISOLATED_RESULT.refused) {
        if (outcome === "qualified") {
          outcome = "refused";
          code = step.code;
        }
      } else if (step.result === ISOLATED_RESULT.notRun) {
        if (outcome === "qualified") {
          outcome = "unmeasured";
          code = step.code;
        }
      } else if (outcome !== "qualified") {
        outcome = "qualified";
        code = undefined;
      }
    }
    // the pool is for a CLAP plugin that runs: the thread pool is granted by measuring it, here and nowhere else
    if (judgment.output.plugin.format === "clap" && pin !== undefined && pin.verdict !== "refused" && outcome === "qualified") {
      const runner = ctx.poolRunner ?? spawnedPoolRunner();
      const step = judgePoolRun(runner(pin.uri, isolatedCell(record, host), poolEnv({ ...ctx.env, ...hostdSearchEnv(ctx.settings) }, ctx.settings.budgetS)));
      steps.push(step);
      pin = pinAfterPool(pin, step);
    }
    // figures measured under load are no quiet machine's: the store holds none of them (the planner's cost is unknown)
    const refusal = ctx.underLoad === true ? undefined : putRecord(ctx, key, recordToPut(record, pin, schemed(item, record.binary.files), { id: judgment.output.run.id, steps }));
    const judgedHere = judgment.hosts.some((h) => h.verdict.host === host);
    // a record the writer refused is in no store: nothing qualifies the plugin and no pin is taken from it, so it is left
    // unmeasured by the machine and measured again by the next run, never skipped as qualified (#258)
    if (refusal !== undefined) return { plugin: { uri: pin?.uri ?? judgment.output.plugin.id, outcome: "unmeasured" as const, code: SYNC_CODE.notMeasured, detail: refusal }, judgedHere };
    const plugin: SyncPlugin = { uri: pin?.uri ?? judgment.output.plugin.id, outcome, ...(code === undefined ? {} : { code }), ...(pin === undefined ? {} : { pin }), ...(ctx.underLoad === true ? {} : { record: key }) };
    return { plugin, judgedHere };
  });
  // The pass also judges the console's other tier, which writes its own record; that run is no second plugin of this
  // sweep, so only the runs that judged this host count, and a plugin none of them judged is counted once.
  const here = entries.filter((e) => e.judgedHere).map((e) => e.plugin);
  return here.length > 0 || entries.length === 0 ? here : [entries[0]!.plugin];
}

/** One pass of the probe runner over the target; `wallS` and `cellsPerPluginBudget` are the settings' unless a run names its own. */
function runPass(ctx: SyncContext, target: Parameters<typeof qualifyTargets>[0][number], env: Readonly<Record<string, string | undefined>>, own: { readonly wallS?: number; readonly cellsPerPluginBudget?: number } = {}) {
  const s = ctx.settings;
  return qualifyTargets([target], {
    rates: QUALIFY_RATES,
    quanta: QUALIFY_QUANTA,
    grid: s.grid,
    cellsPerPluginBudget: own.cellsPerPluginBudget ?? s.cellsPerPluginBudget,
    ...(s.memory === undefined ? {} : { memory: s.memory }),
    profiles: [s.hostProfile],
    wallS: own.wallS ?? s.budgetS,
    env,
    // mod-host and jalv are admitted on the device's LV2 directories, not on the one-bundle world the probe measures in
    admissionLv2Path: s.lv2Dirs,
    ...(ctx.admissions === undefined ? {} : { admissions: ctx.admissions }),
  });
}

/**
 * How many times the budget a plugin that timed out loading gets, once, to tell a slow load from a hang. On a Raspberry Pi 5 a
 * soundfont instrument (FluidPlug's 25), a plugin planning its FFTs (ZamVerb, mbeq, pitchScaleHQ, gx_detune), a sampler of many
 * voices (LSP multisampler x24, x48) or Pianoteq ran out of the 60 s budget before the child ever instantiated the plugin
 * (2026-12-02: 38 of 1 425 plugins recorded `probe.timeout` at the `lifecycle` step with no `instantiate` step), and a budget
 * sized for a sweep's cell is not the measure of a load.
 */
export const SLOW_LOAD_FACTOR = 4;

/** The step the child reports once the plugin is instantiated; a timeout before it is a load that never ended. */
const INSTANTIATE_STEP = "instantiate";

/**
 * Whether a pass saw the plugin only loading: every cell of every run timed out, no run reached its `instantiate` step and no
 * run's child made an instance (`instantiated`, its mark: the runner writes `instantiate` from the child's last line, which a
 * child killed at the deadline never prints, so a plugin that hangs in process() after it was made has no `instantiate` step
 * either; plugin-qualify#245). A pass with no run (a failure before the runner) is not that; nor is a timeout of a plugin that
 * did instantiate, which is the plugin's.
 */
export function timedOutLoading(runs: readonly { readonly judgment: Pick<Judgment, "output">; readonly instantiated?: boolean }[]): boolean {
  if (runs.length === 0) return false;
  const timeout = probeOutcome("probeTimeout");
  return runs.every(
    ({ judgment: { output }, instantiated }) =>
      instantiated !== true && output.grid.length > 0 && output.grid.every((c) => c.outcome === timeout) && !output.steps.some((s) => s.step === INSTANTIATE_STEP),
  );
}

/**
 * The pass of a target, with the slow-load run (2026-12-02): a plugin that timed out before instantiating under the budget is run
 * once more, its first cell alone, under {@link SLOW_LOAD_FACTOR} times the budget. One that instantiates then is measured whole
 * under that longer clock, and its record says so (`limits`); one that times out again is a hang, and the first pass is what is
 * recorded. A hang costs the sweep one longer run beyond its cells, never a longer run per cell.
 */
function measuredPass(ctx: SyncContext, uri: string, target: Parameters<typeof qualifyTargets>[0][number], env: Readonly<Record<string, string | undefined>>): { readonly pass: ReturnType<typeof runPass>; readonly slowLoad?: RunStep } {
  const first = runPass(ctx, target, env);
  if (!timedOutLoading(first.runs)) return { pass: first };
  const budget = ctx.settings.budgetS;
  const longer = budget * SLOW_LOAD_FACTOR;
  ctx.log(`${uri}: timed out under ${String(budget)} s before instantiating: a slow load or a hang; one cell once more under ${String(longer)} s tells them apart`);
  const oneCell = runPass(ctx, target, env, { wallS: longer, cellsPerPluginBudget: 1 });
  if (oneCell.runs.length === 0 || timedOutLoading(oneCell.runs)) {
    ctx.log(`${uri}: timed out under ${String(longer)} s too; recorded as the run under ${String(budget)} s`);
    return { pass: first, slowLoad: { step: RUN_STEP.slowLoad, result: SLOW_LOAD_RESULT.timedOut, detail: `timed out before instantiating under ${String(budget)} s and under ${String(longer)} s` } };
  }
  ctx.log(`${uri}: instantiated under ${String(longer)} s: a slow load; measured whole under that clock`);
  return { pass: runPass(ctx, target, env, { wallS: longer }), slowLoad: { step: RUN_STEP.slowLoad, result: SLOW_LOAD_RESULT.instantiated, detail: `timed out before instantiating under ${String(budget)} s; measured under ${String(longer)} s` } };
}

/**
 * The descriptors of a scanned `.clap`, one plugin to a run so that each has the budget to itself and a plugin that
 * hangs costs only its own descriptor. Each is plugin-hostd's describe of the plugin (`plugin-hostd-probe describe
 * clap:<path>#<id>`, the one describe: what the plugin declares of each parameter, its symbol, unit and meaning, which
 * clap-qualify's scan does not see), held to the schema and written by the one descriptor writer (`descriptors.py
 * described`). A plugin describe does not answer for gets no descriptor and its outcome says why: a descriptor of the
 * scan alone would name no unit, so no panel role and no curve term could be bound from it, and plugin-hostd would
 * take it in place of the describe its own add-time scan writes. What failed is returned by plugin id; the run goes on.
 */
function writeClapDescriptors(ctx: SyncContext, scan: string): Map<string, string> {
  const failed = new Map<string, string>();
  let doc: { files?: { path?: string; sha256?: string; plugins?: { id?: string }[] }[] };
  try {
    doc = JSON.parse(scan);
  } catch (e) {
    ctx.log(`descriptors of a .clap not written (the scan is not JSON): ${(e as Error).message}`);
    return failed;
  }
  const spawnOptions = { encoding: "utf8" as const, timeout: ctx.settings.budgetS * 1000, killSignal: "SIGKILL" as const, maxBuffer: 64 << 20 };
  for (const file of doc.files ?? []) {
    for (const p of file.plugins ?? []) {
      const id = p.id ?? "";
      const target = `clap:${file.path ?? ""}#${id}`;
      const d = spawnSync(probeRunnerTool(ctx.env), ["describe", target], { ...spawnOptions, env: { ...ctx.env } });
      if (d.error !== undefined || d.status !== 0 || d.stdout.trim() === "") {
        const problem = `descriptor not written (plugin-hostd-probe describe ${target} ${d.error?.message ?? `exit ${String(d.status)}`}): ${(d.stderr ?? "").trim()}`;
        failed.set(id, problem);
        ctx.log(`${id}: ${problem}`);
        continue;
      }
      const r = spawnSync("python3", [join(toolsDir(), "descriptors.py"), "described", "--sha256", file.sha256 ?? "", "--descriptor-dir", ctx.settings.descriptorDir], {
        ...spawnOptions,
        input: d.stdout,
        env: { ...ctx.env },
      });
      if (r.status === 0) continue;
      const problem = `descriptor not written (${r.error?.message ?? `exit ${String(r.status)}`}): ${(r.stderr ?? "").trim()}`;
      failed.set(id, problem);
      ctx.log(`${id}: ${problem}`);
    }
  }
  return failed;
}

function qualifyClap(ctx: SyncContext, item: SyncItem): SyncPlugin[] {
  const file = join(item.root, item.files[0]!);
  const fileUri = `clap:${file}`;
  let tool: string;
  try {
    tool = clapQualifyTools(ctx.env, existsSync).tool;
  } catch (e) {
    return [{ uri: fileUri, outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: (e as Error).message }];
  }
  // the scanner lists the plugins of the file in a child of its own, and says how that child ended
  const r = spawnSync(tool, ["--json", file], { encoding: "utf8", timeout: Math.max(ctx.settings.budgetS, 35) * 1000, killSignal: "SIGKILL", maxBuffer: 64 << 20, env: withRunHome(process.env) });
  let scanned;
  try {
    if (r.error !== undefined) throw r.error;
    scanned = parseClapScan(r.stdout).files.find((f) => resolve(f.path) === file);
    if (scanned === undefined) throw new Error("the scan holds no entry for the file");
  } catch (e) {
    const hung = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    return [{ uri: fileUri, outcome: hung ? "hung" : "unmeasured", code: hung ? SYNC_CODE.scanHung : SYNC_CODE.notMeasured, detail: (e as Error).message }];
  }
  if ("error" in scanned) {
    const hung = /timed out/.test(scanned.error);
    return [{ uri: fileUri, outcome: hung ? "hung" : "crashed", code: hung ? SYNC_CODE.scanHung : SYNC_CODE.scanCrashed, detail: scanned.error }];
  }
  const descriptorFailed = writeClapDescriptors(ctx, r.stdout);
  const out: SyncPlugin[] = [];
  for (const p of scanned.plugins) {
    const uri = `${fileUri}#${p.id}`;
    if ("error" in p) {
      out.push({ uri, outcome: "unmeasured", code: SYNC_CODE.scanRefused, detail: p.error });
      continue;
    }
    const { pass, slowLoad } = measuredPass(ctx, uri, { format: "clap", uri: clapUri(p.id), bundle: item.root, binary: item.files[0]!, binaryPath: file }, ctx.env);
    for (const f of pass.failures) out.push({ uri, outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: f.problem });
    const problem = descriptorFailed.get(p.id);
    out.push(...judgedPlugins(ctx, item, pass.runs, problem, slowLoad).map((j) => (problem === undefined ? j : { ...j, descriptorProblem: problem })));
  }
  return out;
}

/** An LV2 plugin, measured in a world of its own bundle only, as plugin-hostd runs a pinned LV2 plugin. */
function qualifyLv2(ctx: SyncContext, item: SyncItem): SyncPlugin[] {
  return lv2World(item.root, (world) => {
    const { pass, slowLoad } = measuredPass(ctx, item.uri!, { format: "lv2", uri: item.uri!, bundle: item.root }, { ...ctx.env, LV2_PATH: world });
    return [...pass.failures.map((f): SyncPlugin => ({ uri: item.uri!, outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: f.problem })), ...judgedPlugins(ctx, item, pass.runs, undefined, slowLoad)];
  });
}

/** One item qualified, whatever happens to it: an error of the sync's own while measuring it is its outcome, not the run's end. */
export function qualifyItem(ctx: SyncContext, item: SyncItem, files: readonly FileDigest[]): SyncEntry {
  const started = Date.now();
  let plugins: SyncPlugin[];
  try {
    plugins = item.format === "clap" ? qualifyClap(ctx, item) : qualifyLv2(ctx, item);
  } catch (e) {
    plugins = [{ uri: item.uri ?? item.key, outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: (e as Error).message }];
  }
  if (plugins.length === 0) plugins = [{ uri: item.uri ?? item.key, outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: { code: TEXT_CODE.syncNoPluginListed } }];
  // the pin's own files join the set, so a file the manifest reader missed still makes a change seen
  const pinned = plugins.flatMap((p) => p.pin?.integrity.files?.map((f) => f.path) ?? []);
  const all = digestFiles(item.root, [...item.files, ...pinned], files) ?? [...files];
  return { format: item.format, root: item.root, files: all, plugins, qualifiedAt: new Date(started).toISOString(), seconds: (Date.now() - started) / 1000 };
}

/**
 * The isolated steps the records of a state still owe, each extending its record's run. A plugin's pin follows its step, and
 * a step that could not run stays owed: the next pass tries it again.
 */
export function isolatedPass(ctx: SyncContext, state: SyncState): { readonly state: SyncState; readonly isolated: number; readonly refused: number; readonly notRun: number; readonly repinned: number } {
  const count = { isolated: 0, refused: 0, notRun: 0, repinned: 0 };
  const runner = ctx.isolatedRunner ?? spawnedIsolatedRunner();
  const host = ctx.settings.hostProfile.id;
  const entries: Record<string, SyncEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    entries[key] = {
      ...entry,
      plugins: entry.plugins.map((p) => {
        if (p.record === undefined) return p;
        const record = ctx.store.record(p.record);
        if (record === undefined) {
          ctx.log(`${p.uri}: its record is not in the store; no isolated step`);
          return p;
        }
        const done = completeIsolated(ctx.store, p.record, record, p.pin?.uri ?? record.plugin.id, isolatedCell(record, host), runner, isolatedEnv(ctx));
        if (done === undefined) {
          // a plugin the isolated step already decided but the state holds no pin for: the record keeps the bytes and the
          // step, and the pin follows them (hostd names the files, as at every other pin)
          if (p.pin !== undefined) return p;
          const rebuilt = withHostdFiles(ctx, pinFromRecordWithPool(record, entry.root), record.binary.path);
          if (rebuilt === undefined) return p;
          count.repinned++;
          ctx.log(`${p.uri}: pinned again from its record (isolated step ${rebuilt.verdict ?? "undecided"})`);
          const { code: _c, ...rest } = p;
          return rest.outcome === "qualified" && rebuilt.verdict === "refused" ? { ...rest, outcome: "refused" as const, pin: rebuilt } : { ...rest, pin: rebuilt };
        }
        ctx.log(`${p.uri}: isolated step ${done.step.result}${done.step.code === undefined ? "" : ` (${done.step.code})`}`);
        // a plugin the state holds no pin for is pinned from the record the step now completes: the bytes it names and the word
        // the step earned (plugin-qualify#316: 38 plugins read hosting.memory.unmeasured and had none)
        const pin = p.pin !== undefined ? pinAfterStep(p.pin, done.step) : withHostdFiles(ctx, pinFromRecordWithPool(done.record, entry.root), done.record.binary.path);
        const { pin: _pin, code: _code, ...rest } = p;
        if (done.step.result === ISOLATED_RESULT.isolated) {
          count.isolated++;
          return { ...rest, outcome: "qualified" as const, ...(pin === undefined ? {} : { pin }) };
        }
        if (done.step.result === ISOLATED_RESULT.refused) count.refused++;
        else count.notRun++;
        return { ...rest, outcome: done.step.result === ISOLATED_RESULT.refused ? ("refused" as const) : ("unmeasured" as const), ...(done.step.code === undefined ? {} : { code: done.step.code }), ...(pin === undefined ? {} : { pin }) };
      }),
    };
  }
  return { ...count, state: count.isolated + count.refused + count.notRun + count.repinned === 0 ? state : { ...state, entries } };
}

/**
 * The pool steps the CLAP records of a state still owe, each extending its record's run. A plugin's pin takes the pool word
 * of its step (`cores`, or `off` for a plugin that was measured and gains nothing) and none for a plugin that does not ask
 * for the pool. A step that could not run stays owed: the next pass tries it again.
 */
export function poolPass(ctx: SyncContext, state: SyncState): { readonly state: SyncState; readonly cores: number; readonly off: number; readonly notAsked: number; readonly notRun: number } {
  const count = { cores: 0, off: 0, notAsked: 0, notRun: 0 };
  const runner = ctx.poolRunner ?? spawnedPoolRunner();
  const host = ctx.settings.hostProfile.id;
  const entries: Record<string, SyncEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    entries[key] = {
      ...entry,
      plugins: entry.plugins.map((p) => {
        if (p.record === undefined || p.pin === undefined || p.pin.verdict === "refused") return p;
        const record = ctx.store.record(p.record);
        if (record === undefined) {
          ctx.log(`${p.uri}: its record is not in the store; no pool step`);
          return p;
        }
        const done = completePool(ctx.store, p.record, record, p.pin.uri, isolatedCell(record, host), runner, poolEnv({ ...ctx.env, ...hostdSearchEnv(ctx.settings) }, ctx.settings.budgetS));
        if (done === undefined) return p;
        ctx.log(`${p.uri}: pool step ${done.step.result}${done.step.code === undefined ? "" : ` (${done.step.code})`}`);
        if (done.step.result === POOL_RESULT.cores) count.cores++;
        else if (done.step.result === POOL_RESULT.off) count.off++;
        else if (done.step.result === POOL_RESULT.notAsked) count.notAsked++;
        else count.notRun++;
        return { ...p, pin: pinAfterPool(p.pin, done.step)! };
      }),
    };
  }
  return { ...count, state: count.cores + count.off + count.notAsked + count.notRun === 0 ? state : { ...state, entries } };
}

// --- the stored records ----------------------------------------------------------------------------------------------

/**
 * The cells a sync runs at, which a stored record must hold to apply (#317): the grid's own cells when it names them
 * (`grid 48000/512`), else the cells the host profile judges cost and memory at.
 */
export function syncCells(settings: Pick<SyncSettings, "grid" | "hostProfile">): GridCell[] {
  return settings.grid.kind === "cells" ? [...settings.grid.cells] : hostCells(settings.hostProfile);
}

/**
 * The item's entry taken from the store's records, or `undefined` when it is to be measured: no record finds it, or the
 * ones that do were not taken, each reason said. The match is the pin (`pin-match.ts`): the key and the exact set of the
 * item's files. Of a key, the record taken is the one the store says answers the machine's cell (the first cell the
 * sync runs at), whole: `QualificationStore.recordAt`, the store's claim. Two sets of the base may hold a key at one
 * cell; which one answers is the store's rule (the reference tier, then the set measured later), read here and never
 * decided here (#152). That record must hold every cell the sync runs at, as any record taken must (#317). Its
 * descriptors are written as a measured item's are: a `.clap` is scanned for them (the scan lists the plugins and
 * measures nothing), an LV2 plugin joins the run's descriptor pass.
 */
/** The reasons a plugin is measured rather than taken from the records (the re-qualify queue, #204). */
export const REQUALIFY_REASONS = ["no-record", "cell-unmeasured", "host-unmeasured", "rules-newer", "unmeasured-at-source", "unmeasured-here", "file-unreadable"] as const;
export type RequalifyReason = (typeof REQUALIFY_REASONS)[number];

type StoredTaken = {
  key: ShadowKey;
  whole: StoredRecord;
  record: QualificationRecord;
  result: StoredResult;
  /**
   * The words of the `file/1` entries of ELF files this record matched through (the installed bytes are the measured ones): `whole`,
   * through the whole-file digest; `stated`, holding the installed file's elf-load/1 digest already (a row put by plugin-qualify
   * 0.23.2 to 0.23.4, filed as `file/1`), with the pin list now.
   */
  carry?: { readonly whole: readonly string[]; readonly stated: readonly string[]; readonly now: readonly PinNow[] };
};

/**
 * What the store's records decide for the item, writing nothing: the records taken, or the reason it is measured here.
 * Each reason is said on `ctx.log` as the sync says it. {@link takeStored} applies a decision; the queue reads one.
 */
function storedDecision(ctx: SyncContext, item: SyncItem): { readonly taken: readonly StoredTaken[] } | { readonly reason: RequalifyReason; readonly detail: string } {
  const host = ctx.settings.hostProfile.id;
  const noRecord = { reason: "no-record", detail: `no record of these bytes for the class ${ctx.settings.hostClass ?? "(none)"}` } as const;
  const results = ctx.store.results({ format: item.format, hostClass: ctx.settings.hostClass, ...(item.format === "clap" ? { binaryPath: item.files[0]! } : { uri: item.uri! }) });
  if (results.length === 0) return noRecord;
  // the set compared is plugin-hostd's pin list for the item, as withHostdFiles takes it (the store spec's section 3.7), not the sync's own discovery
  const named = hostdPinFiles(item.format === "clap" ? pinKeyOf({ format: "clap", id: results[0]!.uri }, join(item.root, item.files[0]!)) : item.uri!, ctx.settings.lv2Dirs, ctx.env, ...(ctx.pinFilesRun === undefined ? [] : [ctx.pinFilesRun]));
  const root = named.ok ? named.root : undefined;
  const match = matchStored(results, item, host, named.ok ? named.files : undefined, syncCells(ctx.settings), root === undefined ? undefined : (words) => wholeDigestsUnder(root, words));
  if (match.status === "none") return noRecord;
  for (const line of match.lines) ctx.log(line);
  if (match.status === "ignored") {
    const detail = match.lines.join("; ");
    return match.why === "bytes" ? { reason: "no-record", detail } : match.why === "cell" ? { reason: "cell-unmeasured", detail } : match.why === "host" ? { reason: "host-unmeasured", detail } : { reason: "unmeasured-at-source", detail };
  }
  // The records were judged by the plugin-qualify that measured them. Their figures are carried across and judged again
  // under today's rules from their rows, as an upgrade's are (`--rejudge`): a verdict of an older judge is never taken as
  // it stands. A record today's judge cannot decide for this host is measured here.
  const by = rejudgeToolName();
  const at = new Date().toISOString();
  const cells = syncCells(ctx.settings);
  const machineCell = cells[0]!;
  const taken: StoredTaken[] = [];
  const said = (reason: RequalifyReason, line: string) => {
    ctx.log(line);
    return { reason, detail: line };
  };
  for (const key of match.keys) {
    const label = keyLabel(key);
    const whole = ctx.store.recordAt(key, machineCell);
    if (whole === undefined) return said("cell-unmeasured", `stored: ${label}: no record of it answers ${cellKey(machineCell)}; measured here`);
    const held = new Set(recordCells(whole.record).map(cellKey));
    if (!cells.every((c) => held.has(cellKey(c)))) return said("cell-unmeasured", `stored: ${label}: set ${whole.set ?? whole.layer} claims ${cellKey(machineCell)}, measured at ${[...held].join(", ")} only; measured here`);
    const missing = missingSteps(whole.record);
    if (missing.length > 0) return said("rules-newer", `stored: ${label}: its record lacks the step${missing.length === 1 ? "" : "s"} ${missing.join(", ")}; measured here`);
    if (latencyNeverTaken(whole.record)) return said("rules-newer", `stored: ${label}: its record never took the latency figure (a probe from before that pass); measured here`);
    let record: QualificationRecord;
    try {
      record = rejudgeFromRows(whole, { host, by, at }).record;
    } catch (e) {
      return said("rules-newer", `stored: ${label}: ${(e as Error).message}; measured here`);
    }
    const v = record.verdicts.find((x) => x.host === host);
    if (v !== undefined && outcomeOfVerdict(v) === "unmeasured") return said("rules-newer", `stored: ${label}: judged again, ${v.deciding ?? "unknown"} for ${host}; measured here`);
    const words = match.viaWhole.get(keyId(key));
    const mislabelled = match.stated.get(keyId(key));
    taken.push({ key, whole, record, result: results.find((r) => keyId(shadowKeyOf(r)) === keyId(key))!, ...((words === undefined && mislabelled === undefined) || !named.ok ? {} : { carry: { whole: words ?? [], stated: mislabelled ?? [], now: named.files } }) });
  }
  // a record that is also stored as its own carried-over `elf-load/1` form (an earlier run) is that one: the old row is kept and applies nothing
  const carried = (t: StoredTaken): string | undefined => (t.carry === undefined ? undefined : migratedRecord(t.record, [...t.carry.whole, ...t.carry.stated], t.carry.now)?.sha256);
  return { taken: taken.filter((t) => { const m = carried(t); return m === undefined || !taken.some((o) => o !== t && o.key.sha256 === m && o.key.format === t.key.format && o.key.uri === t.key.uri && o.key.offer === t.key.offer && o.key.hostClass === t.key.hostClass); }) };
}

type StoredDecision = ReturnType<typeof storedDecision>;

/** Whether a decision carries a record over from `file/1` to `elf-load/1` ({@link takeStored} puts it under the binary's new key). */
const carriesOver = (decision: StoredDecision): boolean => "taken" in decision && decision.taken.some((t) => t.carry !== undefined && migratedRecord(t.record, [...t.carry.whole, ...t.carry.stated], t.carry.now) !== undefined);

/**
 * What an entry recorded as it is owes when its record still states `file/1` for a file that is ELF now (#224, store spec 3.8):
 * `undefined` when nothing (no such file, or none of its files is ELF now); the store's decision when a record of the installed
 * bytes stands (carried over to `elf-load/1`, or already of it: {@link takeStored} applies it and the state follows, nothing is
 * measured); else the reason it is measured, by name, as the queue says it (#204). plugin-hostd matches an ELF file by `elf-load/1`
 * only, so a `file/1` record of other bytes, one the source left unmeasured, or none for this class answers for nothing on the
 * machine (2026-12-02: 118 of a Raspberry Pi 5's 1 425 plugins, 78 of other bytes, 26 unmeasured at the source, 12 of no record,
 * skipped as recorded while plugin-db found no record of them): such a plugin is measured as a changed one is, and queued as one.
 * The files are digested again, not from the state's stat cache, which would hand back the whole-file digests it holds.
 */
export function migrationOwed(ctx: SyncContext, item: SyncItem, entry: SyncEntry): { readonly files: FileDigest[]; readonly decision: StoredDecision } | { readonly files: FileDigest[]; readonly reason: RequalifyReason; readonly detail: string } | undefined {
  if (!migrationMayBeOwed(item.root, entry)) return undefined;
  const files = digestFiles(item.root, [...new Set([...item.files, ...entry.files.map((f) => f.path)])]);
  if (files === undefined || !files.some((f) => f.scheme === FILE_SCHEME_ELF_LOAD)) return undefined;
  const decision = storedDecision(ctx, item);
  if ("taken" in decision) return { files, decision };
  return { files, reason: decision.reason, detail: decision.detail };
}

/**
 * The item's entry taken from the store's records, or `undefined` when it is to be measured: no record finds it, or the
 * ones that do were not taken, each reason said ({@link storedDecision}, or `decided` when the caller read it). The match is
 * the pin (`pin-match.ts`): the key and the exact set of the item's files. Of a key, the record taken is the one the store
 * says answers the machine's cell (the first cell the sync runs at), whole: `QualificationStore.recordAt`, the store's claim.
 * Two sets of the base may hold a key at one cell; which one answers is the store's rule (the reference tier, then the set
 * measured later), read here and never decided here (#152). That record must hold every cell the sync runs at, as any record
 * taken must (#317). Its descriptors are written as a measured item's are: a `.clap` is scanned for them (the scan lists the
 * plugins and measures nothing), an LV2 plugin joins the run's descriptor pass.
 */
function takeStored(ctx: SyncContext, item: SyncItem, files: readonly FileDigest[], decided?: StoredDecision): SyncEntry | undefined {
  const started = Date.now();
  const host = ctx.settings.hostProfile.id;
  const decision = decided ?? storedDecision(ctx, item);
  if (!("taken" in decision)) return undefined;
  const taken = decision.taken;
  const plugins: SyncPlugin[] = [];
  for (const entry of taken) {
    let { key, record, result } = entry;
    const { whole } = entry;
    // a record whose `file/1` entries of ELF files are the installed files' whole-file digests was measured on these very
    // bytes: it is carried over as `elf-load/1`, under the key of the binary's new digest, and measured by nothing. The old
    // row stays (store spec 3.8: migrate, keep old). A record the writer refuses leaves the old one standing, as below.
    const carried = entry.carry === undefined ? undefined : migratedRecord(record, [...entry.carry.whole, ...entry.carry.stated], entry.carry.now);
    if (carried !== undefined) {
      const newKey = { ...key, sha256: carried.sha256 };
      if (putRecord(ctx, newKey, carried.record) === undefined) {
        ctx.log(
          entry.carry!.whole.length > 0
            ? `stored: ${storedUri(item, result)}: its file/1 digests are the installed files'; recorded as elf-load/1, not measured`
            : `stored: ${storedUri(item, result)}: its digests are the installed files' elf-load/1 ones, stated file/1; recorded as elf-load/1, not measured`,
        );
        ctx.migratedRecords?.push(keyLabel(newKey));
        key = newKey;
        record = carried.record;
        result = { ...result, sha256: carried.sha256, files: carried.record.binary.files.map((f) => ({ path: f.path, sha256: f.sha256, scheme: fileSchemeOf(f) })) };
      }
    }
    // a record already in this scope's layer stands; one of the base is carried into the layer, judged again. A record
    // the writer refuses is named and skipped: the base still holds it, so its pin is the base record's (#205)
    else if (whole.layer === "base" || JSON.stringify(whole.record) !== JSON.stringify(record)) putRecord(ctx, key, record);
    const v = record.verdicts.find((x) => x.host === host);
    if (v === undefined) continue; // the other tier's record: carried, and no plugin of the sweep
    const pin = pinOfStored(item, { ...result, verdicts: [{ host, rating: v.rating, deciding: v.deciding ?? null, measured: v.measured ? 1 : 0, qualified: v.qualified ? 1 : 0 }] }, host, v.reasons);
    plugins.push({ uri: storedUri(item, result), outcome: outcomeOfVerdict(v), ...(v.deciding === undefined ? {} : { code: v.deciding }), ...(pin === undefined ? {} : { pin }), record: key });
  }
  if (item.format === "clap") scanClapDescriptors(ctx, item);
  const all = digestFiles(item.root, item.files, files) ?? [...files];
  return { format: item.format, root: item.root, files: all, plugins, qualifiedAt: new Date(started).toISOString(), seconds: (Date.now() - started) / 1000, distributed: taken.find((t) => typeof t.whole.set === "string")?.whole.set ?? "store" };
}

/**
 * The record put into the run's layer, or, when the store's writer refuses it, the refusal named on the log and kept on
 * the context, and the run goes on (#205): one record the writer refuses never ends a sync nor costs another plugin its
 * pin. A writer that is missing or misused is no refusal of a record, and stops the run as before.
 */
/**
 * The record put into the store: `undefined` when it is there, else the writer's refusal, `<STORE_REFUSED> (<code>)`, named
 * in the log and in the run's summary. A refusal is no record: the caller never counts its plugin as qualified (#258).
 */
function putRecord(ctx: SyncContext, key: ShadowKey, record: QualificationRecord): string | undefined {
  try {
    ctx.store.put(key, record);
    return undefined;
  } catch (e) {
    if (!(e instanceof StoreError) || e.code === "command-missing" || e.code === "usage") throw e;
    ctx.refusedRecords?.push(keyLabel(key));
    ctx.log(`${keyLabel(key)}: ${STORE_REFUSED} (${e.code}): ${e.message}; skipped, the run goes on`);
    return `${STORE_REFUSED} (${e.code})`;
  }
}

/** The descriptors of a `.clap` taken from the layer: the scanner lists its plugins, the descriptor writer writes them. */
function scanClapDescriptors(ctx: SyncContext, item: SyncItem): void {
  const file = join(item.root, item.files[0]!);
  let tool: string;
  try {
    tool = clapQualifyTools(ctx.env, existsSync).tool;
  } catch (e) {
    ctx.log(`${file}: descriptors not written: ${(e as Error).message}`);
    return;
  }
  const r = spawnSync(tool, ["--json", file], { encoding: "utf8", timeout: Math.max(ctx.settings.budgetS, 35) * 1000, killSignal: "SIGKILL", maxBuffer: 64 << 20, env: withRunHome(process.env) });
  if (r.error !== undefined || r.status !== 0) {
    ctx.log(`${file}: descriptors not written: the scan ended ${r.error?.message ?? `with exit ${String(r.status)}`}`);
    return;
  }
  writeClapDescriptors(ctx, r.stdout);
}

// --- the outputs ------------------------------------------------------------------------------------------------------

/**
 * A stem's id and binary hash, its version segment dropped: what a record and its descriptor share even when their
 * version segments differ (a CLAP record is keyed `@unversioned` while its descriptor carries the plugin's declared
 * version). Undefined for a name that is not of the `<id>@<version>-<hash>` shape.
 */
function idAndHash(stem: string): string | undefined {
  const m = /^(.+)@.+-([0-9a-f]{12})$/.exec(stem);
  return m === null ? undefined : `${m[1]}\0${m[2]}`;
}

/**
 * What a plugin the sync no longer finds, or finds as other bytes, leaves behind: its record in the scope's user layer and
 * its descriptor. A record is stale when the state before holds its key and the state after does not, or when its `uri`
 * is a kept plugin's and its `sha256` is not one the state after keeps (the other bytes of a kept plugin, whether or not
 * any state ever named it, #198). A stale record is removed by `delete`; a record another plugin of the state still names
 * (two copies of one binary) is kept, and the base is never touched. A descriptor `<id>@<version>-<first 12 digits of the
 * key>.json` is dropped by its id and those 12 digits, unless that id and hash is still kept. Returns the shadow keys
 * removed and the descriptor files removed, to log.
 */
export function pruneStale(settings: Pick<SyncSettings, "descriptorDir">, store: QualificationStore, before: SyncState, after: SyncState): string[] {
  const keysOf = (state: SyncState): Map<string, ShadowKey> =>
    new Map(Object.values(state.entries).flatMap((e) => e.plugins.flatMap((p) => (p.record === undefined ? [] : [[keyId(p.record), p.record] as const]))));
  const kept = keysOf(after);
  const stale = new Set([...keysOf(before).keys()].filter((id) => !kept.has(id)));
  const keptUris = new Set([...kept.values()].map((k) => `${k.format}\0${k.uri}`));
  const keptHashes = new Set([...kept.values()].map((k) => `${k.format}\0${k.uri}\0${k.sha256}`));
  const idHash = (k: ShadowKey): string => `${safeName(k.uri)}\0${k.sha256.slice(0, 12)}`;
  const keptIdHash = new Set([...kept.values()].map(idHash));
  const removed: string[] = [];
  const dropped = new Set<string>();
  const userRecords = store.userRecords();
  const keptRecords = userRecords.filter((r) => kept.has(keyId(shadowKeyOf(r))));
  // a plugin carried over from `file/1` to `elf-load/1` keeps its old row (store spec 3.8: migrate, keep old): the record it was
  // carried over from is not "other bytes" of it, in the run that carried it and in every later one
  const carriedAway = (r: StoredRecord): boolean => keptRecords.some((k) => k.format === r.format && k.uri === r.uri && k.offer === r.offer && k.host_class === r.host_class && migratedFrom(r.record, k.record));
  for (const r of userRecords) {
    const key = shadowKeyOf(r);
    const id = keyId(key);
    if (kept.has(id)) continue;
    const otherBytes = keptUris.has(`${key.format}\0${key.uri}`) && !keptHashes.has(`${key.format}\0${key.uri}\0${key.sha256}`);
    if (!stale.has(id) && !otherBytes) continue;
    if (carriedAway(r)) continue;
    store.delete(key);
    dropped.add(idHash(key));
    removed.push(keyLabel(key));
  }
  let descriptors: string[] = [];
  try {
    descriptors = readdirSync(settings.descriptorDir);
  } catch {
    // no directory, no descriptor
  }
  // a descriptor of a stale key's id and hash, though its version suffix is the plugin's own and not the record's
  const staleIdHash = new Set([...stale].map((id) => idHash(keyOfId(id))).concat([...dropped]));
  for (const f of descriptors) {
    if (!f.endsWith(".json")) continue;
    const key = idAndHash(f.slice(0, -".json".length));
    if (key !== undefined && staleIdHash.has(key) && !keptIdHash.has(key)) {
      try {
        unlinkSync(join(settings.descriptorDir, f));
        removed.push(join(settings.descriptorDir, f));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  }
  return removed;
}

/** A key from its map form. */
const keyOfId = (id: string): ShadowKey => {
  const [sha256, format, uri, offer, hostClass] = id.split("\0");
  return { sha256: sha256!, format: format!, uri: uri!, offer: offer!, hostClass: hostClass! };
};
const safeName = descriptorNamePart;

// --- waiting for quiet ------------------------------------------------------------------------------------------------

/** What the plugin directories look like from outside: each entry's name, size and modification time, two levels down. */
export function directoriesSignature(dirs: readonly string[]): string {
  const parts: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const st = lstatSync(path);
        parts.push(`${path}\t${String(st.size)}\t${String(st.mtimeMs)}`);
        if (depth > 0 && st.isDirectory()) walk(path, depth - 1);
      } catch {
        // gone between the listing and the stat: the next look sees it
      }
    }
  };
  for (const dir of dirs) walk(dir, 1);
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Returns once the directories have not changed for `quietS` seconds: a package install writes many files, and one run is enough. */
export async function waitQuiet(dirs: readonly string[], quietS: number, log: (line: string) => void): Promise<void> {
  if (quietS <= 0) return;
  const pollMs = Math.min(5000, quietS * 1000);
  let seen = directoriesSignature(dirs);
  let since = Date.now();
  while (Date.now() - since < quietS * 1000) {
    await sleep(pollMs);
    const now = directoriesSignature(dirs);
    if (now !== seen) {
      log(`the plugin directories changed; waiting for ${String(quietS)} s of quiet`);
      seen = now;
      since = Date.now();
    }
  }
}

// --- the run ----------------------------------------------------------------------------------------------------------

export interface SyncSummary {
  readonly qualified: number;
  readonly skipped: number;
  readonly refused: number;
  readonly crashed: number;
  readonly hung: number;
  readonly unmeasured: number;
  /** The plugins taken from the distributed records, not measured. */
  readonly distributed: number;
  readonly seconds: number;
  /** The pins whose files were refreshed from plugin-hostd without a measurement (plugin-qualify#239). */
  readonly refreshed?: number;
  /** `--rejudge`: the records whose verdicts changed, the ones that stood, and the ones that owe a measurement. */
  readonly rejudge?: { readonly changed: number; readonly unchanged: number; readonly owing: number };
  /** `--memory-only`: the plugins measured, those whose footprints were already merged, and those no run could read. */
  readonly memoryOnly?: { readonly measured: number; readonly already: number; readonly failed: number };
  /** Every plugin the run measured was unmeasured for this one reason of the machine ({@link machineReason}): the run failed. */
  readonly machineFailure?: string;
  /** `--isolated-only`: how the steps ended. */
  readonly isolatedOnly?: { readonly isolated: number; readonly refused: number; readonly notRun: number };
  /** `--pool-only`: the plugins granted the thread pool, those measured and not granted it, those that do not ask for it, and those the step could not run for. */
  readonly poolOnly?: { readonly cores: number; readonly off: number; readonly notAsked: number; readonly notRun: number };
  /** `--adapter-only`: the plugins run, those done already at these host versions, and those whose host could not be run. */
  readonly adapterOnly?: { readonly measured: number; readonly already: number; readonly failed: number };
  /** `--plugin`: the target no plugin on the search path is; nothing was measured. */
  readonly pluginAbsent?: string;
  /** The records the store's writer refused, by key label: each skipped and named, the run went on (#205). */
  readonly refusedRecords?: readonly string[];
  /** The records carried over from `file/1` to `elf-load/1` by this run, none measured (store spec 3.8). */
  readonly migrated?: number;
}

/**
 * Why a reader that is not the sync's user (the console, #221) cannot read the descriptors: the directory or one of its
 * parent without search permission for others, the directory or a descriptor without read permission for others. One
 * line each; none when the directory does not exist yet or everything is open.
 */
export function descriptorAccessProblems(dir: string): string[] {
  const problems: string[] = [];
  const mode = (path: string): number | undefined => {
    try {
      return statSync(path).mode & 0o777;
    } catch {
      return undefined;
    }
  };
  const octal = (m: number): string => `0${m.toString(8)}`;
  const top = mode(dir);
  if (top === undefined) return problems;
  // the parent too (StateDirectory's /var/lib/omx); not further up, where a private home is a user's own choice
  const parent = dirname(resolve(dir));
  const parentMode = mode(parent);
  if (parentMode !== undefined && (parentMode & 0o001) === 0) problems.push(`${parent} is mode ${octal(parentMode)}: other users, the console among them, cannot enter it to read the descriptors`);
  if ((top & 0o004) === 0) problems.push(`${dir} is mode ${octal(top)}: other users, the console among them, cannot list the descriptors`);
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return problems;
  }
  const closed = files.filter((f) => ((mode(join(dir, f)) ?? 0o004) & 0o004) === 0);
  if (closed.length > 0) problems.push(`${String(closed.length)} descriptor(s) in ${dir} cannot be read by other users, the console among them (first: ${closed[0]!})`);
  return problems;
}

/** What the scope's own records say per plugin, not per record (`counts --layer user`): a CLAP plugin has a record per offer (.default, the console's
 * in-process tier, and .custom, omx-clap-host's isolated tier), and is offered when any of its records is. */
export interface PluginCounts {
  readonly plugins: Readonly<Record<string, number>>;
  readonly offered: Readonly<Record<string, number>>;
  readonly notOffered: Readonly<Record<string, number>>;
}

export function pluginCounts(store: QualificationStore): PluginCounts {
  const plugins: Record<string, number> = {}, offered: Record<string, number> = {}, notOffered: Record<string, number> = {};
  for (const c of store.counts()) {
    if (c.plugins > 0) plugins[c.format] = c.plugins;
    if (c.offered > 0) offered[c.format] = c.offered;
    if (c.not_offered > 0) notOffered[c.format] = c.not_offered;
  }
  return { plugins, offered, notOffered };
}

/** The per-plugin counts as one line: `plugins 1577 (clap 248, lv2 1329), offered 1399 (...), not offered 178 (...)`. */
export function pluginCountsLine(c: PluginCounts): string {
  const part = (m: Readonly<Record<string, number>>): string => {
    const keys = Object.keys(m).sort();
    const total = keys.reduce((n, k) => n + m[k]!, 0);
    return `${String(total)}${keys.length === 0 ? "" : ` (${keys.map((k) => `${k} ${String(m[k])}`).join(", ")})`}`;
  };
  return `plugins ${part(c.plugins)}, offered ${part(c.offered)}, not offered ${part(c.notOffered)}`;
}

/** Why a record is not offered, in the words the judgment's own `dimmed` uses: each judged tier's host and deciding code. */
function dimmedReason(t: StoredRecord["record"]["tiers"]): string {
  if (t.dimmed !== undefined) return t.dimmed;
  const why = [t.inProcess, t.isolated].flatMap((x) => (x === undefined ? [] : [`${x.host}: ${x.deciding ?? x.rating}`]));
  return why.length === 0 ? "no tier was judged" : why.join("; ");
}

/** Every plugin {@link pluginCounts} calls not offered, named with the reason, grouped by reason, largest first:
 * `not offered: <reason> (<n>)` then one `  <format> <uri>` line per plugin. A plugin is offered when any of its
 * records is, so only a plugin none of whose records is offered is named, with each distinct reason its records give. */
export function notOfferedLines(store: QualificationStore): string[] {
  const per = new Map<string, { format: string; uri: string; offered: boolean; why: Set<string> }>();
  for (const r of store.userRecords()) {
    const key = `${r.format}\0${r.uri}`;
    const p = per.get(key) ?? { format: r.format, uri: r.uri, offered: false, why: new Set<string>() };
    p.offered ||= r.record.tiers.offeredOn.length > 0;
    p.why.add(dimmedReason(r.record.tiers));
    per.set(key, p);
  }
  const groups = new Map<string, { format: string; uri: string }[]>();
  for (const p of per.values()) {
    if (p.offered) continue;
    const reason = [...p.why].sort().join(" | ");
    groups.set(reason, [...(groups.get(reason) ?? []), { format: p.format, uri: p.uri }]);
  }
  return [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .flatMap(([reason, ps]) => [`not offered: ${reason} (${String(ps.length)})`, ...ps.sort((a, b) => (a.format + a.uri).localeCompare(b.format + b.uri)).map((x) => `  ${x.format} ${x.uri}`)]);
}

export function summaryLine(s: SyncSummary): string {
  return `qualified ${String(s.qualified)}, skipped ${String(s.skipped)}, refused ${String(s.refused)}, crashed ${String(s.crashed)}, hung ${String(s.hung)}, unmeasured ${String(s.unmeasured)}, distributed ${String(s.distributed)}${s.migrated ? `, recorded as elf-load/1 ${String(s.migrated)}` : ""}${s.refreshed ? `, pins refreshed ${String(s.refreshed)}` : ""}${s.rejudge === undefined ? "" : `, rejudged ${String(s.rejudge.changed)}, unchanged ${String(s.rejudge.unchanged)}, owing ${String(s.rejudge.owing)}`}${s.memoryOnly === undefined ? "" : `, memory measured ${String(s.memoryOnly.measured)}, already ${String(s.memoryOnly.already)}, failed ${String(s.memoryOnly.failed)}, leaks not measured`}${s.poolOnly === undefined ? "" : `, pool granted ${String(s.poolOnly.cores)}, off ${String(s.poolOnly.off)}, not asked ${String(s.poolOnly.notAsked)}, not run ${String(s.poolOnly.notRun)}`}${s.adapterOnly === undefined ? "" : `, adapter run ${String(s.adapterOnly.measured)}, already ${String(s.adapterOnly.already)}, failed ${String(s.adapterOnly.failed)}`}, ${s.seconds.toFixed(1)} s`;
}

/** The exit status `flock -n` returns when the lock is held (-E), told apart from a failure of flock itself. */
const LOCK_HELD = 99;

export interface SyncLock {
  release(): Promise<void>;
}

/**
 * The lock of one state file: flock(1) on `<state file>.lock`, held by a child process for as long as this one lives or
 * until `release`, so a crashed run frees it. Waits for the holder, or with `wait` false returns `undefined` at once.
 */
export function takeLock(stateFile: string, wait: boolean): Promise<SyncLock | undefined> {
  const lock = `${stateFile}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const child = spawn("flock", ["-x", "-E", String(LOCK_HELD), ...(wait ? [] : ["-n"]), lock, "sh", "-c", "echo locked; exec cat"], { stdio: ["pipe", "pipe", "inherit"] });
  return new Promise((resolvePromise, reject) => {
    const exited = new Promise<void>((done) => child.once("close", () => done()));
    child.once("error", reject);
    child.stdout.once("data", () =>
      resolvePromise({
        release: () => {
          child.stdin.end();
          return exited;
        },
      }),
    );
    child.once("close", (code) => {
      if (code === LOCK_HELD) resolvePromise(undefined);
      else reject(new Error(`flock ${lock} failed (exit ${String(code)})`));
    });
  });
}

/** What a second run leaves for the holder: one more run at its end, over what changed meanwhile. */
const againMarker = (stateFile: string): string => `${stateFile}.again`;

/** The file a package trigger leaves when it ran without systemd (#237): a sweep is owed, the next sync run makes it. */
export const pendingMarker = (stateFile: string): string => join(dirname(stateFile), "qualify-pending");

export interface SyncRunOptions {
  /** After a full run, write each recorded, pinned plugin into plugin-db's store (#73); `system` names the service's store. */
  readonly store?: { readonly system: boolean; readonly run?: PluginDbRun };
  /** The qualification store of the run, a stand-in in tests; else the scope's own, through its commands. */
  readonly qualificationStore?: QualificationStore;
  readonly force?: boolean;
  /** `--refresh-pins`: only refresh the pins' files from plugin-hostd and send the changed ones; measure nothing. */
  readonly refreshOnly?: boolean;
  /** `--rejudge`: derive the verdicts again from the records' figures; measure nothing. */
  readonly rejudge?: boolean;
  /** `--memory-only`: take only the footprints; `force` takes those already merged again. */
  readonly memoryOnly?: boolean;
  /** The isolated step, a stand-in in tests. */
  readonly isolatedRunner?: IsolatedRunner;
  /** `--isolated-only`: take only the isolated steps records still owe. */
  readonly isolatedOnly?: boolean;
  /** The pool step, a stand-in in tests. */
  readonly poolRunner?: PoolRunner;
  /** `--pool-only`: take only the pool steps records still owe. */
  readonly poolOnly?: boolean;
  /** `--plugin`: qualify this one plugin, by plugin-hostd's uri of it, and no other. */
  readonly plugin?: string;
  /** `--under-load`: the engine runs meanwhile ({@link MEASURED_UNDER_LOAD}). */
  readonly underLoad?: boolean;
  /** `--adapter-only`: take only the adapter runs; `force` takes those already done again. */
  readonly adapterOnly?: boolean;
  /** Stand-ins for the pass's hosts, in tests. */
  readonly adapterPass?: AdapterPassOptions;
  /** The run of `plugin-hostd --pin-files`, a stand-in in tests. */
  readonly pinFilesRun?: PinFilesRun;
  /** The run of the probe runner in a memory-only pass, a stand-in in tests. */
  readonly probeRun?: ProbeRun;
  /** How LV2 plugins are resolved to the bundle a host loads: lilv itself unless a test stands in (#199). */
  readonly lv2Resolve?: Lv2Resolve;
  /** The LV2 admissions, a stand-in in tests (a machine with no JACK server); absent, the installed hosts. */
  readonly admissions?: AdmissionRuns;
  /** What a plugin left unmeasured for want of a JACK server needs, now: {@link machinePrecondition} unless a test stands in. */
  readonly precondition?: () => string;
  /** False under `--no-wait`: a run in progress is not waited for; the holder runs once more at its end instead. */
  readonly wait?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly log?: (line: string) => void;
}

/**
 * One run under the lock: waits for a run in progress, or with `wait` false leaves a marker for it and returns
 * `undefined`. The holder runs once more at its end for every marker left meanwhile.
 */
export async function runSync(settings: SyncSettings, options: SyncRunOptions = {}): Promise<SyncSummary | undefined> {
  const log = options.log ?? (() => {});
  const marker = againMarker(settings.stateFile);
  let lock = await takeLock(settings.stateFile, options.wait !== false);
  if (lock === undefined) {
    // the marker first, then the lock once more: a holder that finished in between is not left without a successor
    writeFileSync(marker, "");
    lock = await takeLock(settings.stateFile, false);
    if (lock === undefined) {
      log(`a run is in progress (${settings.stateFile}.lock); it runs once more at its end over what changed`);
      return undefined;
    }
  }
  try {
    let total: SyncSummary | undefined;
    const dirs = [...settings.clapDirs, ...settings.lv2Dirs];
    for (;;) {
      rmSync(marker, { force: true });
      const signature = directoriesSignature(dirs);
      const one = await runLocked(settings, options);
      total = total === undefined ? one : addSummaries(total, one);
      if (!existsSync(marker)) {
        // a pass that went through settles what the trigger left behind (#237)
        rmSync(pendingMarker(settings.stateFile), { force: true });
        return total;
      }
      // a request is for a look at what changed: the timer's rescan asks every 15 minutes, and a run of hours that ran
      // once more for each ask never ended (the Pi, 2026-12-06: 37 runs again, 1640 pins "waiting for the sync")
      if (directoriesSignature(dirs) === signature) {
        log("a run was asked for while this one ran; the plugin directories are as they were when it began, so it does not run again");
        rmSync(marker, { force: true });
        rmSync(pendingMarker(settings.stateFile), { force: true });
        return total;
      }
      log("a run was asked for while this one ran; running once more");
    }
  } finally {
    await lock.release();
  }
}

/** One plugin of the re-qualify queue: an installed plugin a run would measure, and why (#204). */
export interface QueuedPlugin {
  readonly key: string;
  readonly format: SyncItem["format"];
  readonly reason: RequalifyReason;
  readonly detail: string;
}

/** What `--queue` needs besides the settings: the stand-ins of a test, as a run takes them. */
export type QueueOptions = Pick<SyncRunOptions, "qualificationStore" | "pinFilesRun" | "lv2Resolve" | "env" | "precondition">;

/** The value of `f`, computed at the first call and kept: a precondition is read once a run. */
function once<T>(f: () => T): () => T {
  let held: { readonly v: T } | undefined;
  return () => (held ??= { v: f() }).v;
}

/**
 * The re-qualify queue (#204): for this machine's class and cells, every installed plugin a sync would measure rather
 * than take, with the reason: no record of its bytes (new, or its bytes changed), records of its bytes at no cell or for
 * no host this machine runs, a record from before a rule or pass of today's judge, one the source left unmeasured, one
 * this machine left unmeasured, or a file that cannot be read. A plugin whose record stands, here or in the store, is not
 * in it. Nothing is measured and nothing is written: no state, no pin, no record.
 */
export function requalifyQueue(settings: SyncSettings, options: QueueOptions = {}): { readonly queued: readonly QueuedPlugin[]; readonly installed: number; readonly lines: readonly string[] } {
  const lines: string[] = [];
  const env = options.env ?? process.env;
  const ctx: SyncContext = { settings, env, log: (l) => lines.push(l), store: options.qualificationStore ?? new QualificationStore(settings.system ? "system" : "user", { env }), ...(options.pinFilesRun === undefined ? {} : { pinFilesRun: options.pinFilesRun }) };
  const state = readSyncState(settings.stateFile, ctx.log);
  const preconditionNow = once(options.precondition ?? (() => machinePrecondition(env)));
  const discovered = discoverSyncItems(settings, options.lv2Resolve ?? LILV_RESOLVE);
  lines.push(...discovered.problems);
  const queued: QueuedPlugin[] = [];
  const queue = (item: SyncItem, reason: RequalifyReason, detail: string) => queued.push({ key: item.key, format: item.format, reason, detail });
  for (const item of discovered.items) {
    const entry = state.entries[item.key];
    const recorded = recordedAsIs(item, entry);
    if (recorded.same) {
      const retry = entry!.runCondition === MEASURED_UNDER_LOAD ? MEASURED_UNDER_LOAD : (machineRetry(entry!, preconditionNow) ?? recordLost(entry!, ctx.store));
      const owed = retry === undefined ? figureOwed(entry!, ctx.store) : undefined;
      if (retry !== undefined) queue(item, "unmeasured-here", `left unmeasured here last run (${retry})`);
      else if (owed !== undefined) queue(item, "rules-newer", `its record never took the ${owed} figure (a probe from before that pass)`);
      else if (settings.distributed) {
        // its record still states file/1 for an ELF file and cannot be carried over: a run measures it (#224)
        const migration = migrationOwed(ctx, item, entry!);
        if (migration !== undefined && "reason" in migration) queue(item, migration.reason, `${migration.detail}; its record states file/1 for an ELF file and cannot be carried over to elf-load/1`);
      }
      continue;
    }
    if (sameBinaryElsewhere(item, entry) !== undefined) continue;
    const files = recorded.files ?? digestFiles(item.root, item.files);
    if (files === undefined) {
      queue(item, "file-unreadable", "a file of it cannot be read");
      continue;
    }
    if (!settings.distributed) {
      queue(item, "no-record", "no record of these bytes here, and shipped records are off (distributed no)");
      continue;
    }
    const decision = storedDecision(ctx, item);
    if (!("taken" in decision)) queue(item, decision.reason, decision.detail);
  }
  return { queued, installed: discovered.items.length, lines };
}

/** The queue as `--queue` prints it: one line a plugin, its reason, its key and the detail, tab-separated. */
export function queueText(queued: readonly QueuedPlugin[]): string {
  return queued.map((q) => `${q.reason}\t${q.key}\t${q.detail}\n`).join("");
}

function addSummaries(a: SyncSummary, b: SyncSummary): SyncSummary {
  const refreshed = (a.refreshed ?? 0) + (b.refreshed ?? 0);
  return {
    qualified: a.qualified + b.qualified,
    skipped: a.skipped + b.skipped,
    refused: a.refused + b.refused,
    crashed: a.crashed + b.crashed,
    hung: a.hung + b.hung,
    unmeasured: a.unmeasured + b.unmeasured,
    distributed: a.distributed + b.distributed,
    seconds: a.seconds + b.seconds,
    ...(refreshed === 0 ? {} : { refreshed }),
    ...((a.migrated ?? 0) + (b.migrated ?? 0) === 0 ? {} : { migrated: (a.migrated ?? 0) + (b.migrated ?? 0) }),
    ...(a.refusedRecords === undefined && b.refusedRecords === undefined ? {} : { refusedRecords: [...(a.refusedRecords ?? []), ...(b.refusedRecords ?? [])] }),
    ...(b.rejudge === undefined ? (a.rejudge === undefined ? {} : { rejudge: a.rejudge }) : { rejudge: b.rejudge }),
    ...(b.memoryOnly === undefined ? (a.memoryOnly === undefined ? {} : { memoryOnly: a.memoryOnly }) : { memoryOnly: b.memoryOnly }),
    ...(b.isolatedOnly === undefined ? (a.isolatedOnly === undefined ? {} : { isolatedOnly: a.isolatedOnly }) : { isolatedOnly: b.isolatedOnly }),
    ...(b.poolOnly === undefined ? (a.poolOnly === undefined ? {} : { poolOnly: a.poolOnly }) : { poolOnly: b.poolOnly }),
    ...(b.adapterOnly === undefined ? (a.adapterOnly === undefined ? {} : { adapterOnly: a.adapterOnly }) : { adapterOnly: b.adapterOnly }),
  };
}

/** Whether an item is the `--plugin` target: an LV2 plugin by its uri, a `.clap` by `clap:<path>` with or without `#<id>`. */
function isTarget(item: SyncItem, target: string): boolean {
  if (item.format === "lv2") return item.uri === target;
  if (!target.startsWith("clap:")) return false;
  const hash = target.indexOf("#");
  return item.key === `clap:${resolve(target.slice(5, hash < 0 ? undefined : hash))}`;
}

/** Whether this run's scan covers an entry: its root lies under one of the run's directories of its own format. */
function scannedBy(settings: Pick<SyncSettings, "lv2Dirs" | "clapDirs">, entry: SyncEntry): boolean {
  const root = resolve(entry.root);
  return (entry.format === "clap" ? settings.clapDirs : settings.lv2Dirs).some((d) => {
    const dir = resolve(d);
    return root === dir || root.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  });
}

/**
 * One run: wait for quiet, qualify what is new or changed, drop what is gone, write the state, the records, the
 * descriptors and the pin file, and send the changed pins to a running daemon. The state and the pin file are written
 * whole after every item, so a run cut short keeps all it finished.
 */
async function runLocked(settings: SyncSettings, options: SyncRunOptions): Promise<SyncSummary> {
  const log = options.log ?? (() => {});
  const env = options.env ?? process.env;
  log(options.rejudge === true ? "re-judge begins: nothing is measured" : options.memoryOnly === true ? "memory-only pass begins" : options.adapterOnly === true ? "adapter-only pass begins" : options.refreshOnly === true ? "pin refresh begins" : "sync run begins");
  {
    const started = Date.now();
    const dirs = [...settings.clapDirs, ...settings.lv2Dirs];
    const refusedRecords: string[] = [];
    const migratedRecords: string[] = [];
    const ctx: SyncContext = { settings, env, log, refusedRecords, migratedRecords, store: options.qualificationStore ?? new QualificationStore(settings.system ? "system" : "user", { env }), ...(options.pinFilesRun === undefined ? {} : { pinFilesRun: options.pinFilesRun }), ...(options.isolatedRunner === undefined ? {} : { isolatedRunner: options.isolatedRunner }), ...(options.poolRunner === undefined ? {} : { poolRunner: options.poolRunner }), ...(options.admissions === undefined ? {} : { admissions: options.admissions }), ...(options.underLoad === true ? { underLoad: true } : {}) };
    // an absent base is an empty base layer (the store spec, section 6.1): said once a run, when the reader first says it
    ctx.store.whenBaseAbsent((path) => log(`qualification store: base-absent: ${path}: the base layer is empty; the ${ctx.store.scope} layer's records alone are read`));
    // the pins first, before the quiet wait and any measurement: an upgrade of plugin-hostd that collects more files
    // than the pins on disk hold refuses those plugins until their pins name them (plugin-qualify#239)
    const fresh = refreshPins(ctx, readSyncState(settings.stateFile, log));
    const waiting = new Set(fresh.waiting);
    if (fresh.refreshed.length > 0) {
      writeFileWhole(settings.stateFile, `${JSON.stringify(fresh.state, null, 1)}\n`);
    }
    if (options.refreshOnly === true) return sendRefreshed(settings, fresh.state, fresh.refreshed.length, started, log);
    if (options.rejudge === true) {
      const r: RejudgeResult = rejudgeState(ctx, fresh.state);
      if (JSON.stringify(r.state) !== JSON.stringify(fresh.state)) writeFileWhole(settings.stateFile, `${JSON.stringify(r.state, null, 1)}\n`);
      const summary = await sendRefreshed(settings, r.state, fresh.refreshed.length, started, log);
      return { ...summary, rejudge: { changed: r.changed, unchanged: r.unchanged, owing: r.owing.length } };
    }
    if (options.isolatedOnly === true) {
      const r = isolatedPass(ctx, fresh.state);
      if (r.state !== fresh.state) writeFileWhole(settings.stateFile, `${JSON.stringify(r.state, null, 1)}\n`);
      const summary = await sendRefreshed(settings, r.state, fresh.refreshed.length, started, log);
      return { ...summary, isolatedOnly: { isolated: r.isolated, refused: r.refused, notRun: r.notRun } };
    }
    if (options.poolOnly === true) {
      const r = poolPass(ctx, fresh.state);
      if (r.state !== fresh.state) writeFileWhole(settings.stateFile, `${JSON.stringify(r.state, null, 1)}\n`);
      const summary = await sendRefreshed(settings, r.state, fresh.refreshed.length, started, log);
      return { ...summary, poolOnly: { cores: r.cores, off: r.off, notAsked: r.notAsked, notRun: r.notRun } };
    }
    if (options.adapterOnly === true) {
      const r: AdapterPassResult = adapterPass(ctx, fresh.state, { ...options.adapterPass, force: options.force === true });
      log(`adapter runs under ${Object.entries(r.versions).map(([k, v]) => `${k} ${v}`).join(", ")}`);
      const summary = await sendRefreshed(settings, fresh.state, fresh.refreshed.length, started, log);
      return { ...summary, adapterOnly: { measured: r.measured, already: r.already, failed: r.failed } };
    }
    if (options.memoryOnly === true) {
      const r: MemoryPassResult = memoryPass(ctx, fresh.state, { force: options.force === true, ...(options.probeRun === undefined ? {} : { run: options.probeRun }) });
      const summary = await sendRefreshed(settings, fresh.state, fresh.refreshed.length, started, log);
      return { ...summary, memoryOnly: { measured: r.measured, already: r.already, failed: r.failed } };
    }
    await waitQuiet(dirs, settings.settleS, log);
    const count = { qualified: 0, skipped: 0, refused: 0, crashed: 0, hung: 0, unmeasured: 0, distributed: 0 };
    let state = fresh.state;
    const stateBefore = state;
    let unreadable = false;
    const lv2Pinned: string[] = [];
    // the plugins measured this run, and how many of them the machine left unmeasured, by reason (#192)
    let measuredHere = 0;
    const byMachine = new Map<string, number>();
    // what a plugin left unmeasured for want of a JACK server needs, read once a run (plugin-qualify#264)
    const preconditionNow = once(options.precondition ?? (() => machinePrecondition(env)));
    // the items measured by this run: a later pass over a changed directory never measures one again unless its files changed
    const measuredThisRun = new Set<string>();
    // the items left unmeasured for want of a JACK server that this run did not measure, nothing they need having changed
    const heldNoJack = new Set<string>();
    // a change made while a pass ran is caught by one more pass, a few at most
    for (let pass = 0; pass < 3; pass++) {
      const signature = directoriesSignature(dirs);
      const discovered = discoverSyncItems(settings, options.lv2Resolve ?? LILV_RESOLVE);
      const { problems, notes } = discovered;
      // --plugin: the one item that is the target, every other recorded entry kept as it is (never a scan)
      const items = options.plugin === undefined ? discovered.items : discovered.items.filter((i) => isTarget(i, options.plugin!));
      if (options.plugin !== undefined && items.length === 0) {
        log(`${options.plugin}: no plugin on the search path is this target; nothing was measured`);
        return { ...count, seconds: (Date.now() - started) / 1000, pluginAbsent: options.plugin };
      }
      for (const p of problems) log(p);
      if (pass === 0) for (const n of notes) log(n);
      unreadable = problems.length > 0;
      const found = new Set(items.map((i) => i.key));
      const entries: Record<string, SyncEntry> = {};
      for (const [key, entry] of Object.entries(state.entries)) {
        if (found.has(key) || options.plugin !== undefined) entries[key] = entry;
        // a run scoped to some directories keeps what it did not scan: gone means not found where this run looked
        else if (!scannedBy(settings, entry)) {
          entries[key] = entry;
          if (pass === 0) log(`${key}: not under a directory this run scans; its pin is kept`);
        } else log(`${key}: gone, its pin is dropped`);
      }
      for (const item of items) {
        const asRecorded = recordedAsIs(item, entries[item.key]);
        // a pin that waits for the sync is settled by the run it waits in: its bytes are taken again, from the store when
        // the store has them, and never skipped as recorded (else the pin waits for ever and every run says so again)
        const recorded = waiting.has(item.key) && !measuredThisRun.has(item.key) ? { ...asRecorded, same: false } : asRecorded;
        // measured under load is measured again by a run that is not (descriptions-store section 7)
        // an item this run measured already is as it was measured: a pass over a changed directory measures it again only
        // when its own files changed (plugin-qualify#264: a bundle written beside it made every pass measure the whole machine)
        const again = recorded.same && !measuredThisRun.has(item.key);
        const loaded = again && options.underLoad !== true && entries[item.key]!.runCondition === MEASURED_UNDER_LOAD;
        const retry = again ? (loaded ? MEASURED_UNDER_LOAD : (machineRetry(entries[item.key]!, preconditionNow) ?? recordLost(entries[item.key]!, ctx.store))) : undefined;
        if (again && !loaded && retry === undefined && entries[item.key]!.plugins.some((p) => machineReason(p) === NO_JACK_SERVER)) heldNoJack.add(item.key);
        const owed = recorded.same && options.force !== true && retry === undefined ? figureOwed(entries[item.key]!, ctx.store) : undefined;
        // an entry recorded as it is whose record cannot be carried over to elf-load/1: measured here, from these digests (#224)
        let unmigrated: FileDigest[] | undefined;
        if (recorded.same && options.force !== true && retry === undefined && owed === undefined) {
          // recorded as it is, but its record is still stated file/1 for an ELF file: carried over to elf-load/1, measured by nothing (#224)
          const was = entries[item.key]!;
          const migration = settings.distributed ? migrationOwed(ctx, item, was) : undefined;
          if (migration === undefined) {
            if (pass === 0) count.skipped += was.plugins.length;
            continue;
          }
          if ("decision" in migration) {
            const migrated = takeStored(ctx, item, migration.files, migration.decision);
            if (migrated !== undefined) {
              if (!carriesOver(migration.decision)) log(`${item.key}: its record of elf-load/1 stands; the state follows it, nothing measured`);
              const { distributed: _set, ...rest } = migrated;
              entries[item.key] = { ...rest, ...(was.distributed === undefined ? {} : { distributed: was.distributed }) };
              if (item.format === "lv2") lv2Pinned.push(...migrated.plugins.filter((p) => p.pin !== undefined).map((p) => p.uri));
              state = { schema: SYNC_STATE_SCHEMA, entries };
              writeFileWhole(settings.stateFile, `${JSON.stringify(state, null, 1)}\n`);
              continue;
            }
            if (pass === 0) count.skipped += was.plugins.length;
            continue;
          }
          log(`${item.key}: not recorded as elf-load/1: ${migration.detail} (${migration.reason}); measured again`);
          unmigrated = migration.files;
        }
        // an LV2 plugin a host now loads from another bundle with the same binary (a complement that restates its TTL,
        // #199): the record stands, keyed by its uri and its binary; only the bundle, its files and the pins' files move
        const moved = options.force === true || unmigrated !== undefined ? undefined : sameBinaryElsewhere(item, entries[item.key]);
        if (moved !== undefined) {
          entries[item.key] = { ...moved, plugins: moved.plugins.map((p) => ({ ...p, ...(p.pin === undefined ? {} : { pin: withHostdFiles(ctx, p.pin, p.record === undefined ? undefined : ctx.store.record(p.record)?.binary.path) }) })) };
          if (item.format === "lv2") lv2Pinned.push(...entries[item.key]!.plugins.filter((p) => p.pin !== undefined).map((p) => p.uri));
          if (pass === 0) count.skipped += moved.plugins.length;
          log(`${item.key}: loaded from ${item.root} now, with the binary it was qualified with; its record stands and its pin's files follow the bundle`);
          state = { schema: SYNC_STATE_SCHEMA, entries };
          writeFileWhole(settings.stateFile, `${JSON.stringify(state, null, 1)}\n`);
          continue;
        }
        if (loaded) log(`${item.key}: measured last run with the engine playing (${MEASURED_UNDER_LOAD}); measured again`);
        else if (recorded.same && retry === RECORD_LOST) log(`${item.key}: ${RECORD_LOST} (a run of 0.23.4 or before took a refused record for a qualification, #258); measured again`);
        else if (recorded.same && retry !== undefined) log(`${item.key}: unmeasured last run by the machine (${retry}); measured again`);
        if (owed !== undefined) log(`${item.key}: its record never took the ${owed} figure (a probe from before that pass); measured again`);
        const files = unmigrated ?? recorded.files ?? digestFiles(item.root, item.files);
        if (files === undefined) {
          log(`${item.key}: a file of it cannot be read, or changed while it was read; skipped this run`);
          continue;
        }
        // the store was asked once about an entry it could not carry over, and said no record of its bytes stands
        const taken = options.force === true || !settings.distributed || unmigrated !== undefined ? undefined : takeStored(ctx, item, files);
        if (taken !== undefined) {
          entries[item.key] = taken;
          if (item.format === "lv2") lv2Pinned.push(...taken.plugins.filter((p) => p.pin !== undefined).map((p) => p.uri));
          count.distributed += taken.plugins.length;
          for (const p of taken.plugins) log(`stored: ${p.uri}: applied (${taken.distributed!})`);
          state = { schema: SYNC_STATE_SCHEMA, entries };
          writeFileWhole(settings.stateFile, `${JSON.stringify(state, null, 1)}\n`);
          continue;
        }
        const measuredEntry = qualifyItem(ctx, item, files);
        measuredThisRun.add(item.key);
        // left unmeasured for want of a JACK server: what it needs is recorded, and only a change of it measures it again
        const noJack = measuredEntry.plugins.some((p) => machineReason(p) === NO_JACK_SERVER);
        const entry: SyncEntry = { ...measuredEntry, ...(options.underLoad === true ? { runCondition: MEASURED_UNDER_LOAD } : {}), ...(noJack ? { unmeasuredWhile: preconditionNow() } : {}) };
        entries[item.key] = entry;
        if (item.format === "lv2") lv2Pinned.push(...entry.plugins.filter((p) => p.pin !== undefined).map((p) => p.uri));
        for (const p of entry.plugins) {
          count[p.outcome]++;
          measuredHere++;
          // every plugin is named by its key (#154); a reason of the machine is said in full once, on the first
          const why = machineReason(p);
          if (why !== undefined) byMachine.set(why, (byMachine.get(why) ?? 0) + 1);
          const said = why !== undefined && byMachine.get(why)! > 1 ? `by the machine (${why}), as above` : p.detail === undefined ? undefined : reasonText(p.detail, localeOf(env));
          log(`${p.uri}: ${p.outcome}${p.code === undefined ? "" : ` (${p.code})`}${said === undefined ? "" : `: ${said}`}`);
        }
        state = { schema: SYNC_STATE_SCHEMA, entries };
        writeFileWhole(settings.stateFile, `${JSON.stringify(state, null, 1)}\n`);
      }
      state = { schema: SYNC_STATE_SCHEMA, entries };
      if (directoriesSignature(dirs) === signature) break;
      log("the plugin directories changed during the run; looking again");
    }
    writeFileWhole(settings.stateFile, `${JSON.stringify(state, null, 1)}\n`);
    writeLv2Descriptors(ctx, lv2Pinned);
    for (const line of descriptorAccessProblems(settings.descriptorDir)) log(line);
    if (options.store !== undefined) {
      const stored = storeJudgedLayers(state, { machineClass: settings.hostClass, system: options.store.system, lv2Path: settings.lv2Dirs.join(":"), stampFile: `${settings.stateFile}.stored`, env: ctx.env, records: ctx.store, ...(options.store.run === undefined ? {} : { run: options.store.run }) });
      for (const line of stored.lines) log(line);
    }
    // the files of a plugin that is gone, or was replaced by other bytes: only when every directory could be read, so
    // an unreadable one is never taken for an uninstall
    if (unreadable) log("a plugin directory could not be read; no record or descriptor is removed this run");
    else for (const f of pruneStale(settings, ctx.store, stateBefore, state)) log(`${f}: removed, its plugin is gone or changed`);
    for (const [why, n] of byMachine) if (n > 1) log(`${String(n)} plugins unmeasured by the machine (${why}); each is named above`);
    if (heldNoJack.size > 0) log(`${String(heldNoJack.size)} plugin${heldNoJack.size === 1 ? "" : "s"} left unmeasured by the machine (${NO_JACK_SERVER}) not measured again: no JACK server appeared and nothing else they need changed (${preconditionNow()})`);
    const [only] = byMachine.size === 1 ? [...byMachine] : [];
    const machineFailure = only !== undefined && only[1] === measuredHere ? only[0] : undefined;
    if (machineFailure !== undefined) log(`every plugin this run measured was left unmeasured by the machine (${machineFailure}): the run failed`);
    if (migratedRecords.length > 0) log(`${String(migratedRecords.length)} record${migratedRecords.length === 1 ? "" : "s"} recorded as elf-load/1 from file/1 digests that are the installed files', none measured; the old rows are kept`);
    if (refusedRecords.length > 0) log(`${String(refusedRecords.length)} record${refusedRecords.length === 1 ? "" : "s"} refused by the store's writer, each skipped: ${refusedRecords.join(", ")}`);
    return {
      ...count,
      ...(refusedRecords.length === 0 ? {} : { refusedRecords }),
      ...(migratedRecords.length === 0 ? {} : { migrated: migratedRecords.length }),
      ...(machineFailure === undefined ? {} : { machineFailure }),
      seconds: (Date.now() - started) / 1000,
      ...(fresh.refreshed.length === 0 ? {} : { refreshed: fresh.refreshed.length }),
    };
  }
}

/** The end of a run that measures nothing: what it refreshed. plugin-hostd reads the pins from the qualification store, so
 * nothing is written for it and nothing is sent to it (plugin-hostd's spec of 2026-11-28, pins from the store). */
function sendRefreshed(_settings: SyncSettings, _state: SyncState, refreshed: number, started: number, _log: (line: string) => void): Promise<SyncSummary> {
  const zero = { qualified: 0, skipped: 0, refused: 0, crashed: 0, hung: 0, unmeasured: 0, distributed: 0 };
  return Promise.resolve({ ...zero, seconds: (Date.now() - started) / 1000, ...(refreshed === 0 ? {} : { refreshed }) });
}

/** What a failed descriptor pass says: plainly, once, when the lilv binding is what is missing (a suite without python3-lilv). */
export function lv2DescriptorFailure(status: number | null, error: string | undefined, stderr: string): string {
  if (/No module named '?lilv/.test(stderr)) return "LV2 descriptors are not written: python3-lilv is not installed (install it, or the plugins are still qualified and pinned without descriptors)";
  return `LV2 descriptors not all written (${error ?? `exit ${String(status)}`}): ${stderr.trim().split("\n").slice(-3).join("; ")}`;
}

/**
 * At most this many LV2 plugins one `scan.py` process describes. The process holds every descriptor and catalog row it builds
 * until it ends, beside lilv's world of the whole search path, so a pass over a device's plugins in one process grows with the
 * device: on a Raspberry Pi 5 the pass over the 1 499 plugins a run carried over ended OOM-killed at the unit's cap
 * (2026-12-02). In batches, what one process holds is bounded by this number, whatever the device holds.
 */
export const LV2_DESCRIPTOR_BATCH = 50;

/**
 * The uris of a descriptor pass in batches of at most `size`, in their order, each uri once. A size that is not a whole number of
 * 1 or more is refused by name.
 */
export function descriptorBatches(uris: readonly string[], size: number = LV2_DESCRIPTOR_BATCH): string[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`descriptor batch size ${String(size)}: a whole number, 1 or more`);
  const once = [...new Set(uris)];
  const out: string[][] = [];
  for (let i = 0; i < once.length; i += size) out.push(once.slice(i, i + size));
  if (out.reduce((n, b) => n + b.length, 0) !== once.length) throw new Error("descriptor batches: a uri was lost or repeated");
  return out;
}

/**
 * The descriptors of the LV2 plugins qualified this run, in passes of the LV2 scanner of at most {@link LV2_DESCRIPTOR_BATCH}
 * plugins each, every pass under its own time; a failure is named, and the next batch still runs.
 */
function writeLv2Descriptors(ctx: SyncContext, uris: readonly string[]): void {
  if (uris.length === 0) return;
  const out = mkdtempSync(join(tmpdir(), "plugin-qualify-sync-scan-"));
  try {
    for (const batch of descriptorBatches(uris)) {
      const r = spawnSync(
        "python3",
        [join(toolsDir(), "scan.py"), "--descriptor-dir", ctx.settings.descriptorDir, "--out", join(out, "catalog.json"), ...batch],
        { encoding: "utf8", timeout: ctx.settings.budgetS * 1000 * Math.max(1, Math.ceil(batch.length / 10)), env: { ...ctx.env, LV2_PATH: ctx.settings.lv2Dirs.join(":") } },
      );
      if (r.status !== 0) ctx.log(lv2DescriptorFailure(r.status, r.error?.message, r.stderr ?? ""));
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
