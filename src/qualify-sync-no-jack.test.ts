// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A MEASUREMENT THE MACHINE CANNOT MAKE IS RECORDED ONCE, AND MADE AGAIN ONLY WHEN WHAT IT NEEDS CHANGES (plugin-qualification#264).
 *
 * A test console, 2026-12-03: `plugin-qualify-sync --system` on a machine where no JACK server answers the system unit logged, for
 * every LV2 plugin, "unmeasured last run by the machine (no JACK server); measured again", then "stored: <uri>: binary
 * differs", then "unmeasured (qualify.sync.not-measured) ... as above", and started over: 2 056 "measured again" lines in
 * one run of 16 minutes. Two loops fed it. A bundle written into a plugin directory during the run sent the sync round its
 * pass loop again, and every plugin the machine had left unmeasured was measured again in that pass, though this very run
 * had just measured it. And across runs every such plugin was measured again on every run, the 15-minute timer's included,
 * although no JACK server had appeared. The "binary differs" line was true (the base held a record of other bytes of the
 * plugin) and repeated only because the plugin was measured again.
 *
 * A fake machine with no JACK server stands here: the LV2 adapter's add answers resp -201, as omx-clap-host does when it
 * gets no JACK client, and the admission is counted.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { storedFixture } from "./distributed-records.support.js";
import { NO_JACK_SERVER, jackServersSeen, type AdmissionRuns } from "./host-admission.js";
import { QualificationStore } from "./qualification-store.js";
import { machineRetry, parseSyncArgs, resolveSyncSettings, runSync, type Lv2Resolve, type SyncSettings, type SyncState } from "./qualify-sync.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import { fakeStore, type FakeStore } from "./store-fake.support.js";

const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-no-jack-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const URI = "urn:t:gate";
const CLASS = "test-class";

/** One LV2 bundle (manifest, TTL, binary) in lv2/, no CLAP, the state under state/. */
function machine(name: string): { root: string; lv2: string; bundle: string; settings: SyncSettings; resolve: Lv2Resolve } {
  const root = join(scratch, name);
  const lv2 = join(root, "lv2");
  const bundle = join(lv2, "gate.lv2");
  mkdirSync(bundle, { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(bundle, "gate.so"), "the installed binary's bytes");
  writeFileSync(join(bundle, "manifest.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<${URI}> a lv2:Plugin ; lv2:binary <gate.so> ; rdfs:seeAlso <gate.ttl> .\n`);
  writeFileSync(join(bundle, "gate.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n<${URI}> a lv2:Plugin ; lv2:minorVersion 1 ; lv2:microVersion 1 .\n`);
  const sp = splitPathFlags([
    "--lv2-path", lv2, "--lv2-extra", "", "--clap-path", join(root, "no-clap"), "--clap-extra", "",
    "--descriptor-dir", join(root, "state", "descriptors"), "--state-file", join(root, "state", "sync.json"),
    "--settle-s", "0", "--budget-s", "4", "--host-class", CLASS,
  ]);
  const args = parseSyncArgs(sp.argv);
  if (!args.ok) throw new Error(args.error);
  const r = resolveSyncSettings(new Map(), args.args, {}, root, undefined, undefined, sp.run);
  if (!r.ok) throw new Error(r.error);
  return { root, lv2, bundle, settings: r.settings, resolve: () => [{ uri: URI, bundle, binary: join(bundle, "gate.so") }] };
}

/** The hosts of a machine with no JACK server: the adapter's add gets no JACK client (resp -201); each admission counted. */
function noJackHosts(onAdmit: () => void = () => {}): { runs: AdmissionRuns; admitted: () => number } {
  let n = 0;
  const noClient = () => {
    n++;
    onAdmit();
    return { installed: true, steps: [{ cmd: "add" as const, resp: -201 }] };
  };
  return { runs: { adapter: noClient, modHost: noClient, jalv: () => ({ installed: false, hosted: false }) as never }, admitted: () => n };
}

/** A base record of other bytes of the plugin, as the test console's base held the fedora44 set's record of an earlier omx-plugins build. */
function otherBytesRecord(root: string): ReturnType<typeof storedFixture> {
  const earlier = join(root, "earlier.so");
  writeFileSync(earlier, "an earlier build's bytes");
  const r = storedFixture(earlier);
  return { ...r, format: "lv2", uri: URI };
}

async function sync(m: ReturnType<typeof machine>, fake: FakeStore, hosts: AdmissionRuns, precondition: () => string) {
  const lines: string[] = [];
  const summary = await runSync(m.settings, {
    env: {}, log: (l) => lines.push(l), qualificationStore: new QualificationStore("user", { run: fake.run }), lv2Resolve: m.resolve, admissions: hosts, precondition,
    pinFilesRun: () => ({ status: 0, stdout: `root ${m.bundle}\nfile gate.so\nfile gate.ttl\nfile manifest.ttl\n`, stderr: "" }),
  });
  if (summary === undefined) throw new Error("the run held no lock");
  return { summary, lines };
}

const measuredAgain = (lines: readonly string[]): number => lines.filter((l) => l.endsWith("; measured again")).length;
const binaryDiffers = (lines: readonly string[]): number => lines.filter((l) => l === `stored: ${URI}: binary differs`).length;

describe("a plugin the machine left unmeasured for want of a JACK server (#264)", () => {
  it("is measured once; the next run, with no JACK server appeared, measures nothing and says why in one line", async () => {
    const m = machine("once");
    const fake = fakeStore({ base: [otherBytesRecord(m.root)] });
    const hosts = noJackHosts();
    const first = await sync(m, fake, hosts.runs, () => "no server");
    expect(hosts.admitted()).toBe(1);
    expect(first.summary).toMatchObject({ unmeasured: 1, machineFailure: NO_JACK_SERVER });
    expect(binaryDiffers(first.lines)).toBe(1);
    const state = JSON.parse(readFileSync(m.settings.stateFile, "utf8")) as SyncState;
    expect(state.entries[`lv2:${URI}`]).toMatchObject({ unmeasuredWhile: "no server", plugins: [{ outcome: "unmeasured" }] });

    const second = await sync(m, fake, hosts.runs, () => "no server");
    // pass 2 of the machine measures nothing: no admission, no store question, no "measured again", no "binary differs"
    expect(hosts.admitted()).toBe(1);
    expect(second.summary).toMatchObject({ skipped: 1, unmeasured: 0, qualified: 0 });
    expect(second.summary.machineFailure).toBeUndefined();
    expect(measuredAgain(second.lines)).toBe(0);
    expect(binaryDiffers(second.lines)).toBe(0);
    expect(second.lines).toContain(`1 plugin left unmeasured by the machine (${NO_JACK_SERVER}) not measured again: no JACK server appeared and nothing else they need changed (no server)`);
  });

  it("is measured again once a JACK server appears, and again when its binary changes", async () => {
    const m = machine("precondition");
    const fake = fakeStore();
    const hosts = noJackHosts();
    let seen = "no server";
    await sync(m, fake, hosts.runs, () => seen);
    expect(hosts.admitted()).toBe(1);
    seen = "jack2=default";
    const appeared = await sync(m, fake, hosts.runs, () => seen);
    expect(hosts.admitted()).toBe(2);
    expect(appeared.lines).toContain(`lv2:${URI}: unmeasured last run by the machine (${NO_JACK_SERVER}); measured again`);
    await sync(m, fake, hosts.runs, () => seen);
    expect(hosts.admitted()).toBe(2);
    writeFileSync(join(m.bundle, "gate.so"), "the upgraded binary's bytes");
    await sync(m, fake, hosts.runs, () => seen);
    expect(hosts.admitted()).toBe(3);
  });

  it("a plugin directory that changes during the run sends it round again, and the plugin it measured is not measured again", async () => {
    const m = machine("within-run");
    const fake = fakeStore({ base: [otherBytesRecord(m.root)] });
    let changes = 0;
    // a bundle written beside it while it runs (the test console: the Dexed complement under /usr/local/lib/lv2), twice
    const hosts = noJackHosts(() => {
      if (changes < 2) writeFileSync(join(m.lv2, `written-during-the-run-${String(++changes)}`), "x");
    });
    let seen = "no server";
    const first = await sync(m, fake, hosts.runs, () => seen);
    expect(first.lines.filter((l) => l === "the plugin directories changed during the run; looking again")).toHaveLength(1);
    expect(hosts.admitted()).toBe(1);
    expect(binaryDiffers(first.lines)).toBe(1);
    // a server appeared: the next run measures it again, once, however often its pass loop goes round
    seen = "jack2=default";
    const second = await sync(m, fake, hosts.runs, () => seen);
    expect(second.lines.filter((l) => l === "the plugin directories changed during the run; looking again")).toHaveLength(1);
    expect(hosts.admitted()).toBe(2);
    expect(measuredAgain(second.lines)).toBe(1);
    expect(binaryDiffers(second.lines)).toBe(1);
  });
});

describe("what a plugin left unmeasured for want of a JACK server needs", () => {
  const noJack = { plugins: [{ uri: URI, outcome: "unmeasured" as const, code: "qualify.sync.not-measured", detail: `${NO_JACK_SERVER}: omx-clap-host could not open a JACK client (resp -201)` }] };

  it("decides the retry: held while it stands, retried when it moved or was never recorded; an errno is retried as before (#192)", () => {
    let reads = 0;
    const now = (v: string) => () => (reads++, v);
    expect(machineRetry({ ...noJack, unmeasuredWhile: "a" }, now("a"))).toBeUndefined();
    expect(machineRetry({ ...noJack, unmeasuredWhile: "a" }, now("b"))).toBe(NO_JACK_SERVER);
    expect(machineRetry(noJack, now("a"))).toBe(NO_JACK_SERVER);
    const before = reads;
    expect(machineRetry({ plugins: [{ uri: URI, outcome: "unmeasured", code: "qualify.sync.not-measured", detail: "cannot open /dev/shm/probe: EACCES" }] }, now("a"))).toBe("EACCES");
    expect(machineRetry({ plugins: [{ uri: URI, outcome: "qualified" }] }, now("a"))).toBeUndefined();
    // the precondition is read for a plugin of no JACK server only
    expect(reads).toBe(before);
  });

  it("is read from the file system: a JACK2 server's socket directory or a PipeWire socket moves it, this tool's private servers do not", () => {
    const root = mkdtempSync(join(scratch, "seen-"));
    const shm = join(root, "shm");
    const run = join(root, "run");
    mkdirSync(shm);
    mkdirSync(run);
    const none = jackServersSeen({}, shm, [run]);
    mkdirSync(join(shm, "jack_omx-qualify-77-48000-256_0_0"));
    writeFileSync(join(shm, "jack-shm-registry"), "");
    expect(jackServersSeen({}, shm, [run])).toBe(none);
    mkdirSync(join(shm, "jack_default_0_0"));
    const jack2 = jackServersSeen({}, shm, [run]);
    expect(jack2).not.toBe(none);
    expect(jack2).toContain("jack2=default");
    writeFileSync(join(run, "pipewire-0"), "");
    expect(jackServersSeen({}, shm, [run])).toContain(`pipewire=${join(run, "pipewire-0")}`);
    expect(jackServersSeen({ JACK_DEFAULT_SERVER: "omx" }, shm, [run])).toContain("default=omx");
  });
});
