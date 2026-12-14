// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * HOST ADMISSION — a `mod-host` or `jalv` verdict is MEASURED by running the plugin under that host,
 * one admission per plugin, not judged from a declaration. mod-host: `add`, `remove` on
 * its socket, a fresh host after any death (`tools/mod-host-admit.mjs` does the run and prints what
 * happened; one line of JSON). jalv: `jalv -n <name> <uri>` headless, hosted when it is still alive
 * at the deadline. The classifiers here are pure: what the host answered goes in, a {@link HostAdmission}
 * with the deciding code comes out; the runs are injected, so a test replays recorded answers.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { qualificationDomain } from "./qualification-domain.js";
import { runCwd, withRunHome } from "./run-home.js";
import type { HostProfile } from "./host-profiles.js";
import { ADMIT_STEP_MS_ENV } from "./qualify-declarations.js";

/** The profile ids whose verdict is measured by a run. */
export const ADMITTED_HOSTS = ["mod-host", "jalv"] as const;
export type AdmittedHost = (typeof ADMITTED_HOSTS)[number];

/** The admitting host of a profile, or `undefined` when its verdict is judged from a declaration. */
export function admittedHostOf(profile: HostProfile): AdmittedHost | undefined {
  return ADMITTED_HOSTS.find((h) => h === profile.id);
}

/**
 * plugin-hostd's LV2 adapter, omx-clap-host: an LV2 plugin is run under it once, as under mod-host, and the record
 * carries the outcome as its own step (plugin-qualification#223). The run decides the omx-clap-host verdict of an LV2
 * plugin, the isolated tier, as a mod-host run decides mod-host's; a CLAP plugin's stays the measurement.
 */
export const ADAPTER_HOST = "omx-clap-host";

/** The profiles whose LV2 plugins run under that adapter: omx-clap-host, and the Pi boards it runs on (`host-profiles.ts`). */
export const ADAPTER_RUN_HOSTS: readonly string[] = [ADAPTER_HOST, "openmixer-pi-4gb", "openmixer-pi-8gb"];

/**
 * Whether this run decides the profile's verdict for a plugin of this format. A mod-host or jalv run always does, an
 * unmeasured one making the verdict unknown; the adapter's only when it measured, since the omx-clap-host verdict
 * otherwise stands on the measurement.
 */
export function runDecides(profile: HostProfile, format: string, admission: HostAdmission): boolean {
  return admittedHostOf(profile) !== undefined || (ADAPTER_RUN_HOSTS.includes(profile.id) && format === "lv2" && admission.measured);
}

/** What running the plugin under one host came to. */
export interface HostAdmission {
  readonly host: AdmittedHost | typeof ADAPTER_HOST;
  /** False when the host could not be run (not installed, no JACK client): there is no evidence either way. */
  readonly measured: boolean;
  readonly admitted: boolean;
  /** Why not: `<host>.resp-<n>`, `<host>.signal-<SIG>`, `mod-host.died-on-add`, `jalv.unknown-port-type`, `<host>.not-installed`, `<host>.no-jack-client`, … */
  readonly code?: string;
  readonly params: Readonly<Record<string, string | number>>;
}

type ProtocolHost = "mod-host" | typeof ADAPTER_HOST;
const admitted = (host: HostAdmission["host"]): HostAdmission => ({ host, measured: true, admitted: true, params: {} });
const refused = (host: HostAdmission["host"], code: string, params: HostAdmission["params"] = {}): HostAdmission => ({ host, measured: true, admitted: false, code, params });
const notInstalled = (host: HostAdmission["host"]): HostAdmission => ({ host, measured: false, admitted: false, code: adapterCode(host, "notInstalled"), params: {} });

/**
 * The kinds of a code this module composes, by the title they have in QUALIFICATION_ADAPTER_CODE_KINDS of the qualification
 * domain: the domain spells each as a word, and a code is `<host>.<word>`, with `-<parameter>` after it for a kind that takes one
 * (`resp` and `exit` an integer, `signal` a probe signal word, composed as plugin-hostd gives it).
 */
const ADAPTER_KIND_TITLES = [
  "resp",
  "signal",
  "diedOnAdd",
  "died",
  "noAnswer",
  "noJackClient",
  "notStarted",
  "notInstalled",
  "silentUnderNote",
  "levelUnmeasured",
  "silentNeedsContent",
  "admissionFailed",
  "unknownPortType",
  "exit",
  "noPrivateServer",
] as const;
export type AdapterKind = (typeof ADAPTER_KIND_TITLES)[number];
const KINDS_ITEM = "QUALIFICATION_ADAPTER_CODE_KINDS";

/** The kinds of the domain in use, read at the first use and kept; a domain short of one refuses, by the item and the kind. */
let kindWords: { readonly domain: ReturnType<typeof qualificationDomain>; readonly words: ReadonlyMap<string, string> } | undefined;
function kindWordOf(kind: AdapterKind): string {
  const domain = qualificationDomain();
  if (kindWords?.domain !== domain) {
    const words = new Map(domain.entries(KINDS_ITEM).map((e) => [e.title, e.word]));
    for (const t of ADAPTER_KIND_TITLES) if (!words.has(t)) throw new Error(`${KINDS_ITEM}: the document has no kind titled ${t}`);
    kindWords = { domain, words };
  }
  return kindWords.words.get(kind) as string;
}

/** The word the domain spells a kind as, for a caller that tests a code's end. */
export const adapterKindWord = (kind: AdapterKind): string => kindWordOf(kind);

/** A code: `<host>.<kind>`, or `<host>.<kind>-<parameter>` for a kind that takes one. */
export function adapterCode(host: string, kind: AdapterKind, parameter?: string | number): string {
  return `${host}.${kindWordOf(kind)}${parameter === undefined ? "" : `-${String(parameter)}`}`;
}

/** One command mod-host was sent and what came of it: its `resp` number, or how the host died. */
export interface ModHostStep {
  readonly cmd: "add" | "remove";
  readonly resp?: number;
  /** The signal that killed the host, or `exit` / `closed` when it went without one. */
  readonly died?: string;
}

/** What `tools/mod-host-admit.mjs` printed. */
export interface ModHostRun {
  readonly installed: boolean;
  /** False when the host never took a connection (omx-clap-host with no JACK server): no plugin was loaded. */
  readonly started?: boolean;
  readonly steps: readonly ModHostStep[];
  /**
   * An instrument under the adapter, played one held note at its JACK ports: the peak in linear magnitude, or why it could
   * not be read. Absent for a plugin that is no instrument, and for any plugin under mod-host.
   */
  /** `notes`: how many keys were played; a run from when one key was played has none. */
  readonly sound?: { readonly peak?: number; readonly notes?: number; readonly problem?: string; readonly content?: AdapterContent };
}

/**
 * The content an instrument declares it plays from (its `patch:writable` parameters of range `atom:Path`, `lv2ContentParams`)
 * and what came of giving each a short sample before the notes: `loaded` the host took, `refused` it did not (with its answer).
 */
export interface AdapterContent {
  readonly params: readonly string[];
  readonly loaded: readonly string[];
  readonly refused?: readonly string[];
}

/** At or under this magnitude (-120 dBFS) a held note is taken as digital silence: clap-qualify's own SILENCE. */
export const SILENT_PEAK = 1e-6;

/**
 * The codes of an adapter run that took the instrument and could not show it sounding. No record of an instrument that makes
 * no sound reads as qualified; but a sampler with nothing loaded is silent too, so this reads `unknown`, not refused: the
 * plugin stays loadable and its pin has no verdict word (`host-admission.test.ts`).
 */
export const adapterSilentCode = (): string => adapterCode(ADAPTER_HOST, "silentUnderNote");
export const adapterLevelUnmeasuredCode = (): string => adapterCode(ADAPTER_HOST, "levelUnmeasured");
/**
 * An instrument that declares content it plays from and stayed silent under the notes even so: the content could not be
 * given (the host refused the sample) or the sample did not reach the keys played. Its silence says nothing of the plugin,
 * so the note test is not observable for it: the run admits it, and the record names this code and the content (#318).
 * No other host is asked instead.
 */
export const adapterContentUnobservedCode = (): string => adapterCode(ADAPTER_HOST, "silentNeedsContent");

/** The run's content, as a reason's params carry it: the declared parameters, the ones loaded, the ones refused. */
function contentParams(content: AdapterContent): Record<string, string> {
  return {
    content: content.params.join(" "),
    loaded: content.loaded.join(" "),
    ...(content.refused === undefined || content.refused.length === 0 ? {} : { refused: content.refused.join("; ") }),
  };
}

/** The rating a run that did not admit the plugin gives its host's verdict. */
export function admissionRating(admission: HostAdmission): "unsuitable" | "unknown" {
  return !admission.measured || [adapterSilentCode(), adapterLevelUnmeasuredCode()].includes(admission.code ?? "") ? "unknown" : "unsuitable";
}

/**
 * ERR_JACK_CLIENT_CREATION and ERR_JACK_CLIENT_ACTIVATION (mod-host's host-errors.h): the add could not get a JACK client,
 * which says nothing of the plugin. omx-clap-host opens JACK at the first add since 0.26.1, so a host with no server answers these.
 */
const JACK_CLIENT_RESPS: readonly number[] = [-201, -202];

/** The name of the reason a run stops on when no JACK server answers: the admission cannot say anything of any plugin. */
export const NO_JACK_SERVER = "no JACK server";

/** The prefix of the private servers plugin-qualify starts and stops itself (`startPrivateJack`): never a server of the machine. */
const PRIVATE_SERVER_PREFIX = "omx-qualify-";

/**
 * What a JACK client started from this environment could reach now, as one line, read from the file system and starting
 * nothing (plugin-qualification#264): the server JACK_DEFAULT_SERVER names, every JACK2 server's socket directory under /dev/shm
 * (`jack_<name>_<uid>_<n>`, the private ones of this tool left out), and every PipeWire socket in the runtime directories a
 * PipeWire JACK client looks in (PIPEWIRE_RUNTIME_DIR, XDG_RUNTIME_DIR, /run/pipewire). A plugin left unmeasured for
 * {@link NO_JACK_SERVER} is measured again only when this line changes: a server appeared, or the client's settings moved.
 *
 * Pre: `env` is the environment the admissions run under; `shm` and `runDirs` are stand-ins in tests only.
 * Post: the same line for the same servers whatever order the directories list them in; nothing is spawned or written.
 */
export function jackServersSeen(env: Readonly<Record<string, string | undefined>>, shm = "/dev/shm", runDirs?: readonly string[]): string {
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const jack2 = list(shm)
    .map((n) => /^jack_(.+)_\d+_\d+$/.exec(n)?.[1])
    .filter((n): n is string => n !== undefined && !n.startsWith(PRIVATE_SERVER_PREFIX));
  const dirs = runDirs ?? [env["PIPEWIRE_RUNTIME_DIR"], env["XDG_RUNTIME_DIR"], "/run/pipewire"].filter((d): d is string => d !== undefined && d !== "");
  const pipewire = [...new Set(dirs)].flatMap((d) => ["pipewire-0", "pipewire-0-manager"].filter((s) => existsSync(join(d, s))).map((s) => join(d, s)));
  return [`default=${env["JACK_DEFAULT_SERVER"] ?? ""}`, `jack2=${[...new Set(jack2)].sort().join(",")}`, `pipewire=${pipewire.sort().join(",")}`].join(" ");
}

/**
 * The refusal to go on when an admission found no JACK client to have (`<host>.no-jack-client`): the server the host is
 * pointed at (the default one, or `JACK_DEFAULT_SERVER`) is not there, and every plugin would be recorded with the same
 * resp -201 as if it were the plugin's. `undefined` for any other run.
 */
export function noJackServerProblem(admission: HostAdmission | undefined): string | undefined {
  if (admission === undefined || admission.measured || !admission.code?.endsWith(`.${adapterKindWord("noJackClient")}`)) return undefined;
  return `${NO_JACK_SERVER}: ${admission.host} could not open a JACK client (resp ${String(admission.params["resp"] ?? "-201")}), so nothing is learned of any plugin; start the JACK server it is pointed at (JACK_DEFAULT_SERVER names it) and run again`;
}

/** The verdict of a run of a host that speaks mod-host's protocol: the first step that did not answer `resp 0` decides. */
export function classifyProtocolRun(host: ProtocolHost, run: ModHostRun): HostAdmission {
  if (!run.installed) return notInstalled(host);
  // the host never listened, so the plugin was never loaded: nothing was learned about it
  if (run.started === false) return { host, measured: false, admitted: false, code: adapterCode(host, "notStarted"), params: {} };
  for (const s of run.steps) {
    if (s.died !== undefined) {
      if (s.died.startsWith("SIG")) return refused(host, adapterCode(host, "signal", s.died), { step: s.cmd });
      return s.cmd === "add" ? refused(host, adapterCode(host, "diedOnAdd"), { how: s.died }) : refused(host, adapterCode(host, "died"), { step: s.cmd, how: s.died });
    }
    if (s.resp === undefined) return refused(host, adapterCode(host, "noAnswer"), { step: s.cmd });
    if (s.cmd === "add" && s.resp !== undefined && JACK_CLIENT_RESPS.includes(s.resp)) return { host, measured: false, admitted: false, code: adapterCode(host, "noJackClient"), params: { resp: s.resp } };
    // the host answers an error as a negative number (`resp -102`); the code carries its magnitude
    if (s.resp < 0) return refused(host, adapterCode(host, "resp", -s.resp), { step: s.cmd, resp: s.resp });
  }
  if (run.steps.length === 0) return refused(host, adapterCode(host, "noAnswer"));
  if (run.sound !== undefined) {
    const { peak, problem } = run.sound;
    if (peak === undefined) return { host, measured: true, admitted: false, code: adapterLevelUnmeasuredCode(), params: { problem: problem ?? "no figure" } };
    const notes: Record<string, number> = run.sound.notes === undefined ? {} : { notes: run.sound.notes };
    const content = run.sound.content;
    if (!(peak > SILENT_PEAK)) {
      if (content !== undefined && content.params.length > 0) return { host, measured: true, admitted: true, code: adapterContentUnobservedCode(), params: { peak, ...notes, ...contentParams(content) } };
      return { host, measured: true, admitted: false, code: adapterSilentCode(), params: { peak, ...notes } };
    }
    // it sounded on the content it was given: the record says which
    if (content !== undefined && content.loaded.length > 0) return { ...admitted(host), params: { peak, ...notes, ...contentParams(content) } };
  }
  return admitted(host);
}

/** The verdict of a mod-host run. */
export function classifyModHostRun(run: ModHostRun): HostAdmission {
  return classifyProtocolRun("mod-host", run);
}

/** What `jalv -n <name> <uri>` did in its window. */
export interface JalvRun {
  readonly installed: boolean;
  /** True when jalv was still running at the deadline and was stopped by the caller. */
  readonly stillRunning: boolean;
  readonly status: number | null;
  readonly signal: string | null;
  readonly stderr: string;
}

const UNKNOWN_PORT_TYPE = /Mandatory port "([^"]*)" has unknown type/;

/** The verdict of a jalv run: alive at the deadline is hosted; a signal, an unknown port type, or an exit is not. */
export function classifyJalvRun(run: JalvRun): HostAdmission {
  if (!run.installed) return notInstalled("jalv");
  if (run.stillRunning) return admitted("jalv");
  if (run.signal !== null) return refused("jalv", adapterCode("jalv", "signal", run.signal));
  const port = UNKNOWN_PORT_TYPE.exec(run.stderr)?.[1];
  if (port !== undefined) return refused("jalv", adapterCode("jalv", "unknownPortType"), { port });
  if (run.status !== 0 && run.status !== null) return refused("jalv", adapterCode("jalv", "exit", run.status));
  return admitted("jalv");
}

/** How long jalv must stay alive to count as hosting the plugin, in milliseconds. */
export const JALV_HOSTED_MS = 3000;
/** The wall clock of one whole mod-host admission, in milliseconds. */
export const MOD_HOST_ADMISSION_MS = 30000;

/**
 * The runs of one plugin under the installed hosts. `env` is the environment each host starts with: its `LV2_PATH`
 * must be the device's LV2 directories, the ones the host sees in use (plugin-qualification#224: a mod-host started with no
 * `LV2_PATH` sees only lilv's defaults and answers -101 for a plugin it runs every day).
 */
export interface AdmissionRuns {
  readonly modHost: (uri: string, env?: Readonly<Record<string, string | undefined>>) => ModHostRun;
  readonly jalv: (uri: string, env?: Readonly<Record<string, string | undefined>>) => JalvRun;
  /** The run under plugin-hostd's LV2 adapter; a set without it records no adapter step. */
  readonly adapter?: (uri: string, env?: Readonly<Record<string, string | undefined>>) => ModHostRun;
}

const MOD_HOST_ADMIT = fileURLToPath(new URL("../tools/mod-host-admit.mjs", import.meta.url));

/** The runs against the installed hosts. */
export const SPAWNED_ADMISSIONS: AdmissionRuns = {
  adapter(uri, env) {
    // two commands at the limit the pass gives each, and the tool's own start and end: it kills the host itself first
    const stepMs = Number(env?.[ADMIT_STEP_MS_ENV] ?? 0);
    const timeout = stepMs > 0 ? 2 * stepMs + 15000 : MOD_HOST_ADMISSION_MS;
    const r = spawnSync(process.execPath, [MOD_HOST_ADMIT, uri, ADAPTER_HOST], { encoding: "utf8", timeout, killSignal: "SIGKILL", env: withRunHome(env ?? process.env) });
    if (r.error !== undefined || r.status !== 0) {
      throw new Error(`${ADAPTER_HOST} admission of ${uri} gave no answer (${r.error?.message ?? `exit ${String(r.status)}`}): ${(r.stderr ?? "").trim()}`);
    }
    return JSON.parse(r.stdout) as ModHostRun;
  },
  modHost(uri, env) {
    const r = spawnSync(process.execPath, [MOD_HOST_ADMIT, uri], { encoding: "utf8", timeout: MOD_HOST_ADMISSION_MS, env: withRunHome(env ?? process.env) });
    if (r.error !== undefined || r.status !== 0) {
      throw new Error(`mod-host admission of ${uri} gave no answer (${r.error?.message ?? `exit ${String(r.status)}`}): ${(r.stderr ?? "").trim()}`);
    }
    return JSON.parse(r.stdout) as ModHostRun;
  },
  jalv(uri, env) {
    // SIGKILL at the deadline: jalv hosting some plugins ignores SIGTERM, and one stuck in jack_client_open never reaches
    // the loop that reads the flag TERM sets, so a TERM left spawnSync waiting with it (#187). Alive at the deadline is
    // all the verdict asks, so nothing is lost by not letting it exit cleanly. Killed, jalv never removes the state
    // directory it made with a relative mkdtemp("jalvXXXXXX"), so it starts in the run's scratch directory, which
    // goes when the run ends: never in the caller's working directory, a user's home when the run started there.
    const r = spawnSync("jalv", ["-n", "plugin-qualify", uri], { encoding: "utf8", timeout: JALV_HOSTED_MS, killSignal: "SIGKILL", input: "", cwd: runCwd(), env: withRunHome(env ?? process.env) });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { installed: false, stillRunning: false, status: null, signal: null, stderr: "" };
    return { installed: true, stillRunning: code === "ETIMEDOUT", status: r.status, signal: code === "ETIMEDOUT" ? null : r.signal, stderr: r.stderr ?? "" };
  },
};

/** One admission of `uri` under `host`, the host started with `env` (its `LV2_PATH` the device's LV2 directories). */
export function admitPlugin(
  host: AdmittedHost,
  uri: string,
  runs: AdmissionRuns = SPAWNED_ADMISSIONS,
  env?: Readonly<Record<string, string | undefined>>,
): HostAdmission {
  try {
    return host === "mod-host" ? classifyModHostRun(runs.modHost(uri, env)) : classifyJalvRun(runs.jalv(uri, env));
  } catch (e) {
    // the run itself broke: nothing was learned about the plugin, so nothing is rated
    return { host, measured: false, admitted: false, code: adapterCode(host, "admissionFailed"), params: { problem: e instanceof Error ? e.message : String(e) } };
  }
}

/** The run of an LV2 plugin under plugin-hostd's LV2 adapter, `undefined` when the runs have none (plugin-qualification#223). */
export function admitUnderAdapter(
  uri: string,
  runs: AdmissionRuns = SPAWNED_ADMISSIONS,
  env?: Readonly<Record<string, string | undefined>>,
): HostAdmission | undefined {
  if (runs.adapter === undefined) return undefined;
  try {
    return classifyProtocolRun(ADAPTER_HOST, runs.adapter(uri, env));
  } catch (e) {
    return { host: ADAPTER_HOST, measured: false, admitted: false, code: adapterCode(ADAPTER_HOST, "admissionFailed"), params: { problem: e instanceof Error ? e.message : String(e) } };
  }
}
