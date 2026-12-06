// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * What bounds a sweep's memory on a small machine (a Raspberry Pi 5 sweep over 1 425 plugins peaked at 874M to 1000M against
 * the unit's 1000M cap and was killed once in its descriptor pass, 2026-12-02): the LV2 descriptor pass runs in batches of a
 * bounded count, and the plugins' memory bound sits under the unit's cgroup cap with the sync's own share left free.
 */
import { describe, expect, it } from "vitest";

import { LV2_DESCRIPTOR_BATCH, descriptorBatches } from "./qualify-sync.js";
import { SYNC_OWN_MEMORY_BYTES, cgroupMemoryMax, defaultMemoryLimit } from "./memory-bound.js";

describe("the LV2 descriptor pass runs in batches", () => {
  it("of at most LV2_DESCRIPTOR_BATCH plugins each, every uri once and in order, whatever the device holds", () => {
    const uris = Array.from({ length: 2 * LV2_DESCRIPTOR_BATCH + 3 }, (_, i) => `urn:lv2:plugin-${String(i)}`);
    const batches = descriptorBatches(uris);
    expect(batches).toHaveLength(3);
    for (const b of batches) expect(b.length).toBeLessThanOrEqual(LV2_DESCRIPTOR_BATCH);
    expect(batches.flat()).toEqual(uris);
  });

  it("a uri named twice is described once; no uris is no batch; a size that is not a whole number of 1 or more is refused by name", () => {
    expect(descriptorBatches(["urn:a", "urn:b", "urn:a"], 2)).toEqual([["urn:a", "urn:b"]]);
    expect(descriptorBatches([])).toEqual([]);
    expect(() => descriptorBatches(["urn:a"], 0)).toThrow(/batch size 0/);
    expect(() => descriptorBatches(["urn:a"], 1.5)).toThrow(/batch size 1.5/);
  });
});

describe("the plugins' memory bound under the unit's cap", () => {
  const G = 2 ** 30;
  const M = 2 ** 20;
  const files = (map: Record<string, string>) => (path: string): string => {
    const text = map[path];
    if (text === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return text;
  };

  it("reads the smallest numeric memory.max from the process's cgroup up to the root; none set is none", () => {
    const own = "0::/system.slice/plugin-qualify-sync.service\n";
    expect(cgroupMemoryMax(files({ "/proc/self/cgroup": own, "/sys/fs/cgroup/system.slice/plugin-qualify-sync.service/memory.max": "1048576000\n", "/sys/fs/cgroup/system.slice/memory.max": "max\n" }))).toBe(1048576000);
    // a parent capped below the unit is the cap that holds
    expect(cgroupMemoryMax(files({ "/proc/self/cgroup": own, "/sys/fs/cgroup/system.slice/plugin-qualify-sync.service/memory.max": "1048576000\n", "/sys/fs/cgroup/system.slice/memory.max": "805306368\n" }))).toBe(805306368);
    expect(cgroupMemoryMax(files({ "/proc/self/cgroup": own, "/sys/fs/cgroup/system.slice/plugin-qualify-sync.service/memory.max": "max\n" }))).toBeUndefined();
    expect(cgroupMemoryMax(files({ "/proc/self/cgroup": "1:name=systemd:/\n" }))).toBeUndefined();
    expect(cgroupMemoryMax(files({}))).toBeUndefined();
  });

  it("is half the RAM with no cap, and under a cap no more than the cap less the sync's own share, half the cap at least", () => {
    expect(defaultMemoryLimit(4 * G, "none")).toBe(2 * G);
    // the Pi 5: half of 4 GB stood above the unit's cap; the bound now leaves the sync its share under the cap (1500M, the unit's MemoryMax)
    expect(defaultMemoryLimit(4 * G, 1500 * M)).toBe(1500 * M - SYNC_OWN_MEMORY_BYTES);
    expect(defaultMemoryLimit(4 * G, 1500 * M)).toBeLessThan(1500 * M);
    // a cap too small for the share still bounds the plugin at half the cap, never at nothing
    expect(defaultMemoryLimit(4 * G, 1000 * M)).toBe(500 * M);
    expect(defaultMemoryLimit(4 * G, 600 * M)).toBe(300 * M);
    // a cap above half the RAM changes nothing
    expect(defaultMemoryLimit(4 * G, 3 * G)).toBe(2 * G);
  });
});
