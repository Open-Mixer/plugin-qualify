// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The digest a pin holds for a file, plugin-db's own: `native/pin-digest.c` (`pin_digest`) calls `<plugin-db/pin.h>`'s
 * `phd_pin_fd_digest`, `elf-load/1` of an ELF file (the segments the loader maps), `file/1` of every other (all its
 * bytes), and prints the scheme beside each digest. `pin_digest --scheme file/1` prints the whole-file digest of each file,
 * `phd_pin_fd_digest_file`: the digest every record held before the schemes, which a stored `file/1` entry is compared
 * with (the qualification store spec's section 3.8). Nothing here hashes a byte (owner rulings 2026-11-28 and 2026-11-30:
 * pins are the loaded segments, and plugin-qualify never reimplements the hash), so a record's file list is digested as the
 * probe digests its key and as the store and plugin-hostd compare it: a whole-file SHA-256 of an ELF binary is refused by
 * the store's writer (key-not-the-binary), as plugin-qualification#218's dry run was before this (run 46370972504).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { FILE_SCHEME_FILE, PIN_DIGEST_TOOL_NAME } from "./qualify-declarations.js";
import { iriPath } from "./lv2-loader.js";
import { locateNativeTool } from "./tool-paths.js";

/** A file's digest and the scheme it was taken in. */
export interface PinDigest {
  readonly sha256: string;
  readonly scheme: string;
}

const SCHEME = /^[a-z][a-z0-9-]*\/[0-9]+$/;

/**
 * The digest of each of `paths`, in order, with its scheme, through `pin_digest` (its setting, else the native directories):
 * each file's own scheme, or with `scheme: "file/1"` the whole-file digest of each. Throws, naming the tool, when it is not
 * found or refuses a file.
 */
export function pinDigestsOf(
  paths: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly scheme?: typeof FILE_SCHEME_FILE } = {},
): PinDigest[] {
  if (paths.length === 0) return [];
  const tool = locateNativeTool(PIN_DIGEST_TOOL_NAME, env, existsSync);
  if (tool.path === undefined) throw new Error(`${PIN_DIGEST_TOOL_NAME} is not installed (${tool.setting}; looked in ${tool.looked.join(", ")})`);
  const args = options.scheme === undefined ? [...paths] : ["--scheme", options.scheme, ...paths];
  const r = spawnSync(tool.path, args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.error !== undefined || r.status !== 0) {
    throw new Error(`${PIN_DIGEST_TOOL_NAME}: ${r.error?.message ?? (r.stderr.trim().split("\n").pop() || `exit ${String(r.status)}`)}`);
  }
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  if (lines.length !== paths.length) throw new Error(`${PIN_DIGEST_TOOL_NAME}: ${lines.length} lines for ${paths.length} files`);
  return lines.map((line, i) => {
    const sha256 = line.slice(0, 64);
    const scheme = line.slice(65, line.indexOf(" ", 65));
    if (!/^[0-9a-f]{64}$/.test(sha256) || line[64] !== " " || !SCHEME.test(scheme) || !line.endsWith(` ${scheme} ${paths[i]!}`) || (options.scheme !== undefined && scheme !== options.scheme)) {
      throw new Error(`${PIN_DIGEST_TOOL_NAME}: ${JSON.stringify(line)} is not the line of ${paths[i]!}`);
    }
    return { sha256, scheme };
  });
}

/** The digest of each of `paths` in its own scheme, the scheme dropped: for a caller that holds none (see {@link pinDigestsOf}). */
export function pinDigests(paths: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return pinDigestsOf(paths, env).map((d) => d.sha256);
}

/** The whole-file digest (`file/1`) of each of `paths`, in order: `pin_digest --scheme file/1`. */
export function wholeFileDigests(paths: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return pinDigestsOf(paths, env, { scheme: FILE_SCHEME_FILE }).map((d) => d.sha256);
}

/** One file of a set as it is on the machine: its pin word, its digest and the scheme the digest is in (none stated: compared as it is). */
export interface PinFileDigest {
  readonly path: string;
  readonly sha256: string;
  readonly scheme?: string;
}

/**
 * The file a pin word names under `root`: the path an IRI word decodes to (the pin keeps `libSurge%20XT.so`), else the word as
 * written when the decoded one is not there (a `.clap` with a % in its name). One rule for every digest of a set's files.
 */
export function pinFileOf(root: string, word: string): string {
  const decoded = join(root, iriPath(word));
  return existsSync(decoded) ? decoded : join(root, word);
}

/** The whole-file (`file/1`) digest of each word under `root`, one `pin_digest --scheme file/1` call; `undefined` when one cannot be read. */
export function wholeDigestsUnder(root: string, words: readonly string[]): Map<string, string> | undefined {
  if (words.length === 0) return new Map();
  try {
    const digests = wholeFileDigests(words.map((w) => pinFileOf(root, w)));
    return new Map(words.map((w, i) => [w, digests[i]!]));
  } catch {
    return undefined;
  }
}
