// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * publish.yml puts the JavaScript of a release tag on npm, and nothing else. It reads no package channel: the v0.21.4
 * publish (run 46953343463) died installing plugin-hostd from the production channel, which served none that day, so
 * npm kept 0.21.2 with its stale domain floor while every consumer waited on it. The suite that needs plugin-hostd,
 * the scanners and the native tools is the merge gate's (ci.yml, dispatched on the pull request head) and the
 * package build's (release.yml); the npm job only builds the tagged tree from its committed files, checks the tarball
 * and imports it. It runs on the runner's own image, so nothing in it needs libatomic or any other distribution
 * package. A tag alone never publishes: the organisation's npm-publish playbook dispatches the job at the tag.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** The workflow's text with its comment lines dropped, so a comment naming a channel is not a use of one. */
const code = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

/** What reaching a channel or a distribution package looks like in a workflow. */
export const CHANNEL_USES: readonly RegExp[] = [
  /^\s*container:/m,
  /add-openmixer/,
  /\b(dnf|apt-get|apt|yum|rpm)\s+(-\S+\s+)*install\b/,
  /\.\/\.github\/actions\/(install-plugin-hostd|install-scanners|build-native)\b/,
  /openmixer\.org\/(rpm|deb)/,
];

/** Every pattern of CHANNEL_USES a workflow's code matches. */
export function channelUses(workflow: string): string[] {
  const c = code(workflow);
  return CHANNEL_USES.filter((r) => r.test(c)).map(String);
}

describe('publish.yml needs no package channel', () => {
  const text = read('.github/workflows/publish.yml');

  it('installs nothing from a channel or the distribution, and runs in no container', () => {
    expect(channelUses(text)).toEqual([]);
  });

  it('a tag alone never publishes: only a dispatch runs it (the npm-publish playbook)', () => {
    expect(code(text)).not.toMatch(/^\s*push:/m);
    expect(code(text)).toMatch(/^\s*workflow_dispatch:/m);
    expect(code(text)).toMatch(/^\s*dry-run:/m);
  });

  it('builds from the frozen lockfile, checks the packed tarball and imports it before publishing', () => {
    const c = code(text);
    const at = (r: RegExp): number => c.split('\n').findIndex((l) => r.test(l));
    const install = at(/pnpm install --frozen-lockfile/);
    const check = at(/packaging\/check-tarball\.mjs/);
    const smoke = at(/packaging\/import-tarball\.mjs/);
    const publish = at(/^\s*npm publish /);
    for (const i of [install, check, smoke, publish]) expect(i).toBeGreaterThan(-1);
    expect(install).toBeLessThan(check);
    expect(check).toBeLessThan(smoke);
    expect(smoke).toBeLessThan(publish);
    // the packed file, as a path: npm reads a bare `pack/<file>.tgz` as the GitHub repository pack/<file>.tgz
    for (const l of c.split('\n').filter((x) => /^\s*npm publish /.test(x))) expect(l, l).toMatch(/npm publish \.\/pack\/openmixer-plugin-qualify-\*\.tgz /);
  });

  it('positive control: each form of a channel use is seen', () => {
    for (const w of [
      '    container:\n      image: fedora:45',
      '      - uses: Open-Mixer/.github/.github/actions/add-openmixer@openmixer-v1',
      '      - run: dnf install -y --setopt=install_weak_deps=False git libatomic',
      '      - run: sudo apt-get install -y plugin-hostd',
      '      - uses: ./.github/actions/install-plugin-hostd',
    ]) {
      expect(channelUses(w), w).not.toEqual([]);
    }
    expect(channelUses('      # no container: the runner image, no channel (add-openmixer is not used)')).toEqual([]);
  });
});
