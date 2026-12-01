#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * TESTS ONLY: native/pin-digest.c's stand-in where the native tools are not built (the unit-test job builds none). It
 * answers `file/1`, all the bytes, for a file that is not ELF, which is plugin-db's rule for such a file, and REFUSES an
 * ELF file (but answers `--scheme file/1`, the whole-file digest of any file, as pin.h does): its digest is plugin-db's elf-load/1, which only the real pin_digest (pin.h) computes. src/test-setup.ts
 * names it in OMX_PIN_DIGEST when no pin_digest is built; never installed, never read by a program of the package.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

let files = process.argv.slice(2);
// `--scheme file/1 <file>...`: the whole-file digest of each file, ELF or not (what pin.h's phd_pin_fd_digest_file takes)
const whole = files[0] === "--scheme";
if (whole) {
  if (files[1] !== "file/1") {
    process.stderr.write("pin_digest: --scheme takes file/1 (the default digest is each file's own scheme)\n");
    process.exit(2);
  }
  files = files.slice(2);
}
if (files.length === 0) {
  process.stderr.write("usage: pin-digest-stand-in [--scheme file/1] <file>...\n");
  process.exit(2);
}
for (const f of files) {
  let bytes;
  try {
    bytes = readFileSync(f);
  } catch {
    process.stderr.write(`pin_digest: ${f}: cannot be opened\n`);
    process.exit(1);
  }
  if (!whole && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    process.stderr.write(`pin_digest: ${f}: an ELF file: the stand-in digests none, build native/ (pin_digest)\n`);
    process.exit(1);
  }
  process.stdout.write(`${createHash("sha256").update(bytes).digest("hex")} file/1 ${f}\n`);
}
