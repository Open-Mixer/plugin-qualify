// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The sync compares each stored entry in its own scheme and carries a record of whole files' digests over to plugin-db's
 * `elf-load/1` when the installed files are the very ones it was measured on (plugin-qualification#224; the qualification store spec's
 * sections 3.8 and 3.9; owner rulings 2026-11-28/30: pins are the loaded segments, migrate, keep old, measure nothing).
 *
 * The files are ELF files (a minimal one written here: one PT_LOAD segment, then bytes the loader never maps), digested by the
 * real `pin_digest` (plugin-db's `pin.h`): nothing in this test hashes an ELF file itself. Without `native/build/pin_digest` the
 * arms skip, and fail on CI, which builds it.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, type TestContext } from "vitest";

import { storedFixture, writeFakeClap, FIXTURE_CLAP_ID } from "./distributed-records.support.js";
import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import type { QualificationRecord } from "./qualification-record.js";
import { QualificationStore, shadowKeyOf, type StoredRecord, type StoreRun } from "./qualification-store.js";
import { digestFiles, parseSyncArgs, pruneStale, recordedAsIs, requalifyQueue, resolveSyncSettings, runSync, summaryLine, type SyncEntry, type SyncItem, type SyncSettings, type SyncState } from "./qualify-sync.js";
import { fakeStore, type FakeStore } from "./store-fake.support.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const PIN_DIGEST = join(PKG, "native", "build", "pin_digest");
const scratch = mkdtempSync(join(tmpdir(), "elf-load-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CLASS = "test-class";

function needsPinDigest(ctx: TestContext): void {
  if (existsSync(PIN_DIGEST)) return;
  if (process.env["CI"]) throw new Error("native/build/pin_digest is missing: CI builds it with make -C native deps all");
  ctx.skip("native/build/pin_digest is missing: make -C native pin_digest");
}

/** A minimal ELF64 shared object: the header, one PT_LOAD program header covering itself and `code`, then `debug`, which no segment maps. */
function elf(code: string, debug = ""): Buffer {
  const body = Buffer.from(code);
  const h = Buffer.alloc(64);
  h.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  h.writeUInt16LE(3, 16); // ET_DYN
  h.writeUInt16LE(62, 18); // x86-64
  h.writeUInt32LE(1, 20);
  h.writeBigUInt64LE(64n, 32); // e_phoff
  h.writeUInt16LE(64, 52);
  h.writeUInt16LE(56, 54); // e_phentsize
  h.writeUInt16LE(1, 56); // e_phnum
  h.writeUInt16LE(64, 58);
  const ph = Buffer.alloc(56);
  ph.writeUInt32LE(1, 0); // PT_LOAD
  ph.writeUInt32LE(5, 4); // R+X
  const loaded = BigInt(64 + 56 + body.length);
  ph.writeBigUInt64LE(loaded, 32); // p_filesz
  ph.writeBigUInt64LE(loaded, 40); // p_memsz
  ph.writeBigUInt64LE(0x1000n, 48);
  return Buffer.concat([h, ph, body, Buffer.from(debug)]);
}

const pin = (path: string, args: string[] = []): string => execFileSync(PIN_DIGEST, [...args, path], { encoding: "utf8" }).split(" ")[0]!;
const elfLoad = (path: string): string => pin(path);
const whole = (path: string): string => pin(path, ["--scheme", "file/1"]);

/** A machine: a CLAP directory with one ELF `.clap`, an empty LV2 one, the state under `state/`. */
function machine(name: string, binary: Buffer): { root: string; clap: string; settings: SyncSettings; marker: string; env: Record<string, string> } {
  const root = join(scratch, name);
  const clap = join(root, "clap", "plate.clap");
  mkdirSync(dirname(clap), { recursive: true });
  writeFileSync(clap, binary);
  mkdirSync(join(root, "lv2"), { recursive: true });
  // a probe runner that says it was started: a record taken from the store never starts one
  const marker = join(root, "runner-started");
  const runner = join(root, "probe-runner");
  writeFileSync(runner, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`);
  chmodSync(runner, 0o755);
  const sp = splitPathFlags([
    "--clap-path", join(root, "clap"), "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
    "--descriptor-dir", join(root, "state", "descriptors"), "--state-file", join(root, "state", "sync.json"),
    "--budget-s", "5", "--host-class", CLASS,
  ]);
  const args = parseSyncArgs(sp.argv);
  if (!args.ok) throw new Error(args.error);
  const r = resolveSyncSettings(new Map(), args.args, {}, root, undefined, undefined, sp.run);
  if (!r.ok) throw new Error(r.error);
  return { root, clap, settings: r.settings, marker, env: { OMX_PROBE_RUNNER: runner, OMX_CLAP_QUALIFY: "/nonexistent" } };
}

const hostdStandIn = (uri: string) => {
  const path = uri.replace(/^clap:/, "").replace(/#.*$/, "");
  return { status: 0, stdout: `root ${dirname(path)}\nfile ${basename(path)}\n`, stderr: "" };
};

async function sync(m: { settings: SyncSettings; env: Record<string, string> }, fake: FakeStore) {
  const lines: string[] = [];
  const summary = await runSync(m.settings, { env: m.env, log: (l) => lines.push(l), qualificationStore: new QualificationStore("user", { run: fake.run }), pinFilesRun: hostdStandIn });
  if (summary === undefined) throw new Error("the run held no lock");
  return { summary, lines };
}

const measured = (s: { qualified: number; refused: number; crashed: number; hung: number; unmeasured: number }): number => s.qualified + s.refused + s.crashed + s.hung + s.unmeasured;
const puts = (fake: FakeStore): number => fake.calls.filter((c) => c.startsWith("write put")).length;

/** The record of the `.clap` as a device measured it before the schemes: every digest a whole file's, `file/1`, in the user layer. */
function seedFile1(fake: FakeStore, clap: string): StoredRecord {
  const stored = storedFixture(clap, { layer: "user", hostClass: CLASS });
  new QualificationStore("user", { run: fake.run }).put(shadowKeyOf(stored), stored.record);
  return stored;
}

describe("a record of whole files' digests, carried over to elf-load/1 (#224)", () => {
  it("(a) the installed file is the measured one: nothing is measured, one record of elf-load/1 is put under the new key, the old row stays", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine("a", elf("loaded code A", "debug A"));
    const fake = fakeStore();
    const old = seedFile1(fake, m.clap);
    expect(old.sha256).toBe(whole(m.clap));
    expect(elfLoad(m.clap)).not.toBe(whole(m.clap));
    const putsBefore = puts(fake);
    const { summary, lines } = await sync(m, fake);
    const uri = `clap:${m.clap}#${FIXTURE_CLAP_ID}`;
    expect(existsSync(m.marker), "the probe runner was started").toBe(false);
    expect(lines).toContain(`stored: ${uri}: its file/1 digests are the installed files'; recorded as elf-load/1, not measured`);
    expect([summary.distributed, summary.migrated, measured(summary)]).toEqual([1, 1, 0]);
    expect(summaryLine(summary)).toMatch(/distributed 1, recorded as elf-load\/1 1, /);
    expect(puts(fake) - putsBefore).toBe(1);
    const user = fake.user();
    expect(user).toHaveLength(2);
    const fresh = user.find((u) => u.sha256 !== old.sha256)!;
    expect(fresh.sha256).toBe(elfLoad(m.clap));
    expect(fresh.record.binary.sha256).toBe(elfLoad(m.clap));
    expect(fresh.record.binary.files).toEqual([{ path: "plate.clap", sha256: elfLoad(m.clap), scheme: "elf-load/1" }]);
    // the old row is kept, as it was: file/1, its key unchanged
    const kept = user.find((u) => u.sha256 === old.sha256)!;
    expect(kept.record.binary.files).toEqual([{ path: "plate.clap", sha256: whole(m.clap) }]);
    // the pin and the sync state carry the new digest and scheme
    const state = JSON.parse(readFileSync(m.settings.stateFile, "utf8")) as SyncState;
    const entry = Object.values(state.entries)[0]!;
    expect(entry.files.map((f) => [f.path, f.sha256, f.scheme])).toEqual([["plate.clap", elfLoad(m.clap), "elf-load/1"]]);
    expect(entry.plugins[0]!.record!.sha256).toBe(elfLoad(m.clap));
    expect(entry.plugins[0]!.pin!.integrity.files).toEqual([{ path: "plate.clap", sha256: elfLoad(m.clap), scheme: "elf-load/1" }]);
    expect(lines.filter((l) => /removed, its plugin is gone or changed/.test(l))).toEqual([]);
  });

  it("(d) a second run puts nothing, and the old row is still there after a run that starts from no state", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine("d", elf("loaded code D", "debug D"));
    const fake = fakeStore();
    seedFile1(fake, m.clap);
    await sync(m, fake);
    const afterFirst = puts(fake);
    const again = await sync(m, fake);
    expect([again.summary.skipped, again.summary.distributed, again.summary.migrated, measured(again.summary)]).toEqual([1, 0, undefined, 0]);
    expect(puts(fake)).toBe(afterFirst);
    // no state: both records are found, the carried-over one applies directly and the old one is not carried over again
    rmSync(m.settings.stateFile);
    const fresh = await sync(m, fake);
    expect([fresh.summary.distributed, fresh.summary.migrated, measured(fresh.summary)]).toEqual([1, undefined, 0]);
    expect(fresh.lines.filter((l) => /recorded as elf-load\/1/.test(l))).toEqual([]);
    expect(fake.user().map((u) => u.record.binary.files[0]!.scheme ?? "file/1").sort()).toEqual(["elf-load/1", "file/1"]);
    expect(existsSync(m.marker)).toBe(false);
  });

  it("(b) the installed file differs by a loaded byte: it is measured, and no record is carried over", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine("b", elf("loaded code B", "debug B"));
    const fake = fakeStore();
    seedFile1(fake, m.clap);
    writeFileSync(m.clap, elf("loaded code C", "debug B"));
    const { summary, lines } = await sync(m, fake);
    expect(lines).toContain(`stored: clap:${m.clap}#${FIXTURE_CLAP_ID}: binary differs`);
    expect(summary.migrated).toBeUndefined();
    expect(summary.distributed).toBe(0);
    expect(measured(summary)).toBeGreaterThan(0);
  });

  it("(c) a rebuild that differs only outside the loaded segments of an elf-load/1 record is taken, not measured", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine("c", elf("loaded code E", "debug E1"));
    const fake = fakeStore();
    const stored = storedFixture(m.clap, { layer: "user", hostClass: CLASS, edit: (doc) => doc });
    const digest = elfLoad(m.clap);
    const record = { ...stored.record, binary: { ...stored.record.binary, sha256: digest, files: [{ path: "plate.clap", sha256: digest, scheme: "elf-load/1" }] } };
    new QualificationStore("user", { run: fake.run }).put({ ...shadowKeyOf(stored), sha256: digest }, record);
    const before = whole(m.clap);
    writeFileSync(m.clap, elf("loaded code E", "debug E2, another build of the same loaded bytes"));
    expect(whole(m.clap)).not.toBe(before);
    expect(elfLoad(m.clap)).toBe(digest);
    const { summary, lines } = await sync(m, fake);
    expect(lines).toContain(`stored: clap:${m.clap}#${FIXTURE_CLAP_ID}: applied (store)`);
    expect([summary.distributed, summary.migrated, measured(summary)]).toEqual([1, undefined, 0]);
    expect(existsSync(m.marker)).toBe(false);
    expect(fake.user()).toHaveLength(1);
  });

  it("(D2) a row put by 0.23.2 to 0.23.4: scheme file/1 (stated by nothing) holding the elf-load/1 digest is carried over under its own key, not measured", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine("d2", elf("loaded code F", "debug F"));
    const fake = fakeStore();
    const stored = storedFixture(m.clap, { layer: "user", hostClass: CLASS });
    const digest = elfLoad(m.clap);
    const record = { ...stored.record, binary: { ...stored.record.binary, sha256: digest, files: [{ path: "plate.clap", sha256: digest }] } };
    new QualificationStore("user", { run: fake.run }).put({ ...shadowKeyOf(stored), sha256: digest }, record);
    const putsBefore = puts(fake);
    const { summary, lines } = await sync(m, fake);
    expect(existsSync(m.marker), "the probe runner was started").toBe(false);
    expect(lines).toContain(`stored: clap:${m.clap}#${FIXTURE_CLAP_ID}: its digests are the installed files' elf-load/1 ones, stated file/1; recorded as elf-load/1, not measured`);
    expect([summary.distributed, summary.migrated, measured(summary)]).toEqual([1, 1, 0]);
    expect(puts(fake) - putsBefore).toBe(1);
    expect(fake.user()).toHaveLength(1);
    expect(fake.user()[0]!.sha256).toBe(digest);
    expect(fake.user()[0]!.record.binary.files).toEqual([{ path: "plate.clap", sha256: digest, scheme: "elf-load/1" }]);
    const again = await sync(m, fake);
    expect([again.summary.skipped, again.summary.migrated, measured(again.summary)]).toEqual([1, undefined, 0]);
    rmSync(m.settings.stateFile);
    const fresh = await sync(m, fake);
    expect([fresh.summary.distributed, fresh.summary.migrated, measured(fresh.summary)]).toEqual([1, undefined, 0]);
    expect(fake.user()).toHaveLength(1);
  });

  it("a record of a plugin already carried over is not pruned by the plugin's next run, however the sync state stands", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine("prune", elf("loaded code P"));
    const fake = fakeStore();
    const old = seedFile1(fake, m.clap);
    await sync(m, fake);
    const state = JSON.parse(readFileSync(m.settings.stateFile, "utf8")) as SyncState;
    const store = new QualificationStore("user", { run: fake.run });
    // the state before names the old key (a run of before the carry-over), the state after the new one
    const key = Object.values(state.entries)[0]!.plugins[0]!.record!;
    const oldKey = { ...key, sha256: old.sha256 };
    const before: SyncState = { ...state, entries: { [Object.keys(state.entries)[0]!]: { ...Object.values(state.entries)[0]!, plugins: [{ ...Object.values(state.entries)[0]!.plugins[0]!, record: oldKey }] } } };
    expect(pruneStale({ descriptorDir: m.settings.descriptorDir }, store, before, state).filter((f) => f.includes(FIXTURE_CLAP_ID))).toEqual([]);
    expect(fake.user().map((u) => u.sha256).sort()).toEqual([old.sha256, key.sha256].sort());
    // another build's record of the plugin is still "other bytes" and is removed
    const other = join(m.root, "other", "plate.clap");
    writeFakeClap(other, "bytes of another build\n");
    const stranger = storedFixture(other, { layer: "user", hostClass: CLASS });
    store.put(shadowKeyOf(stranger), stranger.record);
    expect(pruneStale({ descriptorDir: m.settings.descriptorDir }, store, state, state)).toHaveLength(1);
    expect(fake.user().map((u) => u.sha256)).not.toContain(stranger.sha256);
    expect(fake.user()).toHaveLength(2);
  });
});

/**
 * The state a machine holds that has run a sync before the schemes: every digest of the entry, of its record's key and of its pin a whole
 * file's, none stating a scheme. Made from a state of today's, since the entry is otherwise the same.
 */
function downgradeState(stateFile: string, clap: string, measuredHere = false): void {
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as SyncState;
  const w = whole(clap);
  const old = (fs: { path: string; sha256: string; scheme?: string }[]) => fs.map(({ scheme: _s, ...f }) => ({ ...f, sha256: w }));
  const entries = Object.fromEntries(Object.entries(state.entries).map(([k, e]) => [k, { ...e, ...(measuredHere ? { distributed: undefined } : {}), files: old(e.files as never) as never, plugins: e.plugins.map((p) => ({ ...p, ...(p.record === undefined ? {} : { record: { ...p.record, sha256: w } }), ...(p.pin === undefined ? {} : { pin: { ...p.pin, integrity: { ...p.pin.integrity, files: old(p.pin.integrity.files as never) } } }) })) }]));
  writeFileSync(stateFile, `${JSON.stringify({ ...state, entries }, null, 1)}\n`);
}

describe("an entry recorded as it is, whose record still states file/1 (#224, found by the Pi proof)", () => {
  for (const layer of ["base", "user"] as const) {
    it(`a ${layer}-layer record of whole files' digests, a state that is the same bytes: recorded as elf-load/1, nothing measured, the state follows, and the next run changes nothing`, async (ctx) => {
      needsPinDigest(ctx);
      const m = machine(`owed-${layer}`, elf(`loaded code ${layer}`, `debug ${layer}`));
      const seeded = (): FakeStore => {
        const stored = storedFixture(m.clap, { layer, hostClass: CLASS });
        if (layer === "user") {
          const f = fakeStore();
          new QualificationStore("user", { run: f.run }).put(shadowKeyOf(stored), stored.record);
          return f;
        }
        return fakeStore({ base: [{ ...stored, set: "zynthian-vangelis" }] });
      };
      // the state of the machine as a sync before the schemes left it: made by a first run, then stated as it was
      await sync(m, seeded());
      downgradeState(m.settings.stateFile, m.clap, layer === "user");
      const fake = seeded();
      const old = fake.user().length === 0 ? fake.base[0]! : fake.user()[0]!;
      expect(old.sha256).toBe(whole(m.clap));
      const putsBefore = puts(fake);
      const { summary, lines } = await sync(m, fake);
      const uri = `clap:${m.clap}#${FIXTURE_CLAP_ID}`;
      expect(existsSync(m.marker), "the probe runner was started").toBe(false);
      expect(lines).toContain(`stored: ${uri}: its file/1 digests are the installed files'; recorded as elf-load/1, not measured`);
      expect(lines.some((l) => /1 record recorded as elf-load\/1/.test(l))).toBe(true);
      expect([summary.skipped, summary.distributed, summary.migrated, measured(summary)]).toEqual([0, 0, 1, 0]);
      expect(summaryLine(summary)).toMatch(/recorded as elf-load\/1 1, /);
      expect(puts(fake) - putsBefore).toBe(1);
      const fresh = fake.user().find((u) => u.sha256 !== old.sha256)!;
      expect(fresh.sha256).toBe(elfLoad(m.clap));
      expect(fresh.record.binary.files).toEqual([{ path: "plate.clap", sha256: elfLoad(m.clap), scheme: "elf-load/1" }]);
      if (layer === "user") expect(fake.user().find((u) => u.sha256 === old.sha256)!.record.binary.files).toEqual([{ path: "plate.clap", sha256: whole(m.clap) }]);
      const state = JSON.parse(readFileSync(m.settings.stateFile, "utf8")) as SyncState;
      const entry = Object.values(state.entries)[0]!;
      expect(entry.files.map((f) => [f.path, f.sha256, f.scheme])).toEqual([["plate.clap", elfLoad(m.clap), "elf-load/1"]]);
      expect(entry.plugins[0]!.record!.sha256).toBe(elfLoad(m.clap));
      expect(entry.plugins[0]!.pin!.integrity.files).toEqual([{ path: "plate.clap", sha256: elfLoad(m.clap), scheme: "elf-load/1" }]);
      expect(entry.distributed).toBe(layer === "base" ? "zynthian-vangelis" : undefined);
      const written = readFileSync(m.settings.stateFile, "utf8");
      const putsAfter = puts(fake);
      const again = await sync(m, fake);
      expect([again.summary.skipped, again.summary.distributed, again.summary.migrated, measured(again.summary)]).toEqual([1, 0, undefined, 0]);
      expect(puts(fake)).toBe(putsAfter);
      expect(readFileSync(m.settings.stateFile, "utf8")).toBe(written);
    });
  }

  // The three classes the Pi proof left behind (2026-12-02: 78 of other bytes, 12 of no record, 26 unmeasured at the source): the
  // record cannot be carried over, and plugin-hostd finds no record of the installed bytes, so the plugin is queued and measured.
  const unmigratable: { readonly name: string; readonly reason: string; readonly detail: RegExp; readonly store: (clap: string) => FakeStore }[] = [
    {
      name: "the installed file is not the one recorded (binary differs)",
      reason: "no-record",
      detail: /binary differs/,
      store: (clap) => {
        const other = fakeStore();
        const stored = storedFixture(clap, { layer: "user", hostClass: CLASS });
        const wrong = "ab".repeat(32);
        new QualificationStore("user", { run: other.run }).put({ ...shadowKeyOf(stored), sha256: wrong }, { ...stored.record, binary: { ...stored.record.binary, sha256: wrong, files: [{ path: "plate.clap", sha256: wrong }] } });
        return other;
      },
    },
    { name: "no record of these bytes for the class", reason: "no-record", detail: /no record of these bytes for the class test-class/, store: () => fakeStore() },
    {
      // the Pi's 38 timeouts: a record of every cell timed out by a judge from before the slow-load run lacks that step
      name: "the only record of these bytes timed out at every cell at the source, before the slow-load run",
      reason: "rules-newer",
      detail: /lacks the step slow-load/,
      store: (clap) => {
        const stored = storedFixture(clap, {
          layer: "base",
          hostClass: CLASS,
          edit: (doc) => {
            doc["grid"] = (doc["grid"] as { rate: number; quantum: number }[]).map((c) => ({ rate: c.rate, quantum: c.quantum, outcome: "probe.timeout" }));
            doc["steps"] = [{ step: "hash", outcome: "probe.ok", elapsedMs: 1 }, { step: "lifecycle", outcome: "probe.timeout", elapsedMs: 60000, detail: "the wall clock of 60 s passed; the process tree was killed" }];
            doc["run"] = { ...(doc["run"] as object), outcome: "probe.timeout", complete: false };
          },
        });
        // the run block the Pi's records of 2026-11 carry: scan, describe, probe, isolated; no slow-load step, which was not yet a step
        const run = { id: "20261106T025455Z-2fa219-aa01aad6", steps: [{ step: "scan", result: "ok" }, { step: "describe", result: "ok" }, { step: "probe", result: "probe.timeout" }, { step: "isolated", result: "isolated" }] };
        return fakeStore({ base: [{ ...stored, record: { ...stored.record, run }, set: "zynthian-vangelis" }] });
      },
    },
  ];
  for (const c of unmigratable) {
    it(`${c.name}: the queue names it (${c.reason}), the run measures it, and the log says why`, async (ctx) => {
      needsPinDigest(ctx);
      const m = machine(`owed-${c.reason}-${String(unmigratable.indexOf(c))}`, elf(`loaded code ${c.reason}`, `debug ${c.reason}`));
      const fake = fakeStore();
      seedFile1(fake, m.clap);
      await sync(m, fake);
      downgradeState(m.settings.stateFile, m.clap);
      const other = c.store(m.clap);
      const q = requalifyQueue(m.settings, { env: m.env, qualificationStore: new QualificationStore("user", { run: other.run }), pinFilesRun: hostdStandIn });
      expect(q.queued.map((x) => [x.reason, x.key]), q.lines.join("\n")).toEqual([[c.reason, `clap:${m.clap}`]]);
      expect(q.queued[0]!.detail).toMatch(c.detail);
      expect(q.queued[0]!.detail).toMatch(/cannot be carried over to elf-load\/1/);
      expect(existsSync(m.marker), "the queue measures nothing").toBe(false);
      // this machine has no scanner (OMX_CLAP_QUALIFY), so the measurement ends unmeasured before the runner: measured, not skipped, is the point
      const { summary, lines } = await sync(m, other);
      expect([summary.skipped, summary.migrated, measured(summary)], lines.join("\n")).toEqual([0, undefined, 1]);
      const said = lines.filter((l) => /not recorded as elf-load\/1/.test(l));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(c.detail);
      expect(said[0]).toMatch(new RegExp(`\\(${c.reason}\\); measured again$`));
    });
  }
});

describe("a stand-in reader of before the schemes (f)", () => {
  it("prints no scheme, and its entries read as file/1; a reader that has them prints it always", () => {
    const clap = join(scratch, "f", "plate.clap");
    writeFakeClap(clap);
    for (const [schemeless, want] of [[true, [undefined]], [false, ["file/1"]]] as const) {
      const fake = fakeStore({ schemeless });
      seedFile1(fake, clap);
      const raw = JSON.parse(fake.run("read", ["query", "--scope", "user", "--json"], undefined, {}).stdout.split("\n")[0]!) as { files: { scheme?: string }[] };
      expect(raw.files.map((x) => x.scheme)).toEqual(want);
      const results = new QualificationStore("user", { run: fake.run }).results({ format: "clap", hostClass: CLASS });
      expect([...new Set(results.flatMap((r) => r.files.map((x) => x.scheme)))]).toEqual(["file/1"]);
    }
  });

  it("the writer refuses a scheme that is not pin.h's, by name", () => {
    const clap = join(scratch, "f2", "plate.clap");
    writeFakeClap(clap);
    const stored = storedFixture(clap, { layer: "user", hostClass: CLASS });
    const bad = { ...stored.record, binary: { ...stored.record.binary, files: [{ path: "plate.clap", sha256: stored.sha256, scheme: "sha3/9" }] } };
    expect(() => new QualificationStore("user", { run: fakeStore().run }).put(shadowKeyOf(stored), bad)).toThrow(/file-scheme-unknown/);
  });
});

describe("(e) a record the sync measures states the scheme of every file it holds", () => {
  it("elf-load/1 on an ELF file, none on a file that is not (file/1 is the store's default)", async (ctx) => {
    needsPinDigest(ctx);
    const root = mkdtempSync(join(scratch, "e-"));
    const clap = join(root, "clap");
    mkdirSync(clap);
    mkdirSync(join(root, "lv2"));
    writeFileSync(join(clap, "multi.clap"), elf("loaded code M", "debug M"));
    writeFileSync(join(clap, "multi.clap.resources"), "resources the daemon names");
    writeFileSync(join(root, "scan.json"), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: join(clap, "multi.clap"), plugins: [{ id: "org.example.one", name: "one", vendor: "v", version: "1", description: "d", url: "u", features: ["audio-effect"], params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 }, latency: 0 }] }] }));
    writeFileSync(join(root, "probe.json"), readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8"));
    const script = (name: string, body: string): string => {
      const p = join(root, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
      return p;
    };
    const scanner = script("clap-qualify", `cat ${JSON.stringify(join(root, "scan.json"))}`);
    const interposer = join(root, "rt_interpose.so");
    writeFileSync(interposer, "");
    // the runner answers as the real probe does: the key is the binary's pin digest (plugin-db's, here pin_digest's)
    const runner = script(
      "probe-runner",
      `${DESCRIBE_STAND_IN}
while [ "$1" != "--out" ]; do shift; done; o="$2"; shift 2; while [ "\${1#--}" != "$1" ]; do shift 2; done; f="$1"; id="$2"
s=$(${JSON.stringify(PIN_DIGEST)} "$f" | cut -d" " -f1)
sed -e "s|\\"id\\": \\"org.example.plate\\"|\\"id\\": \\"$id\\"|" -e "s|/usr/lib64/clap/example-plate.clap|$f|" -e "s|356902794a4eec2122989e072271ef995968131145db918d9a3084ce582f244b|$s|g" -e "s|\\"example-plate.clap\\"|\\"$(basename "$f")\\"|g" ${JSON.stringify(join(root, "probe.json"))} > "$o"`,
    );
    const hostd = script("plugin-hostd", `while [ "$1" != "--pin-files" ]; do shift; done; u="$2"; p="\${u#clap:}"; p="\${p%#*}"; echo "root $(dirname "$p")"; echo "file $(basename "$p")"; echo "file multi.clap.resources"`);
    const env = { ...process.env, OMX_CLAP_QUALIFY: scanner, OMX_RT_INTERPOSE: interposer, OMX_PROBE_RUNNER: runner, PLUGIN_HOSTD: hostd } as Record<string, string>;
    const sp = splitPathFlags(["--config", "/dev/null", "--clap-path", clap, "--lv2-path", join(root, "lv2"), "--lv2-extra", "", "--descriptor-dir", join(root, "out", "descriptors"), "--state-file", join(root, "out", "state.json"), "--budget-s", "4", "--settle-s", "0", "--no-distributed"]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const fake = fakeStore();
    const lines: string[] = [];
    // every record the sync hands the writer: the pass judges the console's two tiers, and a tier whose pin plugin-hostd did not name
    // is written with the probe's own list (one file), which states its schemes too
    const sent: QualificationRecord[] = [];
    const run: StoreRun = (tool, a, input, e) => {
      if (tool === "write" && a[0] === "put") sent.push(JSON.parse(input!) as QualificationRecord);
      return fake.run(tool, a, input, e);
    };
    const summary = await runSync(r.settings, { qualificationStore: new QualificationStore("user", { run }), env, log: (l) => lines.push(l) });
    expect(summary?.qualified, lines.join("\n")).toBe(1);
    const record = sent.find((x) => x.binary.files.length === 2)!;
    for (const x of sent) expect(x.binary.files.find((f) => f.path === "multi.clap")!.scheme, "the ELF entry").toBe("elf-load/1");
    const digest = elfLoad(join(clap, "multi.clap"));
    expect(record.binary.sha256).toBe(digest);
    expect(record.binary.files).toEqual([
      { path: "multi.clap", sha256: digest, scheme: "elf-load/1" },
      { path: "multi.clap.resources", sha256: whole(join(clap, "multi.clap.resources")) },
    ]);
    for (const x of sent) for (const f of x.binary.files.filter((y) => y.path !== "multi.clap")) expect(Object.keys(f)).not.toContain("scheme");
  });
});

describe("a sync state of before the schemes (it states none)", () => {
  const item = (clap: string): SyncItem => ({ key: `clap:${clap}`, format: "clap", root: dirname(clap), files: [basename(clap)] });
  const entryOf = (clap: string, sha256: string, scheme?: string): SyncEntry => {
    const d = digestFiles(dirname(clap), [basename(clap)])![0]!;
    // the stat the digest was taken at is not the file's now (it was touched, or copied), so the digest is read again
    return { format: "clap", root: dirname(clap), files: [{ path: d.path, sha256, ...(scheme === undefined ? {} : { scheme }), size: d.size, mtimeMs: d.mtimeMs - 1000, ino: d.ino }], plugins: [], qualifiedAt: "2026-11-01T00:00:00.000Z", seconds: 1 };
  };

  it("an entry of a whole file's digest (0.23.1 and before) is the file when its whole file is the same, and not when a loaded byte moved", (ctx) => {
    needsPinDigest(ctx);
    const m = machine("state-whole", elf("loaded code S", "debug S"));
    const was = whole(m.clap);
    expect(recordedAsIs(item(m.clap), entryOf(m.clap, was)).same).toBe(true);
    // a digest of loaded segments (0.23.2 and 0.23.3), stated by none, is compared as it always was
    expect(recordedAsIs(item(m.clap), entryOf(m.clap, elfLoad(m.clap))).same).toBe(true);
    // an entry that states its scheme is compared in it: a whole-file digest named elf-load/1 is not the file's
    expect(recordedAsIs(item(m.clap), entryOf(m.clap, was, "elf-load/1")).same).toBe(false);
    expect(recordedAsIs(item(m.clap), entryOf(m.clap, was, "file/1")).same).toBe(true);
    writeFileSync(m.clap, elf("loaded code T", "debug S"));
    expect(recordedAsIs(item(m.clap), entryOf(m.clap, was)).same).toBe(false);
  });
});
