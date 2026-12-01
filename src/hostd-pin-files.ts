// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The files a pin holds, as plugin-hostd collects them (plugin-qualify#228). One definition of a plugin's files: the
 * daemon's, the list an add checks before it hashes them (`pins_check`), which `plugin-hostd --pin-files <uri>` prints
 * (plugin-hostd 0.15.0 and later). This module never works the list out itself: it runs the daemon on the device's LV2
 * directories, reads `root <dir>` and the `file <name>` lines, and hashes exactly those files.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pinDigestsOf, wholeFileDigests, type PinDigest } from "./pin-digest.js";
import { TEXT_CODE, type ReasonText } from "./text-codes.js";

/** The daemon binary, else `plugin-hostd` on the PATH. */
export const HOSTD_ENV = "PLUGIN_HOSTD";

export interface PinFilesRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The daemon is not installed. */
  readonly missing?: boolean;
}

/** One run of `plugin-hostd --pin-files <uri>` with `lv2_path` set to `lv2Dirs`. */
export type PinFilesRun = (uri: string, lv2Dirs: readonly string[], env: Readonly<Record<string, string | undefined>>) => PinFilesRunResult;

export const SPAWNED_PIN_FILES: PinFilesRun = (uri, lv2Dirs, env) => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-qualify-pin-files-"));
  try {
    const conf = join(dir, "plugin-hostd.conf");
    writeFileSync(conf, `lv2_path ${lv2Dirs.join(":")}\n`);
    const r = spawnSync(env[HOSTD_ENV] ?? "plugin-hostd", ["-c", conf, "--pin-files", uri], { encoding: "utf8", timeout: 30000, env: { ...env } });
    const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(missing ? { missing } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** One file of a pin as it is on the machine now: its word, its digest and the scheme the digest is in. */
export interface PinFileNow {
  readonly path: string;
  readonly sha256: string;
  readonly scheme?: string;
}

/** The file a pin word names under the root the daemon printed: a name is percent-encoded when the file's name needs it (Surge XT's libSurge%20XT.so). */
export const pinFilePath = (root: string, word: string): string => join(root, decodeURIComponent(word));

/** The whole-file (`file/1`) digest of each word of a pin under `root`, one `pin_digest --scheme file/1` call; `undefined` when one cannot be read. */
export function wholeFileDigestsOf(root: string, words: readonly string[]): Map<string, string> | undefined {
  if (words.length === 0) return new Map();
  try {
    const digests = wholeFileDigests(words.map((w) => pinFilePath(root, w)));
    return new Map(words.map((w, i) => [w, digests[i]!]));
  } catch {
    return undefined;
  }
}

export type PinFiles =
  | { readonly ok: true; readonly root: string; readonly files: readonly (PinFileNow & { readonly scheme: string })[] }
  | { readonly ok: false; readonly detail: ReasonText };

/**
 * The files plugin-hostd collects for `uri`, each hashed; why not, when it cannot say: one of this package's codes
 * (`reasonText` renders it), or the daemon's own last line as it wrote it.
 */
export function hostdPinFiles(
  uri: string,
  lv2Dirs: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  run: PinFilesRun = SPAWNED_PIN_FILES,
  digest: (paths: readonly string[]) => PinDigest[] = (paths) => pinDigestsOf(paths),
): PinFiles {
  const r = run(uri, lv2Dirs, env);
  if (r.missing) return { ok: false, detail: { code: TEXT_CODE.pinHostdNotInstalled } };
  if (r.status !== 0) {
    const why: ReasonText = r.stdout.startsWith("Usage:")
      ? { code: TEXT_CODE.pinHostdNoPinFiles }
      : r.stderr.trim().split("\n").pop() || { code: TEXT_CODE.pinHostdExited, args: { status: String(r.status) } };
    return { ok: false, detail: why };
  }
  let root: string | undefined;
  const names: string[] = [];
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("root ")) root = line.slice(5);
    else if (line.startsWith("file ")) names.push(line.slice(5));
  }
  if (root === undefined || names.length === 0) return { ok: false, detail: { code: TEXT_CODE.pinHostdNoRootOrFile } };
  try {
    // a name is the word of a pin, percent-encoded when the file's name needs it (Surge XT's libSurge%20XT.so): the pin
    // keeps it as written, the file is the name it decodes to, as the daemon opens it
    // each digested as the pin holds it, plugin-db's own (pin-digest.ts): elf-load/1 of an ELF file, file/1 of the rest
    const digests = digest(names.map((path) => pinFilePath(root!, path)));
    const files = names.map((path, i) => ({ path, sha256: digests[i]!.sha256, scheme: digests[i]!.scheme }));
    return { ok: true, root, files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
  } catch (e) {
    return { ok: false, detail: { code: TEXT_CODE.pinFileUnreadable, args: { error: e instanceof Error ? e.message : String(e) } } };
  }
}
