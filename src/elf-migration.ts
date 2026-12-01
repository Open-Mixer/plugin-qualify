// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A stored record of whole files' digests, carried over to plugin-db's `elf-load/1` (the qualification store spec's section
 * 3.8; owner ruling 2026-11-30: migrate, keep old, measure nothing). When the installed files are the very ones a record was
 * measured on (every `file/1` entry of an ELF file is the installed file's whole-file digest), the record holds for them
 * whatever the digest scheme: it is the SAME record with each such entry's `sha256` replaced by the installed file's
 * `elf-load/1` digest and its scheme stated, and its key (the binary entry's digest) following. Nothing is hashed here: the
 * digests are `pin_digest`'s (plugin-db's `pin.h`), handed in.
 */
import type { QualificationRecord } from "./qualification-record.js";
import { FILE_SCHEME_ELF_LOAD, FILE_SCHEME_FILE } from "./qualify-declarations.js";

type RecordFile = QualificationRecord["binary"]["files"][number];

/** The scheme an entry of a record states: its own, else `file/1`. */
export const recordFileScheme = (f: Pick<RecordFile, "scheme">): string => f.scheme ?? FILE_SCHEME_FILE;

/**
 * The record carried over: each entry of `words` (the pin words of the `file/1` entries that matched an ELF file) takes the
 * installed file's `elf-load/1` digest, `now` (plugin-hostd's pin list as it is on the machine), and the key follows the binary entry.
 * `undefined` when no entry changes.
 */
export function migratedRecord(record: QualificationRecord, words: readonly string[], now: readonly { readonly path: string; readonly sha256: string; readonly scheme?: string }[]): { readonly record: QualificationRecord; readonly sha256: string } | undefined {
  const changed = new Set(words);
  const files = record.binary.files.map((f) => {
    const n = now.find((d) => d.path === f.path);
    return changed.has(f.path) && recordFileScheme(f) === FILE_SCHEME_FILE && n?.scheme === FILE_SCHEME_ELF_LOAD ? { ...f, sha256: n.sha256, scheme: FILE_SCHEME_ELF_LOAD } : f;
  });
  if (files.every((f, i) => f === record.binary.files[i])) return undefined;
  const key = files.find((f) => f.path === record.binary.path)?.sha256 ?? record.binary.sha256;
  return { record: { ...record, binary: { ...record.binary, sha256: key, files } }, sha256: key };
}

/**
 * Whether `old` is the record `kept` was carried over from: the same measurement (plugin, probe output, binary) but for its files' digests, the same
 * paths, each the same digest in the same scheme or `file/1` in `old` and `elf-load/1` in `kept`, at least one of the second
 * kind. The sync keeps the old rows of a plugin it carried over (nothing is dropped), and prunes every other record of a kept
 * plugin that is not its own.
 */
export function migratedFrom(old: QualificationRecord, kept: QualificationRecord): boolean {
  if (old.binary.path !== kept.binary.path || old.binary.files.length !== kept.binary.files.length) return false;
  let moved = 0;
  for (let i = 0; i < old.binary.files.length; i++) {
    const a = old.binary.files[i]!;
    const b = kept.binary.files[i]!;
    if (a.path !== b.path) return false;
    if (a.sha256 === b.sha256 && recordFileScheme(a) === recordFileScheme(b)) continue;
    if (recordFileScheme(a) === FILE_SCHEME_FILE && recordFileScheme(b) === FILE_SCHEME_ELF_LOAD) moved++;
    else return false;
  }
  // the same measurement: its plugin, the binary but for its digests, and the probe output it judged (a record carried over is
  // judged again under today's rules, so its verdicts are not what the old row holds)
  const rest = (r: QualificationRecord): string => JSON.stringify([r.plugin, { ...r.binary, sha256: "", files: [] }, r.probe.sha256]);
  return moved > 0 && rest(old) === rest(kept);
}
