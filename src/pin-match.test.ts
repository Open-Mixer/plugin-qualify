// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The pin: the key plus an exact match of the per-file SHA-256 set (the store spec's section 3.7, cases C1 to C3).
 * An installed item matches a stored record when the files it holds are exactly the record's list, hashed here, and for
 * a `.clap` its binary's path below the install root; where it is installed, the record's name, its set and the probe
 * columns decide nothing.
 */
import { describe, expect, it } from "vitest";

import { matchStored, pinOfStored, storedUri } from "./pin-match.js";
import type { StoredResult } from "./qualification-store.js";
import type { SyncItem } from "./qualify-sync.js";

const sha = (c: string): string => c.repeat(64);
/** plugin-hostd's pin list for the item, as the test says it is. */
const digestOf = (files: Record<string, string>) => Object.entries(files).map(([path, sha256]) => ({ path, sha256 }));

function result(over: Partial<StoredResult> & { files: { path: string; sha256: string }[]; format: "clap" | "lv2"; uri: string; binary_path: string }): StoredResult {
  return {
    layer: "base", sha256: over.files.find((f) => f.path === over.binary_path)!.sha256, offer: "default", host_class: "x86-64", set: "s1",
    layout_scheme: "omx-layout/1", layout_sha256: sha("9"), tested_version: "1.0", unpinnable: 0, rate: 48000, quantum: 512, outcome: "probe.ok",
    verdicts: [{ host: "omx-clap-host", rating: "suitable", deciding: null, measured: 1, qualified: 1 }],
    ...over,
  } as StoredResult;
}

const clapItem = (root: string): SyncItem => ({ key: `clap:${root}/x.clap`, format: "clap", root, files: ["x.clap"] });
const lv2Item = (files: string[]): SyncItem => ({ key: "lv2:urn:amp", format: "lv2", root: "/b/amp.lv2", files, uri: "urn:amp" });
const CELLS = [{ rate: 48000, quantum: 512 }];

describe("C1: the install root does not decide", () => {
  const r = result({ format: "clap", uri: "org.x.id", binary_path: "x.clap", files: [{ path: "x.clap", sha256: sha("a") }] });
  for (const root of ["/usr/lib/clap", "/usr/lib64/clap", "/usr/local/lib/clap", "/home/u/.clap"]) {
    it(`the same bytes under ${root} take the record`, () => {
      const m = matchStored([r], clapItem(root), "omx-clap-host", digestOf({ "x.clap": sha("a") }), CELLS);
      expect(m.status).toBe("applies");
    });
  }
  it("other bytes under the same name are another build, and are measured", () => {
    expect(matchStored([r], clapItem("/usr/lib/clap"), "omx-clap-host", digestOf({ "x.clap": sha("b") }), CELLS).status).toBe("ignored");
  });
});

describe("C2: one file differs", () => {
  const list = [{ path: "amp.so", sha256: sha("a") }, { path: "amp.ttl", sha256: sha("b") }, { path: "manifest.ttl", sha256: sha("c") }];
  const r = result({ format: "lv2", uri: "urn:amp", binary_path: "amp.so", files: list });
  const files = { "amp.so": sha("a"), "amp.ttl": sha("b"), "manifest.ttl": sha("c") };
  it("the exact set is taken", () => {
    expect(matchStored([r], lv2Item(["manifest.ttl", "amp.ttl", "amp.so"]), "omx-clap-host", digestOf(files), CELLS).status).toBe("applies");
  });
  it("a changed .ttl with the binary of the record is measured", () => {
    expect(matchStored([r], lv2Item(["manifest.ttl", "amp.ttl", "amp.so"]), "omx-clap-host", digestOf({ ...files, "amp.ttl": sha("d") }), CELLS).status).toBe("ignored");
  });
  it("a pin that holds one file MORE than the list is measured", () => {
    expect(matchStored([r], lv2Item(["manifest.ttl", "amp.ttl", "amp.so", "presets.ttl"]), "omx-clap-host", digestOf({ ...files, "presets.ttl": sha("e") }), CELLS).status).toBe("ignored");
  });
  it("a pin that holds one file FEWER (the list names a file the pin lacks) is measured", () => {
    expect(matchStored([r], lv2Item(["manifest.ttl", "amp.so"]), "omx-clap-host", digestOf({ "amp.so": sha("a"), "manifest.ttl": sha("c") }), CELLS).status).toBe("ignored");
  });
});

describe("C3: probe.sha256 decides nothing", () => {
  const r = result({ format: "lv2", uri: "urn:amp", binary_path: "amp.so", files: [{ path: "amp.so", sha256: sha("a") }, { path: "manifest.ttl", sha256: sha("c") }] });
  it("the record is taken with no probe column in the result at all, and the pin is built from the list, the layout and the version", () => {
    const item = lv2Item(["manifest.ttl", "amp.so"]);
    const m = matchStored([r], item, "omx-clap-host", digestOf({ "amp.so": sha("a"), "manifest.ttl": sha("c") }), CELLS);
    expect(m.status).toBe("applies");
    expect(Object.keys(r).filter((k) => /probe/.test(k))).toEqual([]);
    const pin = pinOfStored(item, r, "omx-clap-host");
    expect(pin?.uri).toBe("urn:amp");
    expect(pin?.integrity.files).toEqual([{ path: "amp.so", sha256: sha("a") }, { path: "manifest.ttl", sha256: sha("c") }]);
    expect(pin?.integrity.layout).toEqual({ scheme: "omx-layout/1", sha256: sha("9") });
    expect(pin?.integrity.version).toBe("1.0");
    expect(pin?.verdict).toBe("in-process");
  });
  it("an unpinnable record, or one with no layout, gives no whole pin", () => {
    const item = lv2Item(["manifest.ttl", "amp.so"]);
    expect(pinOfStored(item, { ...r, unpinnable: 1 }, "omx-clap-host")).toBeUndefined();
    expect(pinOfStored(item, { ...r, layout_scheme: null, layout_sha256: null }, "omx-clap-host")).toBeUndefined();
  });
});

describe("the cells and the verdict of the host", () => {
  const r = result({ format: "lv2", uri: "urn:amp", binary_path: "amp.so", files: [{ path: "amp.so", sha256: sha("a") }] });
  const item = lv2Item(["amp.so"]);
  const d = digestOf({ "amp.so": sha("a") });
  it("a record measured at another cell is passed over, naming the cells it holds", () => {
    const m = matchStored([r], item, "omx-clap-host", d, [{ rate: 96000, quantum: 128 }]);
    expect(m.status).toBe("ignored");
    expect((m as unknown as { lines: string[] }).lines.join("\n")).toContain("48000/512");
  });
  it("a record with no verdict for the host is passed over", () => {
    expect(matchStored([r], item, "jalv", d, CELLS).status).toBe("ignored");
  });
  it("a verdict the source could not measure is measured here", () => {
    const u = { ...r, verdicts: [{ host: "omx-clap-host", rating: "unknown", deciding: "probe.not-attempted", measured: 0, qualified: 0 }] };
    expect(matchStored([u as StoredResult], item, "omx-clap-host", d, CELLS).status).toBe("ignored");
  });
  it("no result for the plugin says nothing and is measured", () => {
    expect(matchStored([], item, "omx-clap-host", d, CELLS)).toEqual({ status: "none" });
  });
});

describe("the set compared is plugin-hostd's pin list, not the sync's own discovery (the store spec's section 3.7)", () => {
  // the record's list is what plugin-hostd named when it was written: a preset file beside the bundle's .ttl files
  const list = [{ path: "amp.so", sha256: sha("a") }, { path: "amp.ttl", sha256: sha("b") }, { path: "manifest.ttl", sha256: sha("c") }, { path: "presets.ttl", sha256: sha("d") }];
  const r = result({ format: "lv2", uri: "urn:amp", binary_path: "amp.so", files: list });
  const discovered = lv2Item(["manifest.ttl", "amp.ttl", "amp.so"]); // discovery does not know presets.ttl

  it("a record whose list holds the preset file applies when plugin-hostd's list does", () => {
    const m = matchStored([r], discovered, "omx-clap-host", list as never, CELLS);
    expect(m.status).toBe("applies");
  });

  it("is passed over when plugin-hostd's list lacks a file of the record, or holds one more, whatever discovery says", () => {
    const fewer = list.filter((f) => f.path !== "presets.ttl");
    expect(matchStored([r], discovered, "omx-clap-host", fewer as never, CELLS).status).toBe("ignored");
    expect(matchStored([r], discovered, "omx-clap-host", [...list, { path: "more.ttl", sha256: sha("e") }] as never, CELLS).status).toBe("ignored");
    expect(matchStored([r], discovered, "omx-clap-host", list.map((f) => (f.path === "presets.ttl" ? { ...f, sha256: sha("f") } : f)) as never, CELLS).status).toBe("ignored");
  });

  it("with no list from plugin-hostd nothing is taken: the plugin is measured", () => {
    expect(matchStored([r], discovered, "omx-clap-host", undefined as never, CELLS).status).toBe("ignored");
  });
});

describe("each stored entry is compared in its own scheme (the store spec's section 3.8)", () => {
  const item = lv2Item(["manifest.ttl", "amp.so"]);
  // the machine: the binary is ELF (its digest is elf-load/1, here `e`), the manifest is not (file/1, `c`)
  const now = [{ path: "amp.so", sha256: sha("e"), scheme: "elf-load/1" }, { path: "manifest.ttl", sha256: sha("c"), scheme: "file/1" }];
  const record = (files: { path: string; sha256: string; scheme?: string }[]): StoredResult => result({ format: "lv2", uri: "urn:amp", binary_path: "amp.so", files });
  const wholeOf = (digests: Record<string, string>, asked: (readonly string[])[] = []) => (words: readonly string[]) => {
    asked.push(words);
    return new Map(words.map((w) => [w, digests[w]!] as const));
  };

  it("an elf-load/1 entry is compared with the installed file's elf-load/1 digest, and the whole-file digest is never asked", () => {
    const asked: (readonly string[])[] = [];
    const m = matchStored([record([{ path: "amp.so", sha256: sha("e"), scheme: "elf-load/1" }, { path: "manifest.ttl", sha256: sha("c") }])], item, "omx-clap-host", now, CELLS, wholeOf({}, asked));
    expect(m.status).toBe("applies");
    expect(asked).toEqual([]);
    expect((m as { viaWhole: ReadonlyMap<string, readonly string[]> }).viaWhole.size).toBe(0);
  });

  it("a debug-only rebuild: the installed file's elf-load/1 digest is the record's, whatever its whole file is", () => {
    const m = matchStored([record([{ path: "amp.so", sha256: sha("e"), scheme: "elf-load/1" }, { path: "manifest.ttl", sha256: sha("c") }])], item, "omx-clap-host", now, CELLS, wholeOf({ "amp.so": sha("1") }));
    expect(m.status).toBe("applies");
  });

  it("a file/1 entry of an ELF file is compared with the installed file's whole-file digest, in one call for the files that need it", () => {
    const asked: (readonly string[])[] = [];
    const r = record([{ path: "amp.so", sha256: sha("w"), scheme: "file/1" }, { path: "manifest.ttl", sha256: sha("c"), scheme: "file/1" }]);
    const m = matchStored([r], item, "omx-clap-host", now, CELLS, wholeOf({ "amp.so": sha("w") }, asked));
    expect(m.status).toBe("applies");
    // the manifest is no ELF file: it has the one digest and is not hashed twice
    expect(asked).toEqual([["amp.so"]]);
    expect([...(m as { viaWhole: ReadonlyMap<string, readonly string[]> }).viaWhole.values()]).toEqual([["amp.so"]]);
  });

  it("a file/1 entry whose whole file is not the installed one is another build: ignored", () => {
    const r = record([{ path: "amp.so", sha256: sha("w"), scheme: "file/1" }, { path: "manifest.ttl", sha256: sha("c") }]);
    const m = matchStored([r], item, "omx-clap-host", now, CELLS, wholeOf({ "amp.so": sha("x") }));
    expect(m.status).toBe("ignored");
    expect((m as unknown as { lines: string[] }).lines.join("\n")).toContain("binary differs");
  });

  it("an elf-load/1 entry of a file that is not ELF now is never matched with its file/1 digest", () => {
    const r = record([{ path: "amp.so", sha256: sha("e"), scheme: "elf-load/1" }, { path: "manifest.ttl", sha256: sha("c"), scheme: "elf-load/1" }]);
    expect(matchStored([r], item, "omx-clap-host", now, CELLS, wholeOf({})).status).toBe("ignored");
  });

  it("with no way to read the whole file a file/1 entry of an ELF file is not matched", () => {
    const r = record([{ path: "amp.so", sha256: sha("w"), scheme: "file/1" }, { path: "manifest.ttl", sha256: sha("c") }]);
    expect(matchStored([r], item, "omx-clap-host", now, CELLS, () => undefined).status).toBe("ignored");
    expect(matchStored([r], item, "omx-clap-host", now, CELLS).status).toBe("ignored");
  });

  it("an entry that states no scheme is file/1: the reader of before the schemes says none (f)", () => {
    const r = record([{ path: "amp.so", sha256: sha("w") }, { path: "manifest.ttl", sha256: sha("c") }]);
    expect(matchStored([r], item, "omx-clap-host", now, CELLS, wholeOf({ "amp.so": sha("w") })).status).toBe("applies");
  });

  it("(D2) a file/1 entry holding the installed file's elf-load/1 digest matches directly, whatever it states, without the whole-file digest", () => {
    const asked: (readonly string[])[] = [];
    const r = record([{ path: "amp.so", sha256: sha("e"), scheme: "file/1" }, { path: "manifest.ttl", sha256: sha("c") }]);
    const m = matchStored([r], item, "omx-clap-host", now, CELLS, wholeOf({ "amp.so": sha("w") }, asked));
    expect(m.status).toBe("applies");
    expect(asked).toEqual([]);
  });

  it("the pin of a carried-over record states the schemes of its files", () => {
    const r = record([{ path: "amp.so", sha256: sha("e"), scheme: "elf-load/1" }, { path: "manifest.ttl", sha256: sha("c"), scheme: "file/1" }]);
    expect(pinOfStored(item, r, "omx-clap-host")?.integrity.files).toEqual([{ path: "amp.so", sha256: sha("e"), scheme: "elf-load/1" }, { path: "manifest.ttl", sha256: sha("c"), scheme: "file/1" }]);
  });
});

describe("storedUri — the uri a record\'s plugin has on this machine", () => {
  it("a CLAP is the installed file and the id, an LV2 its own uri", () => {
    expect(storedUri(clapItem("/usr/lib/clap"), { format: "clap", uri: "org.x.id" })).toBe("clap:/usr/lib/clap/x.clap#org.x.id");
    expect(storedUri(lv2Item(["amp.so"]), { format: "lv2", uri: "urn:amp" })).toBe("urn:amp");
  });

  it("a CLAP item that holds no file has no .clap to name and is refused; an LV2 item needs no file", () => {
    expect(() => storedUri({ ...clapItem("/usr/lib/clap"), files: [] }, { format: "clap", uri: "org.x.id" })).toThrow(/holds no file/);
    expect(storedUri(lv2Item([]), { format: "lv2", uri: "urn:amp" })).toBe("urn:amp");
  });
});
