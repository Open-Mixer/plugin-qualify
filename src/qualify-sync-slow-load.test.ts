// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The slow-load run (2026-12-02): a plugin that times out under the budget before its child instantiates it is run once more,
 * one cell under SLOW_LOAD_FACTOR times the budget. One that instantiates then is a slow load, measured whole under the longer
 * clock; one that times out again is a hang, recorded as the first pass. On the Raspberry Pi 5 38 plugins (FluidPlug's 25,
 * ZamVerb, mbeq, Pianoteq...) were recorded `probe.timeout` with no `instantiate` step under the 60 s budget. The scanner, the
 * probe runner, plugin-hostd and `python3` are stand-ins (shell scripts), so the test needs no native build.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { SLOW_LOAD_FACTOR, parseSyncArgs, resolveSyncSettings, runSync, timedOutLoading, type SyncState } from "./qualify-sync.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import { QualificationStore } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";
import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";
import { readProbeOutput } from "./probe-output.js";
import { PROBE_INSTANTIATED_MARK_ENV } from "./qualify-declarations.js";

let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-slow-load-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SUCCESS = JSON.parse(readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8")) as Record<string, any>;

/** The success fixture as a run that timed out loading: every cell `probe.timeout`, the steps `hash` then `lifecycle` timed out, no `instantiate`. */
function timedOutDocument(): string {
  const doc = JSON.parse(JSON.stringify(SUCCESS)) as Record<string, any>;
  doc["grid"] = (doc["grid"] as { rate: number; quantum: number }[]).map((c) => ({ rate: c.rate, quantum: c.quantum, outcome: "probe.timeout" }));
  doc["steps"] = [
    { step: "hash", outcome: "probe.ok", elapsedMs: 36 },
    { step: "lifecycle", outcome: "probe.timeout", elapsedMs: 59989, detail: "the wall clock of 60 s passed; the process tree was killed" },
  ];
  doc["run"] = { ...doc["run"], outcome: "probe.timeout", complete: false };
  // laid out as the fixture file is: the runner stand-in's sed finds `"id": "org.example.plate"` with its space
  return JSON.stringify(doc, null, 2);
}

const plugin = (id: string) => ({
  id, name: id, vendor: "v", version: "1", description: "d", url: "u", features: ["audio-effect"],
  params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 }, latency: 0,
});

const BUDGET_S = 1;

/**
 * A machine with one `.clap` of one plugin and a probe runner that writes a timed-out document under the budget's wall clock and,
 * under any longer one, the document `longer` names: the success fixture for a slow load, the timed-out one again for a hang.
 * Every `run` of the runner is appended to `calls`, its arguments one line. With `made` the runner's child leaves the
 * instantiated mark (native/instantiated-mark.h) before its document times out: a plugin made, then spinning in process().
 */
function machine(name: string, longer: "loads" | "hangs", made = false): { out: string; calls: string; settings: ReturnType<typeof resolveSyncSettings>; env: Record<string, string> } {
  const root = mkdtempSync(join(scratch, `${name}-`));
  const clap = join(root, "clap");
  const out = join(root, "out");
  const bin = join(root, "bin");
  mkdirSync(clap);
  mkdirSync(bin);
  mkdirSync(join(root, "lv2"));
  writeFileSync(join(clap, "slow.clap"), "bytes of a bundle that loads slowly");
  writeFileSync(join(root, "scan.json"), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: join(clap, "slow.clap"), plugins: [plugin("org.example.Slow")] }] }));
  writeFileSync(join(root, "success.json"), JSON.stringify(SUCCESS, null, 2));
  writeFileSync(join(root, "timeout.json"), timedOutDocument());
  const script = (dir: string, file: string, body: string): string => {
    const p = join(dir, file);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const scanner = script(root, "clap-qualify", `cat ${JSON.stringify(join(root, "scan.json"))}`);
  script(bin, "python3", `cat >/dev/null; exit 0`);
  const interposer = join(root, "rt_interpose.so");
  writeFileSync(interposer, "");
  const calls = join(root, "calls.log");
  const under = longer === "loads" ? "success.json" : "timeout.json";
  const runner = script(
    root,
    "probe-runner",
    `${DESCRIBE_STAND_IN}
echo "$*" >> ${JSON.stringify(calls)}
${made ? `[ -n "$${PROBE_INSTANTIATED_MARK_ENV}" ] && : > "$${PROBE_INSTANTIATED_MARK_ENV}"
` : ""}wall=""; prev=""; for a in "$@"; do if [ "$prev" = "--wall-s" ]; then wall="$a"; fi; prev="$a"; done
if [ "$wall" = "${String(BUDGET_S)}" ]; then doc=${JSON.stringify(join(root, "timeout.json"))}; else doc=${JSON.stringify(join(root, under))}; fi
while [ "$1" != "--out" ]; do shift; done; o="$2"; shift 2; while [ "\${1#--}" != "$1" ]; do shift 2; done; f="$1"; id="$2"
s=$(sha256sum "$f" | cut -d" " -f1)
sed -e "s|\\"id\\": \\"org.example.plate\\"|\\"id\\": \\"$id\\"|" -e "s|/usr/lib64/clap/example-plate.clap|$f|" -e "s|356902794a4eec2122989e072271ef995968131145db918d9a3084ce582f244b|$s|g" -e "s|\\"example-plate.clap\\"|\\"$(basename "$f")\\"|g" "$doc" > "$o"`,
  );
  const hostd = script(root, "plugin-hostd", `while [ "$1" != "--pin-files" ]; do shift; done; u="$2"; p="\${u#clap:}"; p="\${p%#*}"; echo "root $(dirname "$p")"; echo "file $(basename "$p")"`);
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, OMX_CLAP_QUALIFY: scanner, OMX_RT_INTERPOSE: interposer, OMX_PROBE_RUNNER: runner, PLUGIN_HOSTD: hostd } as Record<string, string>;
  const sp = splitPathFlags([
    "--config", "/dev/null", "--clap-path", clap, "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
    "--descriptor-dir", join(out, "descriptors"), "--state-file", join(out, "state.json"),
    "--budget-s", String(BUDGET_S), "--settle-s", "0", "--no-distributed", "--grid", "48000/128,96000/128",
  ]);
  const args = parseSyncArgs(sp.argv);
  if (!args.ok) throw new Error(args.error);
  return { out, calls, settings: resolveSyncSettings(new Map(), args.args, env, "/home/u", undefined, undefined, sp.run), env };
}

/** Each `run` the runner was given, in order: its wall clock and how many rates (cells of the grid at one quantum) it names. */
const runs = (calls: string): { readonly wall: number; readonly rates: number }[] =>
  readFileSync(calls, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("run "))
    .map((l) => ({ wall: Number(/--wall-s (\d+)/.exec(l)![1]), rates: /--rates (\S+)/.exec(l)![1]!.split(",").length }));

describe("the slow-load run", () => {
  const LONGER = BUDGET_S * SLOW_LOAD_FACTOR;

  it("a plugin that instantiates under the longer clock is a slow load: measured whole under it, qualified, and the log says so", async () => {
    const m = machine("loads", "loads");
    if (!m.settings.ok) throw new Error(m.settings.error);
    const lines: string[] = [];
    const summary = await runSync(m.settings.settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    const state = JSON.parse(readFileSync(join(m.out, "state.json"), "utf8")) as SyncState;
    const p = Object.values(state.entries).flatMap((e) => e.plugins).find((x) => x.uri.endsWith("#org.example.Slow"));
    expect(p?.outcome, lines.join("\n")).toBe("qualified");
    expect(summary).toMatchObject({ qualified: 1, hung: 0 });
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`org\\.example\\.Slow: timed out under ${String(BUDGET_S)} s before instantiating: a slow load or a hang; one cell once more under ${String(LONGER)} s`)));
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`org\\.example\\.Slow: instantiated under ${String(LONGER)} s: a slow load; measured whole under that clock`)));
    // the first pass under the budget over both rates (one run an offer), then one cell under the longer clock, then both rates under it
    const r = runs(m.calls);
    const budget = r.filter((x) => x.wall === BUDGET_S);
    const oneCell = r.filter((x) => x.wall === LONGER && x.rates === 1);
    const whole = r.filter((x) => x.wall === LONGER && x.rates === 2);
    expect(budget.length, readFileSync(m.calls, "utf8")).toBeGreaterThan(0);
    expect(budget.every((x) => x.rates === 2)).toBe(true);
    expect([oneCell.length, whole.length]).toEqual([budget.length, budget.length]);
    expect(r.slice(0, budget.length).every((x) => x.wall === BUDGET_S)).toBe(true);
    // the record holds the cells measured under the longer clock: a measured record, not the timed-out one, and the step says so
    const record = fake.user().find((u) => u.uri === "org.example.Slow")!.record;
    expect(record.measurements.grid.every((c) => c.outcome === "probe.ok")).toBe(true);
    expect(record.run?.steps).toContainEqual({ step: "slow-load", result: "instantiated", detail: `timed out before instantiating under ${String(BUDGET_S)} s; measured under ${String(LONGER)} s` });
  });

  it("a plugin that times out under the longer clock too is a hang: one cell was tried, the budget's run is what is recorded", async () => {
    const m = machine("hangs", "hangs");
    if (!m.settings.ok) throw new Error(m.settings.error);
    const lines: string[] = [];
    const summary = await runSync(m.settings.settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    expect(summary, lines.join("\n")).toMatchObject({ qualified: 0, hung: 1 });
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`org\\.example\\.Slow: timed out under ${String(LONGER)} s too; recorded as the run under ${String(BUDGET_S)} s`)));
    const r = runs(m.calls);
    const budget = r.filter((x) => x.wall === BUDGET_S);
    const longer = r.filter((x) => x.wall === LONGER);
    // the first pass ran both rates (one run an offer); the longer run one cell an offer, and never the grid again
    expect(budget.length, readFileSync(m.calls, "utf8")).toBeGreaterThan(0);
    expect(budget.every((x) => x.rates === 2)).toBe(true);
    expect(longer.length).toBe(budget.length);
    expect(longer.every((x) => x.rates === 1)).toBe(true);
    // the record is the budget's run, and its step says the longer clock was tried: a judge of today, not measured again for the step
    const record = fake.user().find((u) => u.uri === "org.example.Slow")!.record;
    expect(record.measurements.grid.every((c) => c.outcome === "probe.timeout")).toBe(true);
    expect(record.run?.steps).toContainEqual({ step: "slow-load", result: "timed-out", detail: `timed out before instantiating under ${String(BUDGET_S)} s and under ${String(LONGER)} s` });
  });

  it("a plugin whose child made an instance before the budget ran out hung in it: no longer run, recorded as the budget's run, no slow-load step (#245)", async () => {
    // the runner writes `instantiate` from the child's last line: a run killed at its wall clock has none whatever the plugin
    // reached, so only the child's mark says the plugin was made; without it the hanging fixture took the longer run as a load
    const m = machine("made-then-hangs", "hangs", true);
    if (!m.settings.ok) throw new Error(m.settings.error);
    const lines: string[] = [];
    const summary = await runSync(m.settings.settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    expect(summary, lines.join("\n")).toMatchObject({ qualified: 0, hung: 1 });
    expect(lines.filter((l) => l.includes("before instantiating"))).toEqual([]);
    const r = runs(m.calls);
    expect(r.length, readFileSync(m.calls, "utf8")).toBeGreaterThan(0);
    expect(r.every((x) => x.wall === BUDGET_S)).toBe(true);
    const record = fake.user().find((u) => u.uri === "org.example.Slow")!.record;
    expect(record.measurements.grid.every((c) => c.outcome === "probe.timeout")).toBe(true);
    expect((record.run?.steps ?? []).filter((s) => s.step === "slow-load")).toEqual([]);
  });

  it("timedOutLoading: every cell timed out and no instantiate step; a timeout after instantiating, or no run, is not that", () => {
    const timedOut = readProbeOutput(timedOutDocument());
    const ok = readProbeOutput(JSON.stringify(SUCCESS));
    if (!timedOut.ok || !ok.ok) throw new Error("the fixtures do not read");
    expect(timedOutLoading([{ judgment: { output: timedOut.output } }])).toBe(true);
    expect(timedOutLoading([{ judgment: { output: ok.output } }])).toBe(false);
    expect(timedOutLoading([{ judgment: { output: timedOut.output } }, { judgment: { output: ok.output } }])).toBe(false);
    expect(timedOutLoading([])).toBe(false);
    const instantiated = readProbeOutput(JSON.stringify({ ...JSON.parse(timedOutDocument()), steps: [{ step: "hash", outcome: "probe.ok", elapsedMs: 1 }, { step: "instantiate", outcome: "probe.ok", elapsedMs: 1 }, { step: "lifecycle", outcome: "probe.timeout", elapsedMs: 60000 }] }));
    if (!instantiated.ok) throw new Error("the fixture does not read");
    expect(timedOutLoading([{ judgment: { output: instantiated.output } }])).toBe(false);
    // the shape a real run killed at its wall clock has: no `instantiate` step, the child's mark the one sign it got that far
    expect(timedOutLoading([{ judgment: { output: timedOut.output }, instantiated: true }])).toBe(false);
    expect(timedOutLoading([{ judgment: { output: timedOut.output }, instantiated: false }])).toBe(true);
    expect(timedOutLoading([{ judgment: { output: timedOut.output }, instantiated: false }, { judgment: { output: timedOut.output }, instantiated: true }])).toBe(false);
  });
});
