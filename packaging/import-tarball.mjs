#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// Install a packed tarball into an empty directory, as a consumer installs it from npm, and import every module
// subpath it exports.
//
//   node packaging/import-tarball.mjs <openmixer-plugin-qualification-<version>.tgz>
//
// A subpath is imported when its export names an `import` target (the wildcard and package.json exports name files,
// not modules). Each failing subpath is named with its error; any failure exits 1. Run with nothing of the
// OpenMixer channel installed (publish.yml's runner has none): a module that cannot load without a system package
// fails here, before npm serves it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tarball = process.argv[2];
if (!tarball) {
  console.error("usage: import-tarball.mjs <tarball>");
  process.exit(2);
}
const dir = mkdtempSync(join(tmpdir(), "import-tarball-"));
try {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "import-tarball", private: true, type: "module" }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", resolve(tarball)], { cwd: dir, stdio: "inherit" });
  const name = JSON.parse(execFileSync("tar", ["-xzOf", resolve(tarball), "package/package.json"], { encoding: "utf8" })).name;
  const root = join(dir, "node_modules", name);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const subpaths = Object.entries(pkg.exports).filter(([, t]) => t && typeof t === "object" && typeof t.import === "string").map(([s]) => s);
  if (subpaths.length === 0) throw new Error(`${name} exports no module`);
  const failures = [];
  // each subpath is imported by a module in the consumer directory, in a node of its own, as a consumer imports it:
  // resolution goes through the package's exports map under the import condition
  for (const s of subpaths) {
    const spec = s === "." ? name : `${name}/${s.replace(/^\.\//, "")}`;
    const probe = join(dir, "consumer.mjs");
    writeFileSync(probe, `const m = await import(${JSON.stringify(spec)});\nif (Object.keys(m).length === 0) throw new Error("exports nothing");\n`);
    try {
      execFileSync(process.execPath, [probe], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const lines = String(e.stderr ?? e.message).split("\n").filter((l) => /Error|error/.test(l));
      failures.push(`${spec}: ${lines[0] ?? "failed"}`);
    }
  }
  if (failures.length) {
    for (const f of failures) console.error(`import-tarball: ${f}`);
    process.exitCode = 1;
  } else {
    console.log(`import-tarball: ${name}@${pkg.version}: all ${subpaths.length} module subpaths import`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
