// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The memory bound of a run (#193). A sampler loading its library can take all of a small machine's memory; unbounded,
 * the kernel's out-of-memory killer ends it (or something else) and the run is a crash nobody can tell from a bug. So
 * every run is bounded: the runner's data limit (`--data-bytes`, `RLIMIT_DATA` on the measuring child), with the
 * interposer told to exit `MEMORY_BOUND_EXIT_STATUS` the moment an allocation is refused under it.
 *
 * A run is out of memory when one of its steps says the child exited with that status, or was killed by a `SIGKILL`
 * the runner did not send (its own deadline kill is `probe.timeout`, never `probe.crashed`): the kernel's killer.
 */
import { readFileSync } from "node:fs";
import { totalmem } from "node:os";

import type { ProbeOutput } from "./probe-output.js";
import { qualificationDomain } from "./qualification-domain.js";
import { MEMORY_BOUND_EXIT_STATUS, MEMORY_LIMIT_RAM_FRACTION } from "./qualify-declarations.js";
import { TEXT_CODE, type TextRef } from "./text-codes.js";
import { probeOutcome, probeSignal } from "./probe-domain.js";

/** How the bound is applied: the runner's data limit on the child. */
export const MEMORY_BOUND_MECHANISM = "rlimit-data";

/** How the bound was applied when the runner set it as its cgroup's `memory.max`, which its document says. */
export const MEMORY_CGROUP_MECHANISM = "cgroup-memory-max";

const OUTCOMES_ITEM = "QUALIFICATION_MEMORY_BOUND_OUTCOMES";

/** The outcome word of the domain in use, read at the first use and kept; a domain with no such word refuses, by the item. */
let held: { readonly domain: ReturnType<typeof qualificationDomain>; readonly word: string } | undefined;

/**
 * The outcome of a run, and of each of its cells, that outgrew the bound plugin-qualify put on it: the one word of
 * QUALIFICATION_MEMORY_BOUND_OUTCOMES of the qualification domain.
 */
export function probeOom(): string {
  const domain = qualificationDomain();
  if (held?.domain !== domain) {
    const words = domain.words(OUTCOMES_ITEM);
    if (words.length !== 1) throw new Error(`${OUTCOMES_ITEM}: the document holds ${words.length} words, and plugin-qualify writes one`);
    held = { domain, word: words[0] as string };
  }
  return held.word;
}

/** The runner's own outcome for a child the kernel killed at its cgroup's `memory.max`: the probe domain's word titled `probeMemoryLimit`. */
export const probeMemoryLimit = (): string => probeOutcome("probeMemoryLimit");

/** Whether an outcome says a run outgrew its memory limit, by either bound. */
export const isOutOfMemory = (outcome: string): boolean => outcome === probeOom() || outcome === probeMemoryLimit();

export interface MemoryBound {
  readonly bytes: number;
  readonly mechanism: typeof MEMORY_BOUND_MECHANISM;
}

const UNITS: Readonly<Record<string, number>> = { "": 1, K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };

/** `off`, a number of bytes, or one with a K, M, G or T suffix (powers of two: K is 2 ** 10 bytes). */
export function parseMemoryLimit(text: string): { ok: true; bytes: number | "off" } | { ok: false; error: TextRef } {
  const t = text.trim();
  if (t === "off") return { ok: true, bytes: "off" };
  const m = /^(\d+)([KMGT]?)(?:i?B)?$/i.exec(t);
  const bytes = m === null ? NaN : Number(m[1]) * UNITS[m[2]!.toUpperCase()]!;
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return { ok: false, error: { code: TEXT_CODE.memoryLimitUnread, args: { value: t } } };
  return { ok: true, bytes };
}

/**
 * What the sync keeps for itself under its unit's memory cap, beside the plugin under test: node with the state and the store's
 * user layer, the store's reader and writer, the descriptor writer. The plugins' bound leaves it free, so a plugin that outgrows
 * its bound is refused by the interposer under its own rlimit, never by the kernel's killer choosing a process of the unit.
 */
export const SYNC_OWN_MEMORY_BYTES = 512 * 2 ** 20;

const CGROUP_ROOT = "/sys/fs/cgroup";

/**
 * The memory cap of this process's cgroup (cgroup v2): the smallest numeric `memory.max` from its own group up to the root,
 * in bytes; `undefined` when none is set (`max` all the way), or without cgroup v2. The reader is a stand-in in tests.
 */
export function cgroupMemoryMax(readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): number | undefined {
  let own: string;
  try {
    own = /^0::(\/.*)$/m.exec(readFile("/proc/self/cgroup"))?.[1] ?? "";
  } catch {
    return undefined;
  }
  if (own === "") return undefined;
  let cap: number | undefined;
  const parts = own.split("/").filter((p) => p !== "");
  for (let depth = parts.length; depth >= 1; depth--) {
    let text: string;
    try {
      text = readFile(`${CGROUP_ROOT}/${parts.slice(0, depth).join("/")}/memory.max`).trim();
    } catch {
      continue;
    }
    if (!/^\d+$/.test(text)) continue;
    const bytes = Number(text);
    if (Number.isSafeInteger(bytes) && bytes > 0 && (cap === undefined || bytes < cap)) cap = bytes;
  }
  return cap;
}

/**
 * The default bound: `MEMORY_LIMIT_RAM_FRACTION` of the machine's RAM, and no more than the unit's memory cap less
 * {@link SYNC_OWN_MEMORY_BYTES} (half the cap at least, so a small cap still bounds the plugin and not nothing). On a Raspberry
 * Pi 5 with 4 GB the half, 2 GB, stood above the service's 1000M cap, so a plugin past the cap was killed by the kernel as the
 * unit, not refused under its rlimit (2026-12-02).
 */
export function defaultMemoryLimit(ramBytes: number = totalmem(), cgroupCap: number | "none" = cgroupMemoryMax() ?? "none"): number {
  const half = Math.floor(ramBytes * MEMORY_LIMIT_RAM_FRACTION);
  if (cgroupCap === "none") return half;
  const under = Math.max(cgroupCap - SYNC_OWN_MEMORY_BYTES, Math.floor(cgroupCap / 2));
  return Math.min(half, under);
}

/** The bound a setting names: `undefined` (the default), `off`, or a size. The cap is this process's cgroup's unless named (`"none"` for none). */
export function memoryBoundOf(setting: number | "off" | undefined, ramBytes?: number, cgroupCap?: number | "none"): MemoryBound | undefined {
  if (setting === "off") return undefined;
  return { bytes: setting ?? defaultMemoryLimit(ramBytes, cgroupCap), mechanism: MEMORY_BOUND_MECHANISM };
}

/** Whether a run under `bound` ended out of memory: the interposer's exit status, or a SIGKILL that was no deadline's. */
export function outOfMemory(output: ProbeOutput, bound: MemoryBound | undefined): boolean {
  if (output.run.outcome === probeMemoryLimit() || output.steps.some((s) => s.outcome === probeMemoryLimit())) return true;
  if (bound === undefined) return false;
  return output.steps.some((s) => s.exitStatus === MEMORY_BOUND_EXIT_STATUS || (s.signal === probeSignal("sigkill") && s.outcome === probeOutcome("probeCrashed")));
}
