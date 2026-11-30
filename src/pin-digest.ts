// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The digest a pin holds for a file, plugin-db's own: `native/pin-digest.c` (`pin_digest`) calls `<plugin-db/pin.h>`'s
 * `phd_pin_fd_digest`, `elf-load/1` of an ELF file (the segments the loader maps), `file/1` of every other (all its
 * bytes). Nothing here hashes a byte (owner rulings 2026-11-28 and 2026-11-30: pins are the loaded segments, and
 * plugin-qualify never reimplements the hash), so a record's file list is digested as the probe digests its key and as
 * the store and plugin-hostd compare it: a whole-file SHA-256 of an ELF binary is refused by the store's writer
 * (key-not-the-binary), as plugin-qualify#218's dry run was before this (run 46370972504).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import { PIN_DIGEST_TOOL_NAME } from "./qualify-declarations.js";
import { locateNativeTool } from "./tool-paths.js";

/** The digest of each of `paths`, in order, through `pin_digest` (its setting, else the native directories). Throws,
 * naming the tool, when it is not found or refuses a file. */
export function pinDigests(paths: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  if (paths.length === 0) return [];
  const tool = locateNativeTool(PIN_DIGEST_TOOL_NAME, env, existsSync);
  if (tool.path === undefined) throw new Error(`${PIN_DIGEST_TOOL_NAME} is not installed (${tool.setting}; looked in ${tool.looked.join(", ")})`);
  const r = spawnSync(tool.path, paths, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.error !== undefined || r.status !== 0) {
    throw new Error(`${PIN_DIGEST_TOOL_NAME}: ${r.error?.message ?? (r.stderr.trim().split("\n").pop() || `exit ${String(r.status)}`)}`);
  }
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  if (lines.length !== paths.length) throw new Error(`${PIN_DIGEST_TOOL_NAME}: ${lines.length} lines for ${paths.length} files`);
  return lines.map((line, i) => {
    const digest = line.slice(0, 64);
    if (!/^[0-9a-f]{64}$/.test(digest) || !line.endsWith(` ${paths[i]!}`)) throw new Error(`${PIN_DIGEST_TOOL_NAME}: ${JSON.stringify(line)} is not the line of ${paths[i]!}`);
    return digest;
  });
}
