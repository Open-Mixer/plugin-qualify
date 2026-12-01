// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A record's files are digested as a pin holds them, plugin-db's own (pin-digest.ts), never as a whole-file SHA-256 of
 * an ELF binary: that is the digest the store's writer refused as key-not-the-binary (plugin-qualify#218, run
 * 46370972504). With pin_digest built the ELF digest is plugin-db's elf-load/1; with the tests' stand-in it is refused.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { pinDigests, pinDigestsOf, wholeFileDigests } from "./pin-digest.js";
import { digestFiles, fileSha256 } from "./qualify-sync.js";

const whole = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the digest a pin holds, plugin-db's own", () => {
  it("is all the bytes of a file that is not ELF (file/1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pin-digest-"));
    try {
      writeFileSync(join(dir, "manifest.ttl"), "@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n");
      expect(fileSha256(join(dir, "manifest.ttl"))).toBe(whole(join(dir, "manifest.ttl")));
      expect(digestFiles(dir, ["manifest.ttl"])![0]!.sha256).toBe(whole(join(dir, "manifest.ttl")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is never the whole-file SHA-256 of an ELF binary", () => {
    const elf = process.execPath;
    let got: string | undefined;
    try {
      got = pinDigests([elf])[0];
    } catch (e) {
      expect(String(e)).toMatch(/pin_digest/);
      return;
    }
    expect(got).toMatch(/^[0-9a-f]{64}$/);
    expect(got).not.toBe(whole(elf));
    expect(fileSha256(elf)).toBe(got);
  });

  it("states the scheme beside each digest, and --scheme file/1 gives the whole-file digest of any file, an ELF one too", () => {
    const dir = mkdtempSync(join(tmpdir(), "pin-digest-scheme-"));
    try {
      writeFileSync(join(dir, "manifest.ttl"), "@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n");
      expect(pinDigestsOf([join(dir, "manifest.ttl")])).toEqual([{ sha256: whole(join(dir, "manifest.ttl")), scheme: "file/1" }]);
      expect(wholeFileDigests([join(dir, "manifest.ttl"), process.execPath])).toEqual([whole(join(dir, "manifest.ttl")), whole(process.execPath)]);
      expect(pinDigestsOf([process.execPath], process.env, { scheme: "file/1" })).toEqual([{ sha256: whole(process.execPath), scheme: "file/1" }]);
      let own: ReturnType<typeof pinDigestsOf> | undefined;
      try {
        own = pinDigestsOf([process.execPath]);
      } catch {
        return; // the stand-in refuses an ELF file's own digest: only the real pin_digest takes it
      }
      expect(own[0]!.scheme).toBe("elf-load/1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the tool when it refuses a file", () => {
    expect(() => pinDigests(["/nonexistent/plugin.clap"])).toThrow(/pin_digest/);
  });
});
