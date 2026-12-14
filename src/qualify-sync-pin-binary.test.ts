// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A PIN LIST WITHOUT THE PLUGIN'S BINARY IS NO PIN OF IT (plugin-qualification#274).
 *
 * The Zynthian Pi 5 batch of 2026-12-05 had 20 records refused by the store's writer as `binary-not-in-files`: the
 * sync wrote each record with the list `plugin-hostd --pin-files` named and the binary the probe measured, and
 * plugin-hostd 0.23.9 named a list without that binary (plugin-hostd#445): the stereo mixer declares its `lv2:binary` in
 * its `rdfs:seeAlso` file, and eq10q's gate is rooted in `lv2-gtk-ui-bridge.lv2`, whose manifest names every eq10q URI.
 * All 20 are here (fixtures/zynthian-274/): each plugin's record as the Pi measured it and what plugin-hostd printed for it
 * there (17 eq10q plugins and drmr rooted in lv2-gtk-ui-bridge.lv2; dexed and the stereo mixer in their own bundle, the
 * binary missing). The record the sync puts must be one the writer takes (the stand-in's `refusalOf` is the store spec's
 * section 3.7), and the plugin gets no pin from such a list.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import type { PinEntry } from "./pins-file.js";
import type { QualificationRecord } from "./qualification-record.js";
import { QualificationStore, type ShadowKey } from "./qualification-store.js";
import { SYNC_STATE_SCHEMA, parseSyncArgs, recordToPut, refreshPins, resolveSyncSettings, withHostdFiles, type SyncState } from "./qualify-sync.js";
import { searchPathOf } from "./hostd-search-path.support.js";
import { fakeStore, refusalOf } from "./store-fake.support.js";
import { TEXT_CODE } from "./text-codes.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
interface Shape {
  readonly plugin: QualificationRecord["plugin"];
  readonly binary: { readonly path: string; readonly sha256: string; readonly files: readonly { path: string; sha256: string }[]; readonly layout: { scheme: string; sha256: string } };
  readonly hostdPinFiles: string;
}
const SHAPES = JSON.parse(readFileSync(join(PKG, "fixtures/zynthian-274/records.json"), "utf8")) as Record<string, Shape>;

function settings() {
  const args = parseSyncArgs([]);
  if (!args.ok) throw new Error(args.error);
  const none = join(PKG, "fixtures/zynthian-274/none");
  const r = resolveSyncSettings(new Map(), args.args, {}, PKG, undefined, () => "x86_64", searchPathOf([none], [none]));
  if (!r.ok) throw new Error(r.error);
  return r.settings;
}

/** The probe's own list of the record (its entries as the probe output names them: path and digest). */
const own = (s: Shape) => s.binary.files.map((f) => ({ path: f.path, sha256: f.sha256 }));

/** The record the run judged, as far as the writer's section 3.7 reads it: the probe's binary in the store's form. */
const recordOf = (s: Shape): QualificationRecord => ({ plugin: s.plugin, binary: { path: s.binary.path, sha256: s.binary.sha256, files: own(s), layout: s.binary.layout } }) as unknown as QualificationRecord;

/** The pin a judged run takes before plugin-hostd names its files: the probe's list. */
const probePin = (s: Shape): PinEntry => ({ uri: s.plugin.id, integrity: { files: own(s), layout: s.binary.layout } }) as unknown as PinEntry;

/** The sync's step on the Pi: plugin-hostd prints what it printed there. */
function step(s: Shape) {
  const lines: string[] = [];
  const ctx = {
    settings: settings(),
    env: {},
    log: (l: string) => lines.push(l),
    pinFilesRun: () => ({ status: 0, stdout: s.hostdPinFiles, stderr: "" }),
  };
  // each file plugin-hostd names hashes to the record's digest of it, as on the Pi (the bytes the probe measured)
  const digestOf = new Map(own(s).map((f) => [f.path, f.sha256]));
  const pin = withHostdFiles(ctx, probePin(s), recordOf(s).binary.path, (paths) => paths.map((p) => ({ sha256: digestOf.get(basename(p)) ?? "f".repeat(64), scheme: "file/1" })));
  return { pin, lines, record: recordToPut(recordOf(s), pin, own(s), undefined) };
}

describe("a pin list without the plugin's binary (#274, the 20 Zynthian records the store refused)", () => {
  it("the fixture is the 20 records the Pi's run refused as binary-not-in-files", () => {
    expect(Object.keys(SHAPES)).toHaveLength(20);
  });

  it.each(Object.keys(SHAPES))("%s: the record the sync puts holds its binary among its files, and the writer takes it", (name) => {
    const s = SHAPES[name]!;
    const { record } = step(s);
    expect(record.binary.files.map((f) => f.path)).toContain(record.binary.path);
    expect(refusalOf(record)).toBeUndefined();
  });

  it.each(Object.keys(SHAPES))("%s: the plugin gets no pin from that list, and the log names the binary by the code's sentence", (name) => {
    const s = SHAPES[name]!;
    const { pin, lines } = step(s);
    expect(pin).toBeUndefined();
    expect(lines).toEqual([`${s.plugin.id}: not pinned: plugin-hostd --pin-files named no ${s.binary.path}: a list without the plugin's binary is no pin of it`]);
    expect(TEXT_CODE.pinHostdNoBinary).toBe("qualify.pin.hostd-no-binary");
  });

  it("a list that holds the binary is the pin, plugin-hostd's files as it names them", () => {
    const s = SHAPES["stereo-mixer"]!;
    const whole = { ...s, hostdPinFiles: `${s.hostdPinFiles}file stereo-mixer.so\n` };
    const { pin, lines, record } = step(whole);
    expect(lines).toEqual([]);
    expect(pin?.integrity.files?.map((f) => f.path)).toEqual(["manifest.ttl", "stereo-mixer.so", "stereo-mixer.ttl"]);
    expect(refusalOf(record)).toBeUndefined();
  });
});

describe("the refresh of a pin, when plugin-hostd now names its list without the binary (#274)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-pin-binary-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("keeps the pin that holds the binary, and says why; the list without it is not taken", () => {
    const s = SHAPES["stereo-mixer"]!;
    // the bundle's two TTL files as bytes on disk (the refresh hashes what plugin-hostd names); the binary is the record's
    const dir = join(scratch, "stereo-mixer.lv2");
    mkdirSync(dir, { recursive: true });
    const digest = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return { path: name, sha256: createHash("sha256").update(text).digest("hex") };
    };
    const files = [digest("manifest.ttl", "<urn:m> a <urn:Plugin> .\n"), { path: s.binary.path, sha256: s.binary.sha256 }, digest("stereo-mixer.ttl", "<urn:t> a <urn:Plugin> .\n")];
    const key: ShadowKey = { sha256: s.binary.sha256, format: "lv2", uri: s.plugin.id, offer: "default", hostClass: "x86-64" };
    const fake = fakeStore({ validate: false });
    const store = new QualificationStore("user", { run: fake.run });
    store.put(key, { ...recordOf(s), binary: { ...recordOf(s).binary, files } } as QualificationRecord);
    const pin = { uri: s.plugin.id, integrity: { files, layout: s.binary.layout }, verdict: "in-process" } as unknown as PinEntry;
    const state = { schema: SYNC_STATE_SCHEMA, entries: { [`lv2:${dir}`]: { format: "lv2", root: dir, files, plugins: [{ uri: s.plugin.id, outcome: "qualified", pin, record: key }], qualifiedAt: "2026-12-05T00:00:00.000Z", seconds: 1 } } } as unknown as SyncState;
    const lines: string[] = [];
    const ctx = { settings: settings(), store, env: {}, log: (l: string) => lines.push(l), pinFilesRun: () => ({ status: 0, stdout: `root ${dir}\nfile manifest.ttl\nfile stereo-mixer.ttl\n`, stderr: "" }) };
    const { state: after, refreshed } = refreshPins(ctx, state);
    expect(refreshed).toEqual([]);
    expect(Object.values(after.entries)[0]!.plugins[0]!.pin!.integrity.files!.map((f) => f.path)).toContain(s.binary.path);
    expect(lines).toEqual([`${s.plugin.id}: pin files not refreshed: plugin-hostd --pin-files named no ${s.binary.path}: a list without the plugin's binary is no pin of it`]);
  });
});
