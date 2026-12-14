#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
#
# Build the package's files and install exactly the set npm publishes.
#
#   PREFIX=/usr packaging/build.sh <destdir> <libdir>
#
# PREFIX is where the channel's omx-contract is installed (<PREFIX>/lib/omx-contract): once the tree is compiled, its
# @openmixer/omx-contract is linked there (make link-packaged), so the copy bundled below, the one the installed program
# runs, is the channel's, never the registry's (a devel wave's is staged, not on npm). The compile reads the registry
# copy's declarations: the packaged omx-contract ships no .d.mts.
#
# The tree is compiled with the pnpm and the dependencies the lockfile names, then `npm pack` picks
# the files that go in the package, and they land in <destdir><libdir>/node_modules/@openmixer/plugin-qualification
# with the `plugin-qualify`, `plugin-qualify-sync`, `plugin-qualify-spool` and `plugin-qualify-records-package` commands (every
# package.json bin) linked into <destdir>/usr/bin and their manual pages
# beside them, and the sync's settings file in <destdir>/etc/omx.
set -euo pipefail

dest=$(readlink -m "${1:?usage: build.sh <destdir> <libdir>}")
libdir=${2:?usage: build.sh <destdir> <libdir>}
pnpm_version=$(node -p "require('./package.json').packageManager.split('@')[1]")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

npm install --prefix "$work/pnpm" --no-audit --no-fund --loglevel=error "pnpm@$pnpm_version"
"$work/pnpm/node_modules/.bin/pnpm" install --frozen-lockfile --ignore-scripts
"$work/pnpm/node_modules/.bin/pnpm" run build
# npm pack runs the prepare script (npm run build, tsc) even with --ignore-scripts, so it packs before the link: against
# the packaged omx-contract, which ships no .d.mts, that tsc fails (TS7016). The pack holds no node_modules, so the link
# after it changes nothing packed and only decides which omx-contract is bundled below.
npm pack --ignore-scripts --pack-destination "$work" >/dev/null
make -s link-packaged PREFIX="${PREFIX:?build.sh: set PREFIX, where omx-contract is installed (/usr for a package build)}"

target=$dest$libdir/node_modules/@openmixer/plugin-qualification
mkdir -p "$target" "$dest/usr/bin" "$dest/usr/share/man/man1"
tar -xzf "$work"/openmixer-plugin-qualification-*.tgz -C "$target" --strip-components=1
# the one runtime dependency, @openmixer/omx-contract (the declared rates and quanta), beside it: Node resolves it
# from <libdir>/node_modules, the directory above the package
dep=$dest$libdir/node_modules/@openmixer/omx-contract
mkdir -p "$dep"
cp -rL node_modules/@openmixer/omx-contract/. "$dep"/
# the other run-time dependency, ajv (the qualification domain's reader, dist/qualification-domain.js), copied the same
# way: a dependency's directory in pnpm's store holds it and its own dependencies side by side, and Node resolves them
# from the package's own node_modules, so nothing lands in a directory another package owns
mods=$target/node_modules
mkdir -p "$mods"
cp -rL "$(dirname "$(readlink -f node_modules/ajv)")"/. "$mods"/
# only what each package publishes: no dotfile (lint configs, version-control files), no spec, test or benchmark
# directory, no lint or compiler configuration (lintian refuses them); the same list omx-contract's install prunes
# bundled-prune begin
find "$mods" -mindepth 2 -maxdepth 2 \( -name '.*' -o -name test -o -name spec -o -name benchmark \
  -o -name 'eslint.config.*' -o -name 'tsconfig*.json' \) -exec rm -rf {} +
# bundled-prune end
# the package's one document is its README in the doc directory: no page rides along inside node_modules
find "$target" "$dep" -name '*.md' -delete
install -m 0644 packaging/plugin-qualify.1 packaging/plugin-qualify-sync.1 packaging/plugin-qualify-spool.1 \
  packaging/plugin-qualify-records-package.1 "$dest/usr/share/man/man1/"
install -D -m 0644 packaging/qualify.conf "$dest/etc/omx/qualify.conf"
for cmd in plugin-qualify plugin-qualify-sync plugin-qualify-spool plugin-qualify-records-package; do
  ln -sfn "$libdir/node_modules/@openmixer/plugin-qualification/bin/$cmd.mjs" "$dest/usr/bin/$cmd"
done
