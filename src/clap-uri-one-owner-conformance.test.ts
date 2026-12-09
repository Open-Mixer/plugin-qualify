// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * ONE OWNER OF THE `urn:clap:` GRAMMAR AND OF THE PIN KEY (#291; openmixer-ops audits 2026-12-07 and 2026-12-09).
 *
 * The 2026-12-07 audit counted 13 hand copies of `urn:clap:<id>` in this package's sources and four copies of the
 * pin-key ternary `format === "clap" ? <clap key> : <id>`. The grammar now has one writer and one reader
 * (`clapUri`/`clapIdOf`/`pluginUri` in hosting-suitability.ts) and the pin key one function (`pinKeyOf` in
 * pins-file.ts). This file holds the count at zero: a new string literal of the prefix, or a new ternary choosing
 * the key by format, outside those two owners is red. Comments and the probe-output fixtures may spell the
 * grammar; code may not.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));
const GRAMMAR_OWNER = "hosting-suitability.ts";
const KEY_OWNERS = new Set([GRAMMAR_OWNER, "pins-file.ts"]);

/** a string literal that opens with the grammar's prefix */
export const GRAMMAR_LITERAL = /["'`]urn:clap:/;
/** a key chosen by format in place: the ternary whose clap arm builds a CLAP key */
export const KEY_TERNARY = /format\s*===\s*["']clap["']\s*\?\s*(?:clapUri|clapPinUri|pinKeyOf|["'`]urn:clap:)/;

/** the code lines of a source, its comment lines left out */
function codeLines(text: string): Array<{ line: number; code: string }> {
  return text
    .split("\n")
    .map((code, i) => ({ line: i + 1, code }))
    .filter(({ code }) => !/^\s*(\/\/|\/\*|\*)/.test(code));
}

/** where `pattern` appears in code of the package's sources, an owner in `owners` left out */
export function copiesOf(pattern: RegExp, owners: ReadonlySet<string>, read: (f: string) => string = (f) => readFileSync(join(SRC, f), "utf8")): string[] {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts") && !f.includes("fixtures") && !owners.has(f));
  return files.flatMap((f) => codeLines(read(f)).filter(({ code }) => pattern.test(code)).map(({ line, code }) => `${f}:${line}: ${code.trim()}`));
}

describe("one owner of the urn:clap grammar and the pin key", () => {
  it("the owners carry what the ratchet looks for (positive control)", () => {
    const owner = readFileSync(join(SRC, GRAMMAR_OWNER), "utf8");
    expect(codeLines(owner).some(({ code }) => GRAMMAR_LITERAL.test(code))).toBe(true);
    expect(codeLines(owner).some(({ code }) => /format === "clap" \? clapUri/.test(code))).toBe(true);
  });

  it("a planted copy is found (sabotage control)", () => {
    const planted = (f: string) => (f === "pin-match.ts" ? 'const k = `urn:clap:${id}`;\nconst j = p.format === "clap" ? clapUri(p.id) : p.id;\n' : "");
    expect(copiesOf(GRAMMAR_LITERAL, new Set([GRAMMAR_OWNER]), planted)).toEqual(["pin-match.ts:1: const k = `urn:clap:${id}`;"]);
    expect(copiesOf(KEY_TERNARY, KEY_OWNERS, planted)).toEqual(['pin-match.ts:2: const j = p.format === "clap" ? clapUri(p.id) : p.id;']);
  });

  it("no source but hosting-suitability.ts writes the urn:clap: prefix", () => {
    expect(copiesOf(GRAMMAR_LITERAL, new Set([GRAMMAR_OWNER]))).toEqual([]);
  });

  it("no source but the owners chooses a plugin's key by its format", () => {
    expect(copiesOf(KEY_TERNARY, KEY_OWNERS)).toEqual([]);
  });
});
