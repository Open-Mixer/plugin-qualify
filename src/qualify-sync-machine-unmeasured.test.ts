// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A PLUGIN LEFT UNMEASURED BY THE MACHINE IS MEASURED AGAIN, AND A RUN THE MACHINE FAILED ENDS FAILED (#192 items 1, 2).
 *
 * The 2026-10-28 run wrote 998 unmeasured records for one reason of the machine, exited 0, and the next run skipped
 * every one because its files were unchanged. A plugin unmeasured by the machine (an EACCES, EPERM or ENOSPC, or a
 * measurement that wrote no document) is retried; a permanent reason of the plugin is not. A run where every plugin
 * it measured is unmeasured for one such reason says the reason once and ends failed.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { machineReason, parseSyncArgs, RECORD_LOST, recordLost, resolveSyncSettings, runSync, STORE_REFUSED, SYNC_CODE } from "./qualify-sync.js";
import { storedFixture, writeFakeClap } from "./distributed-records.support.js";
import { TEXT_CODE } from "./text-codes.js";
import { searchPathOf, splitPathFlags } from "./hostd-search-path.support.js";
import { QualificationStore, type StoreRun } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";
import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";

/** The qualification store of the test: a stand-in that follows the commands' documented interface. */
let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-machine-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PROBE = readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8");

const plugin = (id: string) => ({
  id, name: id, vendor: "v", version: "1", description: "d", url: "u", features: ["audio-effect"],
  params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 }, latency: 0,
});

function stands(ids: readonly string[]): { env: Record<string, string>; clap: string; out: string; flags: string[]; deny: string; touch: string; runs: () => number } {
  const root = mkdtempSync(join(scratch, "m-"));
  const clap = join(root, "clap");
  const out = join(root, "out");
  mkdirSync(clap);
  mkdirSync(join(root, "lv2"));
  writeFileSync(join(clap, "multi.clap"), "bytes of a bundle with several plugins");
  // a file beside the .clap that the daemon's stand-in names for its pins, which no probe output lists
  writeFileSync(join(clap, "multi.clap.resources"), "resources the daemon names");
  writeFileSync(join(root, "scan.json"), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: join(clap, "multi.clap"), plugins: ids.map(plugin) }] }));
  writeFileSync(join(root, "probe.json"), PROBE);
  const script = (name: string, body: string): string => {
    const p = join(root, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const scanner = script("clap-qualify", `cat ${JSON.stringify(join(root, "scan.json"))}`);
  const interposer = join(root, "rt_interpose.so");
  writeFileSync(interposer, "");
  // plugin-hostd-probe run ... --out FILE <file> <id>: the fixture's probe output, for that file and that id
  const runner = script(
    "probe-runner",
    `${DESCRIBE_STAND_IN}
echo x >> ${JSON.stringify(join(root, "runs"))}
if [ -e ${JSON.stringify(join(root, "touch"))} ] && [ ! -e ${JSON.stringify(join(clap, "written-during-the-run"))} ]; then echo x > ${JSON.stringify(join(clap, "written-during-the-run"))}; fi
if [ -e ${JSON.stringify(join(root, "deny"))} ]; then echo "cannot open /dev/shm/probe: EACCES" >&2; exit 2; fi
while [ "$1" != "--out" ]; do shift; done; o="$2"; shift 2; while [ "\${1#--}" != "$1" ]; do shift 2; done; f="$1"; id="$2"
s=$(sha256sum "$f" | cut -d" " -f1)
sed -e "s|\\"id\\": \\"org.example.plate\\"|\\"id\\": \\"$id\\"|" -e "s|/usr/lib64/clap/example-plate.clap|$f|" -e "s|356902794a4eec2122989e072271ef995968131145db918d9a3084ce582f244b|$s|g" -e "s|\\"example-plate.clap\\"|\\"$(basename "$f")\\"|g" ${JSON.stringify(join(root, "probe.json"))} > "$o"`,
  );
  // plugin-hostd --pin-files clap:<path>#<id>: the file and its directory, as the daemon's CLAP collector names them
  const hostd = script("plugin-hostd", `while [ "$1" != "--pin-files" ]; do shift; done; u="$2"; p="\${u#clap:}"; p="\${p%#*}"; echo "root $(dirname "$p")"; echo "file $(basename "$p")"; echo "file multi.clap.resources"`);
  return {
    env: { ...process.env, OMX_CLAP_QUALIFY: scanner, OMX_RT_INTERPOSE: interposer, OMX_PROBE_RUNNER: runner, PLUGIN_HOSTD: hostd } as Record<string, string>,
    clap,
    out,
    deny: join(root, "deny"),
    // present: the first probe writes a file into the CLAP directory, as a bundle written during a run does (#264)
    touch: join(root, "touch"),
    runs: () => (existsSync(join(root, "runs")) ? readFileSync(join(root, "runs"), "utf8").split("\n").filter((l) => l !== "").length : 0),
    flags: [
      "--config", "/dev/null", "--clap-path", clap, "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
      "--descriptor-dir", join(out, "descriptors"), "--state-file", join(out, "state.json"),
      "--budget-s", "4", "--settle-s", "0", "--no-distributed",
    ],
  };
}

describe("a plugin the machine left unmeasured (#192)", () => {
  it("a run where every plugin is unmeasured by one machine reason names each, says the reason once and carries it to the end", async () => {
    const m = stands(["a.one", "a.two"]);
    writeFileSync(m.deny, "");
    const sp = splitPathFlags(m.flags);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, m.env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const lines: string[] = [];
    const summary = await runSync(r.settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    expect(summary).toMatchObject({ unmeasured: 2, qualified: 0, machineFailure: "EACCES" });
    // every plugin is named by its key, one line each (#154); the machine's words are said once, on the first
    const named = lines.filter((l) => /: unmeasured \(/.test(l));
    expect(named).toHaveLength(2);
    for (const id of ["a.one", "a.two"]) expect(named.filter((l) => l.includes(`#${id}: unmeasured (`))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("cannot open /dev/shm/probe"))).toHaveLength(1);
    expect(named[1]).toMatch(/: unmeasured \(qualify\.sync\.not-measured\): by the machine \(EACCES\), as above$/);
    expect(lines).toContain("2 plugins unmeasured by the machine (EACCES); each is named above");
  });

  it("the next run measures them again although their files are unchanged", async () => {
    const m = stands(["b.one", "b.two"]);
    writeFileSync(m.deny, "");
    const sp = splitPathFlags(m.flags);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, m.env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    await runSync(r.settings, { qualificationStore: store(), env: m.env, log: () => {} });
    rmSync(m.deny);
    const again = await runSync(r.settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect(again).toMatchObject({ skipped: 0, qualified: 2 });
    expect(again?.machineFailure).toBeUndefined();
    const third = await runSync(r.settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect(third).toMatchObject({ skipped: 2, qualified: 0 });
  });

  it("a plugin directory that changes during the run sends it round again, and a plugin it measured is not measured again (#264)", async () => {
    const m = stands(["c.one"]);
    writeFileSync(m.deny, "");
    writeFileSync(m.touch, "");
    const sp = splitPathFlags(m.flags);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, m.env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const lines: string[] = [];
    const summary = await runSync(r.settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    expect(lines).toContain("the plugin directories changed during the run; looking again");
    // one measurement of the one plugin, the probe runner asked once: the second pass measured nothing
    const measures = m.runs();
    expect(summary).toMatchObject({ unmeasured: 1 });
    expect(lines.filter((l) => l.endsWith("; measured again"))).toEqual([]);
    expect(lines.filter((l) => /#c\.one: unmeasured \(/.test(l))).toHaveLength(1);
    // the next run measures it again, as #192 rules for an errno: once
    await runSync(r.settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect(m.runs()).toBe(2 * measures);
  });

  it("only the machine's reasons count: an errno, or a measurement that wrote no document", () => {
    const u = (code: string, detail?: string) => ({ outcome: "unmeasured" as const, code, ...(detail === undefined ? {} : { detail }) });
    expect(machineReason(u(SYNC_CODE.notMeasured, "probe exited 2 measuring x, and wrote no document: open: ENOSPC"))).toBe("ENOSPC");
    expect(machineReason(u(SYNC_CODE.notMeasured, "probe exited 2 measuring x, and wrote no document"))).toBe(TEXT_CODE.syncNoDocument);
    expect(machineReason(u(SYNC_CODE.notMeasured, "probe: no such plugin x"))).toBeUndefined();
    expect(machineReason(u(SYNC_CODE.notMeasured, "no JACK server: omx-clap-host could not open a JACK client (resp -201)"))).toBe("no JACK server");
    expect(machineReason(u("probe.limit.not-implemented"))).toBeUndefined();
    expect(machineReason({ outcome: "qualified" })).toBeUndefined();
  });
});

/**
 * A RECORD THE STORE'S WRITER REFUSES IS NO QUALIFICATION (#258). On the Zynthian Pi the writer refused Dexed's record
 * (binary-not-in-files), the run still wrote the plugin as qualified, and every later run skipped it: the store never held
 * a record of the new binary, and under first-use plugin-hostd held the plugin with no verdict. A refused record leaves
 * the plugin unmeasured, said with the writer's code, and the next run measures it again.
 */
describe("a record the store's writer refuses (#258)", () => {
  it("is never counted qualified: the plugin is unmeasured with the writer's code, and the next run measures it again", async () => {
    const m = stands(["c.one"]);
    const sp = splitPathFlags(m.flags);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, m.env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const refuse = join(m.out, "..", "refuse");
    writeFileSync(refuse, "");
    // the writer refuses every put while `refuse` exists, as the Pi's refused Dexed's record
    const run: StoreRun = (tool, a, input, env) =>
      tool === "write" && a[0] === "put" && existsSync(refuse)
        ? { status: 1, stdout: "", stderr: "plugin-qualification-db-write put: refused: binary-not-in-files: record: binary.path: 'multi.clap' is no entry of binary.files\n" }
        : fake.run(tool, a, input, env);
    const lines: string[] = [];
    const first = await runSync(r.settings, { qualificationStore: new QualificationStore("user", { run }), env: m.env, log: (l) => lines.push(l) });
    const why = `${STORE_REFUSED} (binary-not-in-files)`;
    expect(first, lines.join("\n")).toMatchObject({ qualified: 0, unmeasured: 1, machineFailure: why });
    // the pass writes a record per tier it judged, and the writer refused each
    expect(first!.refusedRecords!.length > 0 && first!.refusedRecords!.every((k) => k.startsWith("c.one ")), String(first!.refusedRecords)).toBe(true);
    expect(fake.user()).toEqual([]);
    const state = JSON.parse(readFileSync(r.settings.stateFile, "utf8")) as { entries: Record<string, { plugins: { outcome: string; code?: string; detail?: string; record?: unknown; pin?: unknown }[] }> };
    const [plugin] = Object.values(state.entries).flatMap((e) => e.plugins);
    expect(plugin).toMatchObject({ outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: why });
    expect(plugin!.record === undefined && plugin!.pin === undefined, "no record key and no pin of a record that is in no store").toBe(true);
    expect(lines.some((l) => l.includes("#c.one: unmeasured (qualify.sync.not-measured): ") && l.includes(why)), lines.join("\n")).toBe(true);
    rmSync(refuse);
    const again = await runSync(r.settings, { qualificationStore: new QualificationStore("user", { run }), env: m.env, log: () => {} });
    expect(again).toMatchObject({ skipped: 0, qualified: 1 });
    expect(again?.refusedRecords).toBeUndefined();
    expect(fake.user()).toHaveLength(1);
    const third = await runSync(r.settings, { qualificationStore: new QualificationStore("user", { run }), env: m.env, log: () => {} });
    expect(third).toMatchObject({ skipped: 1, qualified: 0 });
  });

  it("an entry an earlier run wrote qualified whose record is in no store is measured again once, then skipped", async () => {
    const m = stands(["d.one"]);
    const sp = splitPathFlags(m.flags);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, m.env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    expect(await runSync(r.settings, { qualificationStore: store(), env: m.env, log: () => {} })).toMatchObject({ qualified: 1 });
    // the state of a 0.23.4 run whose record the writer refused: the plugin qualified, its record key, no record
    const state = JSON.parse(readFileSync(r.settings.stateFile, "utf8")) as { entries: Record<string, { plugins: { outcome: string; record?: Parameters<QualificationStore["delete"]>[0] }[] }> };
    const keys = Object.values(state.entries).flatMap((e) => e.plugins.map((p) => p.record!));
    for (const k of keys) store().delete(k);
    expect(fake.user()).toEqual([]);
    const lines: string[] = [];
    const again = await runSync(r.settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    expect(again, lines.join("\n")).toMatchObject({ skipped: 0, qualified: 1 });
    expect(lines.some((l) => l.includes(RECORD_LOST)), lines.join("\n")).toBe(true);
    expect(fake.user().length > 0).toBe(true);
    expect(await runSync(r.settings, { qualificationStore: store(), env: m.env, log: () => {} })).toMatchObject({ skipped: 1, qualified: 0 });
  });

  it("a record of the entry's bytes in either layer, by its key or by a file's digest, is no loss; an entry taken from the store is never asked", () => {
    const clap = join(scratch, "lost", "plate.clap");
    const digest = writeFakeClap(clap);
    const key = { sha256: digest, format: "clap" as const, uri: "org.example.plate", offer: "default", hostClass: "test-class" };
    const entry = { plugins: [{ uri: "clap:x", outcome: "qualified" as const, record: key }], files: [{ path: "plate.clap", sha256: digest, size: 1, mtimeMs: 1, ino: 1 }] };
    const inBase = new QualificationStore("user", { run: fakeStore({ base: [storedFixture(clap)] }).run });
    expect(recordLost(entry, inBase)).toBeUndefined();
    // the record key of a scheme the store no longer keys by, and a file whose digest a base record has
    expect(recordLost({ ...entry, plugins: [{ ...entry.plugins[0]!, record: { ...key, sha256: "0".repeat(64) } }] }, inBase)).toBeUndefined();
    const empty = new QualificationStore("user", { run: fakeStore().run });
    expect(recordLost(entry, empty)).toBe(RECORD_LOST);
    expect(recordLost({ ...entry, distributed: "store" }, empty)).toBeUndefined();
    expect(recordLost({ ...entry, plugins: [{ uri: "clap:x", outcome: "refused" as const, record: key }] }, empty)).toBeUndefined();
  });

  it("the writer's refusal is a reason of the machine, said with its code", () => {
    const why = `${STORE_REFUSED} (binary-not-in-files)`;
    expect(machineReason({ outcome: "unmeasured", code: SYNC_CODE.notMeasured, detail: why })).toBe(why);
    expect(machineReason({ outcome: "qualified", detail: why })).toBeUndefined();
  });
});
