// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A CLAP's descriptor is plugin-hostd's describe of it (`plugin-hostd-probe describe clap:<path>#<id>`), so what the
 * plugin declares of each parameter (its symbol and unit) is in the file plugin-hostd and the panels read. The scan
 * alone (clap-qualify --json) sees none of it: its descriptor names every unit `unknown`, omx-panel then binds no role
 * (`the threshold role takes dB, ... not unknown`), and a Zynthian screen draws no curve: omx-comp's curve_bind went
 * out with no term (host.invalid-operation, -902) and omx-eq8's curve_points found no band frequency
 * (plugin-hostd.curve-term-missing, -537) on the Pi, 2026-11-29.
 *
 * The scan is the Pi's own clap-qualify scan of omx-comp 0.22.5 and the describe answer is plugin-hostd 0.22.4's
 * describe of the same plugin (fixtures/describe/); the scanner, the probe runner and plugin-hostd are stand-ins
 * replaying them, the descriptor writer (tools/descriptors.py, python3 with jsonschema and omx-contract's schema) is
 * the real one. Skipped, saying so, where the writer cannot hold a document to the schema.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { parseSyncArgs, resolveSyncSettings, runSync } from "./qualify-sync.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import { QualificationStore } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";

let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-clap-describe-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PROBE = readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8");
const SCAN = JSON.parse(readFileSync(join(PKG, "fixtures", "describe", "omx-comp.scan.json"), "utf8")) as {
  files: { path: string; sha256: string; plugins: unknown[] }[];
};
const DESCRIBED = join(PKG, "fixtures", "describe", "omx-comp.json");

/** The installed omx-contract's schema, the one a device's writer holds a descriptor to, when it is installed: the
 * checkout's pinned npm omx-contract can be older than the units plugin-hostd's describe writes (`percent`). */
const INSTALLED_SCHEMA = "/usr/share/omx-contract/omx-contract.schema.json";
const schemaEnv: Record<string, string> = existsSync(INSTALLED_SCHEMA) ? { OMX_CONTRACT_SCHEMA: INSTALLED_SCHEMA } : {};

/** The writer can hold a document to the schema here: python3, jsonschema and omx-contract's schema are all there. */
const writerReady = (): boolean =>
  spawnSync("python3", ["-c", "import descriptors; descriptors.SchemaValidator()"], {
    cwd: join(PKG, "tools"),
    encoding: "utf8",
    env: { ...process.env, ...schemaEnv },
  }).status === 0;

interface Control {
  readonly id: number;
  readonly symbol?: string;
  readonly travel?: { readonly unit?: string };
}

describe("a CLAP's descriptor", () => {
  it("is plugin-hostd's describe of it: omx-comp's threshold is thresholdDb in dB, not a control of unknown unit", async (ctx) => {
    if (!writerReady()) {
      process.stderr.write("qualify-sync-clap-describe: skipping, the descriptor writer has no jsonschema or no omx-contract schema here\n");
      ctx.skip();
    }
    const root = mkdtempSync(join(scratch, "t-"));
    const clap = join(root, "clap");
    const out = join(root, "out");
    mkdirSync(clap);
    mkdirSync(join(root, "lv2"));
    const file = join(clap, "omx-comp.clap");
    writeFileSync(file, "the bytes of omx-comp.clap");
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    writeFileSync(join(root, "scan.json"), JSON.stringify({ ...SCAN, files: [{ ...SCAN.files[0]!, path: file, sha256: sha }] }));
    writeFileSync(join(root, "probe.json"), PROBE);
    const script = (name: string, body: string): string => {
      const p = join(root, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
      return p;
    };
    const described = join(root, "described");
    const scanner = script("clap-qualify", `cat ${JSON.stringify(join(root, "scan.json"))}`);
    const interposer = join(root, "rt_interpose.so");
    writeFileSync(interposer, "");
    const runner = script(
      "probe-runner",
      `if [ "$1" = describe ]; then echo "$2" >> ${JSON.stringify(described)}; cat ${JSON.stringify(DESCRIBED)}; exit 0; fi
while [ "$1" != "--out" ]; do shift; done; o="$2"; shift 2; while [ "\${1#--}" != "$1" ]; do shift 2; done; f="$1"; id="$2"
s=$(sha256sum "$f" | cut -d" " -f1)
sed -e "s|\\"id\\": \\"org.example.plate\\"|\\"id\\": \\"$id\\"|" -e "s|/usr/lib64/clap/example-plate.clap|$f|" -e "s|356902794a4eec2122989e072271ef995968131145db918d9a3084ce582f244b|$s|g" -e "s|\\"example-plate.clap\\"|\\"$(basename "$f")\\"|g" ${JSON.stringify(join(root, "probe.json"))} > "$o"`,
    );
    const hostd = script("plugin-hostd", `while [ "$1" != "--pin-files" ]; do shift; done; u="$2"; p="\${u#clap:}"; p="\${p%#*}"; echo "root $(dirname "$p")"; echo "file $(basename "$p")"`);
    const env = { ...process.env, ...schemaEnv, OMX_CLAP_QUALIFY: scanner, OMX_RT_INTERPOSE: interposer, OMX_PROBE_RUNNER: runner, PLUGIN_HOSTD: hostd } as Record<string, string>;
    const sp = splitPathFlags([
      "--config", "/dev/null", "--clap-path", clap, "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
      "--pin-file", join(out, "qualified.pins"),
      "--descriptor-dir", join(out, "descriptors"), "--state-file", join(out, "state.json"),
      "--budget-s", "10", "--hostd-port", "0", "--hostd-feedback-port", "0", "--settle-s", "0", "--no-distributed",
    ]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const lines: string[] = [];
    await runSync(r.settings, { qualificationStore: store(), env, log: (l) => lines.push(l) });

    const name = `org.openmixer.comp@0.22.5-${sha.slice(0, 12)}.json`;
    expect(readdirSync(join(out, "descriptors")), lines.join("\n")).toEqual([name]);
    const doc = JSON.parse(readFileSync(join(out, "descriptors", name), "utf8")) as { origin: string; controls: Control[] };
    const threshold = doc.controls.find((c) => c.id === 0);
    // the cross-boundary values in one assert: the target describe was asked for, and what the plugin declares of
    // its threshold (symbol and unit), as describe gives them, are in the file the sync wrote
    expect({ asked: existsSync(described) ? readFileSync(described, "utf8").trim() : "", origin: doc.origin, symbol: threshold?.symbol, unit: threshold?.travel?.unit }).toEqual({
      asked: `clap:${file}#org.openmixer.comp`,
      origin: "scanned",
      symbol: "thresholdDb",
      unit: "dB",
    });
  }, 60000);
});
