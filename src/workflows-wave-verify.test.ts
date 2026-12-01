// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The chain's end-of-wave verify dispatches ci.yml on a ref of its own, wave-verify/<wave>-<sha12> (devel-chain.sh
 * test_commit), and every red job of that run stops the wave. Wave n20's (run 46587820581, #236) went red on two jobs
 * that misread such a dispatch:
 *  - "language packs and catalogs" refused a package from staging on any run but a pull request into devel, while its own
 *    add-openmixer call added staging under the devel-channel condition, which a dispatch off main meets: the check
 *    must expect staging exactly where the job added it;
 *  - "fill" asks for the one open pull request the dispatched branch heads, and a wave-verify ref heads none: the fill
 *    never runs there.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CI = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "ci.yml");

/** The condition of the staging check in `text` (its STAGED), and the devel-channel condition of the add-openmixer call before it. */
export function stagingCheck(text: string): { staged: string | undefined; channel: string | undefined } {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*- name: Every omx package comes from the channel\s*$/.test(l));
  if (at < 0) return { staged: undefined, channel: undefined };
  let channel: string | undefined;
  for (let j = at - 1; j >= 0 && channel === undefined; j--) {
    const m = /^\s*devel-channel: \$\{\{ (.*) && vars\.OMX_DEVEL_CHANNEL \|\| '' \}\}\s*$/.exec(lines[j]!);
    if (m) channel = m[1];
  }
  let staged: string | undefined;
  for (let j = at + 1; j < lines.length && !/^\s*- /.test(lines[j]!); j++) {
    const m = /^\s*STAGED: \$\{\{ (.*) \}\}\s*$/.exec(lines[j]!);
    if (m) staged = m[1];
  }
  return { staged, channel };
}

/** The `if:` of each job that calls the shared langpacks-fill workflow. */
export function fillConditions(text: string): (string | undefined)[] {
  const jobs = text.split(/\n(?=  [a-z][\w-]*:\s*$)/m);
  return jobs
    .filter((j) => j.includes("/langpacks-fill.yml@"))
    .map((j) => /^    if: (.*)$/m.exec(j)?.[1]);
}

const text = readFileSync(CI, "utf8");

describe("ci.yml on the end-of-wave verify's ref", () => {
  it("the staging check expects staging under the same condition its job added it", () => {
    const { staged, channel } = stagingCheck(text);
    expect(channel).toBeDefined();
    // devel-channel reads `(<condition>) && vars.OMX_DEVEL_CHANNEL`; STAGED is <condition> itself
    expect(staged === undefined ? undefined : `(${staged})`).toBe(channel);
  });
  it("the fill never runs on a wave-verify ref", () => {
    const conds = fillConditions(text);
    expect(conds.length).toBe(1);
    for (const c of conds) expect(c).toContain("!startsWith(github.ref, 'refs/heads/wave-verify/')");
  });
  it("sabotage: the old check (pull requests into devel only) and the old fill condition are caught", () => {
    const old = [
      "        with:",
      "          devel-channel: ${{ ((a) || (b)) && vars.OMX_DEVEL_CHANNEL || '' }}",
      "      - name: Every omx package comes from the channel",
      "        env:",
      "          EVENT: ${{ github.event_name }}",
      "        run: |",
    ].join("\n");
    expect(stagingCheck(old)).toEqual({ staged: undefined, channel: "((a) || (b))" });
    const oldFill = "jobs:\n  fill:\n    if: github.event_name == 'workflow_dispatch'\n    uses: Open-Mixer/.github/.github/workflows/langpacks-fill.yml@openmixer-v1\n";
    expect(fillConditions(oldFill)).toEqual(["github.event_name == 'workflow_dispatch'"]);
    expect(fillConditions(oldFill)[0]).not.toContain("wave-verify");
  });
});
