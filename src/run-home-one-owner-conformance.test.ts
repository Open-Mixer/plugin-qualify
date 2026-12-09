// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * ONE OWNER OF THE HOME A PLUGIN PROCESS STARTS WITH (#301; the HOME row of the 2026-12-07 and 2026-12-09 audits).
 *
 * Every process that loads a plugin is given a scratch HOME (Surge XT dies without one, and a probe must never write
 * into the caller's real home). run-home.ts makes it; probe-runner.ts made its own beside it. This file holds the
 * count of sources that set HOME in an environment at zero outside run-home.ts.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { withHomeIn } from "./run-home.js";

const SRC = dirname(fileURLToPath(import.meta.url));
const OWNER = "run-home.ts";
/** an environment entry setting HOME */
const SETS_HOME = /\bHOME\s*:/;

function copiesOf(read: (f: string) => string = (f) => readFileSync(join(SRC, f), "utf8")): string[] {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts") && f !== OWNER);
  return files.flatMap((f) =>
    read(f)
      .split("\n")
      .map((code, i) => ({ line: i + 1, code }))
      .filter(({ code }) => !/^\s*(\/\/|\/\*|\*)/.test(code) && SETS_HOME.test(code))
      .map(({ line, code }) => `${f}:${line}: ${code.trim()}`),
  );
}

describe("one owner of a plugin process's HOME", () => {
  it("the owner sets HOME (positive control)", () => {
    expect(readFileSync(join(SRC, OWNER), "utf8")).toMatch(SETS_HOME);
  });

  it("a planted copy is found (sabotage control)", () => {
    const planted = (f: string) => (f === "probe-runner.ts" ? "const e = { ...env, HOME: home };\n" : "");
    expect(copiesOf(planted)).toEqual(["probe-runner.ts:1: const e = { ...env, HOME: home };"]);
  });

  it("no source but run-home.ts sets HOME", () => {
    expect(copiesOf()).toEqual([]);
  });

  it("withHomeIn makes <dir>/home and points HOME at it, the rest of env kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-home-test-"));
    try {
      const env = withHomeIn(dir, { PATH: "/bin", HOME: "/home/someone" });
      expect(env).toEqual({ PATH: "/bin", HOME: join(dir, "home") });
      expect(statSync(join(dir, "home")).isDirectory()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
