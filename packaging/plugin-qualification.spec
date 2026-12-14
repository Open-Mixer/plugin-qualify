# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
# the commands and their directories keep the tool's name
%global tool plugin-qualify
Name: plugin-qualification
Version:        0.25.0
Release: %{?omx_build}%{!?omx_build:1}%{?dist}
License: GPL-3.0-or-later
Summary: Find out whether an audio plugin is safe to run in a live mixing console
# the upgrade path from plugin-qualify (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify < %{version}-%{release}
Provides: plugin-qualify = %{version}-%{release}
URL: https://github.com/Open-Mixer/plugin-qualification

Source0: %{url}/archive/v%{version}/%{name}-%{version}.tar.gz

BuildRequires: nodejs >= 18
BuildRequires: npm
# the CLAP prober, the LV2 measurer and their interposer: the CLAP headers and lilv from Fedora,
# pin.h from plugin-db-devel, protocol.h from plugin-hostd-protocol-devel, the declared sample rates and the one JSON string
# writer (<omx_json_write.h>, 3.9.1) from omx-contract-devel, the LV2 host features from omx-clap-lv2-devel (a static archive: nothing of it is needed at run time)
BuildRequires: gcc
BuildRequires: make
BuildRequires: pkgconfig
BuildRequires: pkgconfig(clap) >= 1.2.10
BuildRequires: pkgconfig(lilv-0)
BuildRequires: pkgconfig(lv2)
BuildRequires: pkgconfig(plugin-db)
BuildRequires: pkgconfig(plugin-hostd-protocol)
BuildRequires: pkgconfig(omx-contract)
# the omx-contract module packaging/build.sh links in place of the registry's and bundles beside the package (%{_prefix}/lib/omx-contract)
BuildRequires: omx-contract
BuildRequires: pkgconfig(omx-clap-lv2)
BuildRequires: pkgconfig(omx-dsp)
# src/dsp-rates.generated.ts is rendered from omx-dsp's rates file (tools/gen-dsp-rates.mjs), which its contract package ships
BuildRequires: omx-dsp-contract
BuildRequires: systemd-rpm-macros

Requires: nodejs >= 18
Requires: python3
# the program reads the qualification domain at start-up: plugin-hostd's, shipped by its contract package
Requires: plugin-hostd-contract
# 0.21.0 stopped building the -contract subpackage that shipped the domain before; a host that has it upgrades only when
# this release declares it gone, else its files conflict with plugin-hostd-contract's
Obsoletes: plugin-qualify-contract < 0.21.0
# the LV2 units' words are plugin-db's `lv2` domain (tools/descriptors.py unit_words), shipped by its contract package
Requires: plugin-db-contract
# the measurer and the LV2 host probe link lilv, and the descriptors read it through python3-lilv
Requires: lilv-libs
Requires: python3-lilv
# the scanned descriptors are held to omx-contract's schema before they are written (tools/descriptors.py)
Requires: python3-jsonschema
# plugin-hostd-probe, the runner every CLAP plugin is measured through; --pin-files, which the sync takes its pins from
# the memory footprint in the probe output, without which every host with a budget reads unmeasured (#114)
# --search-path, the directories the sync scans (plugin-qualification#9)
# plugin-hostd-probe describe, the one describe (this package keeps no copy)
Requires: plugin-hostd
# the probe domain (the words of a probe's outcomes and signals, contract.d/probe/ there) that the judging code reads at run
# time (src/probe-domain.ts); it is plugin-hostd-protocol's
Requires: plugin-hostd-protocol-contract
# mod-host is the comparison host: --host-profile mod-host and the hosting sweep run it when it is installed, and
# without it those verdicts read mod-host.not-installed. Nothing else uses it, so it is only suggested; a machine
# that runs a published comparison or benchmark installs mod-host (and jalv) itself.
Suggests: mod-host
# omx-clap-scan, which lists the plugins in a .clap before each is qualified; its rows carry the
# remote-control pages (remote_controls), which the descriptors keep
Requires: omx-clap-host
# the hosting codes' TypeScript modules, which the shipped tools/gen-hosting-codes.mjs reads through
# tools/clap-tsdir.mjs (the CLI's codes are generated at build time, src/hosting-codes.generated.ts):
# /usr/share/omx-clap/ts, in the runtime package omx-clap-libs (omx-clap-core before 0.34.0); the host above brings the same version
Requires: omx-clap-libs
# the qualification store: the sync reads it through plugin-qualification-db and writes its records through
# plugin-qualification-db-write (which brings plugin-qualification-db-schema); the store spec's section 7.
Requires: plugin-qualification-db
Requires: plugin-qualification-db-write
%{?systemd_requires}

# The JavaScript and Python are scripts run by their interpreters, never compiled modules.
%global __requires_exclude_from ^%{_prefix}/lib/node_modules/.*$
# the interposer is preloaded by path, never linked: it provides no library to other packages
%global __provides_exclude_from ^%{_libexecdir}/%{tool}/.*$

%description
A plugin that glitches on stage is worse than one you never installed.
plugin-qualify takes an LV2 or CLAP plugin and tells you whether it can be
trusted inside a real-time audio engine: it scans the plugin, measures its
latency and CPU cost at the sample rates and buffer sizes you play at, runs it
under a real host with memory checking, and gives one plain verdict. Anything
it could not measure is never a pass. Use it to vet a plugin before a gig, to
curate a plugin collection, or to judge the same plugin against the rules of
different hosts.
Its documentation is on openmixer.org.

%prep
%autosetup

%build
%make_build -C native

%install
PREFIX=%{_prefix} packaging/build.sh %{buildroot} %{_prefix}/lib
%make_install -C native LIBEXECDIR=%{_libexecdir}/%{tool}
install -d %{buildroot}%{_unitdir} %{buildroot}%{_presetdir} %{buildroot}%{_systemdgeneratordir}
install -m 0755 packaging/systemd/plugin-qualify-sync-generator %{buildroot}%{_systemdgeneratordir}/
install -m 0644 packaging/systemd/plugin-qualify-sync.service packaging/systemd/plugin-qualify-sync.timer \
  packaging/systemd/plugin-qualify-sync.path %{buildroot}%{_unitdir}/
install -m 0644 packaging/systemd/80-plugin-qualify.preset %{buildroot}%{_presetdir}/
# the quick-check runner (plugin-qualification#221): a user service, since plugin-hostd runs as the console's user
install -D -m 0644 packaging/systemd/plugin-qualify-spool.service %{buildroot}%{_userunitdir}/plugin-qualify-spool.service
# the same runner as a system service (#241): installed, not enabled; the device integrator enables it
install -m 0644 packaging/systemd/plugin-qualify-spool-system.service %{buildroot}%{_unitdir}/
install -D -m 0644 packaging/systemd/80-plugin-qualify-user.preset %{buildroot}%{_userpresetdir}/80-plugin-qualify.preset
install -D -m 0644 packaging/systemd/plugin-qualify.tmpfiles.conf %{buildroot}%{_tmpfilesdir}/plugin-qualify.conf
install -m 0755 packaging/trigger-scan.sh %{buildroot}%{_libexecdir}/%{tool}/trigger-scan
# the catalogs are the language packs' (each /usr/share/plugin-qualify/catalogs/<lang>.json, where the readers look);
# the installed module carries none
install -d %{buildroot}%{_datadir}/%{tool}/catalogs
install -m 0644 catalogs/*.json %{buildroot}%{_datadir}/%{tool}/catalogs/
rm -r %{buildroot}%{_prefix}/lib/node_modules/@openmixer/plugin-qualification/catalogs

# the preset enables the timer and the path unit; nothing here runs a sweep: the timer fires at the next boot,
# and the path unit, armed once the transaction is over, waits for a minute of quiet before its first run
%post
systemd-tmpfiles --create %{_tmpfilesdir}/plugin-qualify.conf >/dev/null 2>&1 || :
%systemd_post plugin-qualify-sync.timer plugin-qualify-sync.path
%systemd_user_post plugin-qualify-spool.service

%posttrans
if [ -d /run/systemd/system ] && systemctl -q is-enabled plugin-qualify-sync.path 2>/dev/null; then
  systemctl start plugin-qualify-sync.path >/dev/null 2>&1 || :
fi

# a plugin package installed, upgraded or removed in a standard folder: one scan per transaction
%transfiletriggerin -- /usr/lib/lv2 /usr/lib64/lv2 /usr/local/lib/lv2 /usr/lib/clap /usr/lib64/clap
%{_libexecdir}/%{tool}/trigger-scan

%transfiletriggerpostun -- /usr/lib/lv2 /usr/lib64/lv2 /usr/local/lib/lv2 /usr/lib/clap /usr/lib64/clap
%{_libexecdir}/%{tool}/trigger-scan

%preun
%systemd_preun plugin-qualify-sync.timer plugin-qualify-sync.path plugin-qualify-sync.service
%systemd_user_preun plugin-qualify-spool.service

%postun
%systemd_postun plugin-qualify-sync.timer plugin-qualify-sync.path plugin-qualify-sync.service

%files
%license LICENSE
%doc README.md
%{_bindir}/plugin-qualify
%{_bindir}/plugin-qualify-sync
%{_bindir}/plugin-qualify-spool
%{_bindir}/plugin-qualify-records-package
%{_mandir}/man1/plugin-qualify.1*
%{_mandir}/man1/plugin-qualify-sync.1*
%{_mandir}/man1/plugin-qualify-spool.1*
%{_mandir}/man1/plugin-qualify-records-package.1*
%dir %{_sysconfdir}/omx
%config(noreplace) %{_sysconfdir}/omx/qualify.conf
%{_unitdir}/plugin-qualify-sync.service
%{_unitdir}/plugin-qualify-sync.timer
%{_unitdir}/plugin-qualify-sync.path
%attr(0644,root,root) %{_unitdir}/plugin-qualify-spool-system.service
%{_systemdgeneratordir}/plugin-qualify-sync-generator
%{_presetdir}/80-plugin-qualify.preset
%attr(0644,root,root) %{_userunitdir}/plugin-qualify-spool.service
%attr(0644,root,root) %{_userpresetdir}/80-plugin-qualify.preset
%{_tmpfilesdir}/plugin-qualify.conf
%{_prefix}/lib/node_modules/@openmixer/
%{_libexecdir}/%{tool}/
%dir %{_datadir}/%{tool}
%dir %{_datadir}/%{tool}/catalogs

# BEGIN langpacks: generated by langpacks.py, do not edit
%package langpack-ca
Summary: The ca catalog of plugin-qualification's codes
# the upgrade path from plugin-qualify-langpack-ca (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify-langpack-ca < %{version}-%{release}
Provides: plugin-qualify-langpack-ca = %{version}-%{release}
BuildArch: noarch
Requires: plugin-qualification = %{version}-%{release}
Supplements: (plugin-qualification and langpacks-ca)

%description langpack-ca
The sentences of plugin-qualification's codes in the language ca, read by every
surface that shows them on a host in that locale; without it a surface shows
the English source sentence.

%files langpack-ca
%{_datadir}/plugin-qualify/catalogs/ca.json

%package langpack-es
Summary: The es catalog of plugin-qualification's codes
# the upgrade path from plugin-qualify-langpack-es (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify-langpack-es < %{version}-%{release}
Provides: plugin-qualify-langpack-es = %{version}-%{release}
BuildArch: noarch
Requires: plugin-qualification = %{version}-%{release}
Supplements: (plugin-qualification and langpacks-es)

%description langpack-es
The sentences of plugin-qualification's codes in the language es, read by every
surface that shows them on a host in that locale; without it a surface shows
the English source sentence.

%files langpack-es
%{_datadir}/plugin-qualify/catalogs/es.json

%package langpack-fr
Summary: The fr catalog of plugin-qualification's codes
# the upgrade path from plugin-qualify-langpack-fr (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify-langpack-fr < %{version}-%{release}
Provides: plugin-qualify-langpack-fr = %{version}-%{release}
BuildArch: noarch
Requires: plugin-qualification = %{version}-%{release}
Supplements: (plugin-qualification and langpacks-fr)

%description langpack-fr
The sentences of plugin-qualification's codes in the language fr, read by every
surface that shows them on a host in that locale; without it a surface shows
the English source sentence.

%files langpack-fr
%{_datadir}/plugin-qualify/catalogs/fr.json

%package langpack-de
Summary: The de catalog of plugin-qualification's codes
# the upgrade path from plugin-qualify-langpack-de (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify-langpack-de < %{version}-%{release}
Provides: plugin-qualify-langpack-de = %{version}-%{release}
BuildArch: noarch
Requires: plugin-qualification = %{version}-%{release}
Supplements: (plugin-qualification and langpacks-de)

%description langpack-de
The sentences of plugin-qualification's codes in the language de, read by every
surface that shows them on a host in that locale; without it a surface shows
the English source sentence.

%files langpack-de
%{_datadir}/plugin-qualify/catalogs/de.json

%package langpack-it
Summary: The it catalog of plugin-qualification's codes
# the upgrade path from plugin-qualify-langpack-it (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify-langpack-it < %{version}-%{release}
Provides: plugin-qualify-langpack-it = %{version}-%{release}
BuildArch: noarch
Requires: plugin-qualification = %{version}-%{release}
Supplements: (plugin-qualification and langpacks-it)

%description langpack-it
The sentences of plugin-qualification's codes in the language it, read by every
surface that shows them on a host in that locale; without it a surface shows
the English source sentence.

%files langpack-it
%{_datadir}/plugin-qualify/catalogs/it.json

%package langpack-pt
Summary: The pt catalog of plugin-qualification's codes
# the upgrade path from plugin-qualify-langpack-pt (omx-contract docs/naming.md, rule 6): it goes in the next release
Obsoletes: plugin-qualify-langpack-pt < %{version}-%{release}
Provides: plugin-qualify-langpack-pt = %{version}-%{release}
BuildArch: noarch
Requires: plugin-qualification = %{version}-%{release}
Supplements: (plugin-qualification and langpacks-pt)

%description langpack-pt
The sentences of plugin-qualification's codes in the language pt, read by every
surface that shows them on a host in that locale; without it a surface shows
the English source sentence.

%files langpack-pt
%{_datadir}/plugin-qualify/catalogs/pt.json
# END langpacks

%changelog
* Tue Dec 08 2026 Pau Aliagas <linuxnow@gmail.com> - 0.25.0-1
- Wave devel-wave-2026-12-07-n36, one train: Open-Mixer/plugin-qualify #290
  #294

* Tue Dec 08 2026 Pau Aliagas <linuxnow@gmail.com> - 0.24.0-1
- Wave devel-wave-2026-12-07-n36, one train: Open-Mixer/plugin-qualify #294

* Mon Dec 07 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.9-1
- a patch: a designation with no meaning word reads `unknown`, so Pianoteq 9 and four more plugins are described
  instead of refused, and the scan exits 0 while anything was described (#284); an optional audio input is role
  `aux` and no input count includes it (#288)
* Sun Dec 06 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.8-1
- a patch: the npm publish reads no package channel and runs only on the playbook's dispatch (#270, 0.21.5 on
  main, merged into devel, #280); a record the store refuses is that plugin's failure and the memory-only pass goes on (#273)

* Wed Dec 02 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.7-1
- a patch: plugin-qualify-spool learns the audio cpus from qualify.conf on a host with no console (#239);
  plugin-qualify-spool-system.service shipped, installed and not enabled, a lock keeps one runner per spool (#241)

* Tue Dec 01 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.6-1
- docs: Open-Mixer and OpenMixer throughout, and tonight's changes
  documented (#215)

* Tue Dec 01 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.5-1
- a patch: the sync and the measuring tools take plugin-db's elf-load/1 digest and the store's scheme (#224): every file entry
  states its scheme; each stored entry is compared with the installed file in its own scheme; a stored file/1 record whose
  files are the installed ones is carried over to elf-load/1, not measured, its old row kept (needs plugin-qualification-db
  0.1.10, which prints scheme, and plugin-db 0.5.4, which has phd_pin_fd_digest_file)

* Tue Dec 01 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.4-1
- release-matrix.json declares every arch of the set, and the install cells
  cover each one: fc45 aarch64 and trixie amd64 join (#210)

* Tue Dec 01 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.3-1
- a patch: the end-of-wave verify of devel-wave-2026-11-30-n20 reads green
  (#236): the worker-allocates fixture meets its thread inside process(), so
  every armed run holds the thread's allocations; the catalogs job expects
  staging where it added it; no fill on a wave-verify ref

* Mon Nov 30 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.2-1
- rebuilt against omx-clap 0.37.0 (ABI 23: the CLAP instance and stage
  layouts change, omx-clap-core#278), in the devel wave that builds it

* Sun Nov 29 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.1-1
- sync: a record's files are digested as a pin holds them, plugin-db's own
  (pin_digest over pin.h: elf-load/1 of an ELF binary), so the store's writer
  takes the record its key names (key-not-the-binary before)
- sync: a CLAP's descriptor is plugin-hostd-probe describe's, so its units and
  symbols reach omx-panel and the Pi draws curves (#228)
- plugin-qualify: the package, moved from the openmixer console
- The rate and quantum literal scan, and the Python side of a moved
  declaration
- Ship src with the package, plant the scan's sabotage file in a copy, link
  the interchange spec
- ci: the pack check lists the tarball into a file, so a grep that stops
  early cannot SIGPIPE tar under pipefail
- Rename the package to @openmixer/plugin-qualify, keep bytecode out of the
  tarball
- README installs from the FreeMixer channel, docs cite no private specs
- Changelog entry for 0.1.1
- RPM spec and debian/ packaging, generated changelogs
- npm trusted publishing on a tag, RPM and DEB release workflow, package dry
  run in CI
- CI: the pack check can no longer SIGPIPE tar
- Run on the Node.js that Debian ships: require Node.js 18, not 22
- BUILDING.md: the test suite needs Node.js 20
- Remove CHANGELOG.md and the checks that read it
- ci: no changelog job; git history is the changelog
- README: install states only what exists
- Comments no longer cite the private tree
- README: install from the FreeMixer channel
- npm publish: run by hand until the name exists on npm
- The in-process CLAP host's refusals: hosting.output.non-finite and
  CLAP_CORE_REFUSALS
- CLAP host extensions: the list is libomx-clap-core's
  clap_host_extensions.h, plugin-qualify mirrors it
- benchmark.py writes only the declared scaling notes
- Release 0.2.0
- #4 The CLAP qualifier: prober, interposer and the RT-safety verdict
  document
- #4 plugin-qualify qualifies CLAP targets and writes their RT-safety
  documents
- #4 CI builds the native tools before the tests
- #4 README and BUILDING: the CLAP RT-safety verdict and the native build
- #11 The CLAP scan keeps enum labels, modules and remote-control pages
- #11 README: the prober's scan and what it keeps
- CI checks the packed tarball carries every exports target
- Release attaches the pnpm pack tarball
- Release 0.2.1
- clap-qualify: judge an RT-safety line by the profile's own CLAP extensions
  (#19)
- Version 0.3.0
- publish.yml: the npm workflow takes the name every repo uses, and a
  version tag publishes (#13)
- hosting-suitability: each core refusal declares its one-line description
  beside it
- Version 0.4.0
- publish.yml: build the native tools before the tests, as ci.yml does
- Version 0.4.1
- clap-qualify and the interchange carry the integrity pin
- Version 0.5.0
- native: honour CPPFLAGS and LDFLAGS, add an install target
- Find the CLAP prober in the installed libexec directory before
  native/build
- RPM: build the CLAP prober and its interposer into %{_libexecdir}/plugin-
  qualify
- DEB: build the CLAP prober and its interposer into /usr/lib/plugin-qualify
- Packaging dry run: install the package and qualify the fixture plugins
  with nothing set
- Docs: the packages carry the CLAP prober, and where the command finds it
- Install check: run its steps in bash
- DEB: recommend python3-lilv, which bookworm does not carry
- native: install the interposer executable, so the RPM strips it and splits
  its debug info
- Version 0.5.1
- native: take in openmixer's LV2 measurer and host probe (#32)
- native: LV2 fixture bundles, an RT-safe and an RT-unsafe gain (#32)
- native: take in the LV2 measurer's features oracle, and run it and the
  measurer in the tests (#32)
- Test the LV2 measurer prints what openmixer's copy prints, byte for byte
  (#32)
- One declared list of the native tools, each found by its setting, then
  installed, then native/build (#32)
- lv2-measure.mjs measures the hosting dimensions through the native
  measurer (#32)
- Install the LV2 measurer beside the CLAP prober in the RPM and the DEB
  (#32)
- CI: install lilv and the LV2 headers the measurer builds against (#32)
- Packaging dry run: measure the LV2 fixtures through the installed package
  with nothing set (#32)
- npm release: install lilv and the LV2 headers before the native build
  (#32)
- Docs: the LV2 measurer, where it is found, and its parity test (#32)
- Parity test: keep openmixer's copy in the tree, held to its blob ids (#32)
- Version 0.6.0 (#32)
- Read the measurer's record past a plugin's banner, size a soak's limit,
  declare the soak sweep bounds (#32)
- lv2_measure: a faithful host - a real worker, patch:Set, a bounded soak
  sweep, a stdout of its own (#32)
- benchmark.py: run the plugin's worker between blocks instead of dropping
  its jobs (#32)
- Changelog: the faithful measuring host and the worker in benchmark.py
  (#32)
- A soak failure measured at the console's rate is unsuitable at that rate;
  a supervisor timeout is timedOut, never died (#32)
- The cost gate refuses a reading missing a field it judges
  (hosting.cost.fields-missing) (#32)
- Changelog: the per-rate soak verdict, the timedOut soak and the cost-field
  refusal (#32)
- README: install from the npm registry
- Look for the native tools in the checkout's own build before the installed
  directories (#31)
- Take a native tool and its interposer from one place, and refuse a place
  holding only one (#31)
- Version 0.8.0 (#31)
- Test readIntegrity's refusals: '..', '.', an empty segment, a leading '/',
  a path twice, no files (#28)
- Test the prober reads a name holding a comma or a space as unpinnable
  (#28)
- clap-qualify pins a symlinked .clap under the name it was handed (#25)
- clap-qualify reads a plugin over the host's 2048 parameter cap as
  unpinnable (#26)
- clap-qualify names the cause when the parameter layout cannot be read
  (#27)
- Version 0.7.0 (#25)
- lv2_measure frees the host, and what it read of the plugin, on every way
  out (#40)
- A leak check runs lv2_measure under AddressSanitizer on every way out
  (#40)
- Version 0.9.0 (#40)
- qualify: an auxiliary input refuses the CLAP plugin
- lv2-measure reads its rates from omx-contract's limits header (#50)
- omx-contract range is one minor wide: >= 2.10.1, < 2.11
- Leave the version at 0.7.0; the release PR sets 0.8.0
- README: the npm package exists, say how to install it (#38)
- The ASan build of lv2_measure reads omx-contract's header too (#40)
- README: say what the npm package does not ship
- The leak check covers the plugin-not-found exit too (#40)
- --pins writes one pin and its verdict per qualified plugin in plugin-
  hostd's pin_set line (#55)
- README: say what --pins writes and how plugin-hostd takes it (#55)
- Tests: the pins file line against hostd's grammar, a fixture qualified
  into a file, hostd loading it (#55)
- The leak check ignores liblilv's own world leak
- Accept omx-contract 2.11: the measurer reads only the declared rates, so
  the floor stays 2.10.1 and the ceiling is < 2.12 (omx-dsp#97)
- release: allow the shared workflow to open an issue when a release fails
- ci: the dry-run job allows the issue-opening step of the shared release
  workflow
- ci: the shared release workflow also reads the run it reports on (actions:
  read)
- clap-loader: walk the standard CLAP search path (#54)
- plugin-qualify: --all qualifies the CLAP plugins on the search path (#54)
- docs: say that --all also walks the CLAP search path (#54)
- --all refuses when LV2 bundles are on the LV2 path, and an unreadable CLAP
  search directory is a named scan refusal (#54)
- clap-loader: restore the two skip guards the previous commit dropped (#54)
- Packaging: omx-contract is a floor only, no ceiling
- CI: build plugin-hostd at the commit that reads pin_file (#55)
- CI: no sibling source pin; the daemon test is a visible skip until a
  plugin-hostd with pin_file is released (#55)
- lv2_measure: build the host features on omx-clap-core's provider (#51)
- Packaging: build against omx-clap-lv2 0.7 for the LV2 host features (#51)
- lv2-measure: pass the feature-option flags to every hosting run (#51)
- Docs: the LV2 measurer's feature options and where its provider comes from
  (#51)
- LV2 feature provider at omx-clap-core 0.8.0, floor only: fetch-deps reads
  the omx-dsp and omx-contract headers it needs, and the packages build-
  require omx-clap-lv2 >= 0.8.0 and omx-dsp >= 0.18.0 (#51)
- Release 0.9.0
- CI: run the pins-file test against the published plugin-hostd (#67)
- pins-file test: one CI guard for the native build, not two (#67)
- CI: apt takes no version relation on the command line, the plugin-hostd
  floor is checked after the install (#67)
- clap-qualify: read the impulse's arrival against the response's peak
- Release 0.9.1: latency read at the response's arrival
- native: drop openmixer's copy of the LV2 measurer and its parity test
- native: install the LV2 host probe beside the measurer
- Release 0.10.0: host probe installed, latency read at the response's
  arrival
- Play instruments when qualifying them, and add an omx-clap-host profile
  (#72)
- Refuse attribution lines in commit messages: commit-msg hook and a pull
  request check
- Restate private citations as facts and refuse them in CI
- publish.yml installs plugin-hostd like ci.yml, from one shared action
  (#84)
- Release 0.10.1: npm publish installs plugin-hostd, private citations
  refused
- lv2_measure: resolve a relative LV2_PATH segment before lilv reads it
  (#58)
- benchmark.py: refuse a worker interface with a NULL work or work_response
  (#41)
- qualify-declarations: the default rates and quanta come from
  @openmixer/omx-contract (#93)
- hosting.worker.nonconforming: minted in HOSTING_CODE and mapped from the
  probe's refusal (#41)
- docs: design note for probe mode under the supervised child and cost keyed
  by rate and quantum (#91)
- ci: install python3-lilv, omx-clap-scan and two LV2 plugin packages so the
  scanner tests run (#89)
- tests: the scan golden is omx-clap-host 0.10.0's, and no test reads the
  host's /usr/lib/clap (#89)
- README: judge from the probe output, the qualification record,
  OMX_PROBE_RUNNER (#94)
- readProbeOutput: refuse an unknown major and a derived-field mismatch
  (#94)
- cost is read at rate and quantum, per-rate only for the old format (#94)
- judge from a probe output: the same verdicts as today's documents, cost at
  rate and quantum (#94)
- qualification record: the judgment, beside a byte copy of the probe output
  it judged (#94)
- measure through the probe runner, CLAP and LV2, with no timeout of ours
  (#94)
- plugin-qualify judge: write the record beside a byte copy of the probe
  output (#94)
- packaging: plugin-qualify requires plugin-hostd 0.4.0, whose plugin-hostd-
  probe measures every CLAP plugin (#94)
- omx-dsp floor 0.21.0 (#87)
- lv2-measure: the dB readings are omx-dsp's omx_lin_to_db_d (#87)
- lv2-host-probe: level_db_at reads omx-dsp's omx_lin_to_db_d (#87)
- lv2-host-probe: a NaN level stays NaN and is a failed claim, never the
  -240 dB floor (#87)
- test: native/*.c holds no log10 or pow(10, ...) of its own but one named
  line (#87)
- qualifyTargets: a target's runs and documents count only when all its runs
  gave a probe output (#94)
- Version 0.11.0
- check-installed: --out holds the qualification record and its probe output
- measurement format 1.4: the notes an instrument's cost was taken with
- clap-qualify: time an instrument at every rate with notes held
- benchmark: time an LV2 instrument holding --probe-notes notes
- qualification record: an instrument's cost row says the notes it held
- clap-qualify: send all notes off as the host sends it
- clap-qualify: sweep a stepped parameter over its whole values
- clap-qualify: keep what a plugin prints out of the lines
- README: how an instrument's cost is taken
- cost: an instrument with an audio input is timed holding notes too
- measurement format 1.5: the note sweep an instrument was counted under
- lv2_measure: play an LV2 instrument through its MIDI input
- probe judge: an LV2 instrument's verdict reads its note sweep
- classifier: judge an instrument as an instrument host plays it
- Release 0.12.0: instruments measured with notes
- deps: omx-contract 2.18.0, with HOSTING_*_CODES and vocabulary words
  (#120)
- hosting codes: HOSTING_CODE is omx-contract's HOSTING_*_CODES, flattened
  (#120)
- features: a required feature the host lacks is hosting.features.missing
  (#120)
- vocabulary: the measurement words are omx-contract's, the prose stays
  (#120)
- conformance: every hosting code and measurement word is omx-contract's
  (#120)
- audit-overlap.sh: the overlap numbers, found by name, with a self-test
  (#124)
- audit-overlap.sh: clap-qualify's scan mode and the probing programs as
  units (#124)
- audit-overlap.sh: the audit's own files are never counted (#124)
- audit: plugin-qualify against omx-clap-core's compatibility tests, by the
  numbers (#124)
- ci: run the overlap audit's self-test (#124)
- hosting-suitability: a CV port marks nothing; the host carries CV ports,
  any number against the auxiliary limit (#125)
- omx-contract 2.20.0: the contract without hosting.features.cv-ports
- the CV arm names no code: the sixteen-CV plugin's reasons equal the plain
  plugin's
- hosting codes: HOSTING_CODE reads omx-clap-core's installed TypeScript
  module, not omx-contract (#130)
- hosting-suitability: a topology past the auxiliary limit is
  hosting.topology.too-many-ports; a CLAP's feature list is no longer judged
  (#130)
- 0.13.0: floors omx-contract >= 3.0.0, omx-clap-lv2 >= 0.13.0; omx-clap-
  host is a hard dependency (#130)
- test: the leaked-removed-code control builds the code from two parts, so
  no source names a removed code (#130)
- pnpm-lock: omx-contract 3.0.0, the published release the manifest now
  names (#132)
- native: fetch the published omx-clap-core 0.14.0, omx-dsp 0.25.0 and
  plugin-hostd v0.7.0 (#132)
- lv2-measure: the provider's rtmempool kind is a --features word and part
  of the defaults, as omx-clap-core 0.14.0 offers it (#132)
- OMX_CLAP_HOST_EXTENSIONS: the seventeen omx-clap-core 0.14.0 offers,
  header order
- clap-qualify.c: the host object answers the eleven extensions omx-clap-
  core's does
- success-msi fixture: the reference rig's offer carries the eleven new
  extensions
- clap-qualify.test.ts: a plugin needing one of the eleven extensions now
  qualifies
- fixtures: fake.clap's scan golden is omx-clap-core 0.14.0's, 23 plugins,
  wide at six channels (#132)
- packaging: depend on omx-clap-core-devel 0.14.0, where the hosting codes'
  TypeScript modules install (#132)
- hosting-codes: import omx-clap-core's modules as data: sources, so Node 18
  reads them as modules (#132)
- hosting-codes: HOSTING_CODE is build-time data, no file read at import
  (#134)
- test: no browser subpath reaches a node: module (#134)
- tools: gen-hosting-codes.mjs is executable, as its shebang says (#134)
- release: plugin-qualify 0.13.1 (#134)
- audit doc: name the retired code without spelling the hosting token the
  vocabulary conformance reads (#124)
- clap-qualify scan: each file's SHA-256, audio port types, note port
  dialects
- Declare descriptor_dir, the descriptor schema and the descriptor codes
- Both scanners write scanned descriptors into descriptor_dir
- Round trip the CLAP fixture set through its scanned descriptors
- README: the scanned descriptors, descriptor_dir and the file name
- CI: jsonschema comes with the scanners, before any suite runs
- scan.py: walk lilv collections by begin, is_end and next
- release: plugin-qualify 0.14.0 (#140, #124)
- descriptors.py: the scan argument is read intermixed with the options
- release: plugin-qualify 0.14.1 (#144)
- packaging: require the runtime omx-clap-core for the hosting codes'
  modules, not -devel
- ci: the shared build workflows are called at v1, the released ref, not
  main
- README: add the repository by installing openmixer-release
- CI: add the channel with the add-openmixer action
- lv2-loader: a bundle on LV2_PATH is a directory holding manifest.ttl (#66)
- hostingLine reads the measurer's record with extractJsonRecord (#35)
- lv2-measure: say what soak mode does, not what it doesn't (#37)
- clap-loader: the --all hint says to set LV2_PATH, not unset it (#66)
- fixtures: a CLAP that crashes when it is loaded and one that hangs in
  process()
- probe runner: a wall clock per run, and the LV2 child the run located
- One writer for whole files; a record says what it did not measure
- plugin-qualify-sync: qualify every plugin once, and again when its files
  change
- fixtures: the crashing and the hanging CLAP in a directory of their own
- packaging: the sync as a service, after boot and when a plugin is
  installed
- README: qualifying every plugin on a machine
- plugin-qualify-sync: its help and its entry point name it with a colon
- debian: dh_installsystemd installs the sync's units where the release
  reads them
- Remove the --no-host-sweep flag nothing read
- CI: the commit-message check is the commit-message-check action
- README: measured and declared host profiles, the console's two tiers,
  --all over LV2 (#152)
- Measure mod-host and jalv verdicts by running the plugin, record the
  console's two tiers (#152)
- --all covers the LV2 bundles on the LV2 path as it covers CLAP (#152)
- Test the 2026-10-26 admission rows, the sabotage of the host run, and the
  mod-host helper (#152)
- State the roster fact instead of pointing into a private repo (#152)
- Write the runs that share a record file as one record, so the tiers
  survive (#152)
- Admit a plugin under mod-host with add and remove only (#159)
- probe-runner test: the shared host fixture is add and remove, as the
  admission now sends (#159)
- ci: cancel superseded pull request runs, skip the package dry run a pull
  request cannot change
- Read plugin-hostd's running-history file by its grammar (#158)
- Decide the second verdict from one history record: demote, promote on cost
  alone, never lift (#158)
- Write the second verdict into the qualification record's history block
  (#158)
- plugin-qualify adjust --history: the command, --pins with the adjusted
  verdict, the README (#158)
- lv2-measure: measure the latency and the cost at the run's rate (#163)
- Record the figures a run could not take, named by hosting code (#163)
- Test the LV2 latency and cost on plugins whose delay is known, down to the
  record (#163)
- descriptors test: the LV2 fixtures now hold fourteen plugins
- lv2-loader: a manifest that leaves lv2, rdfs or rdf undeclared still reads
- plugin-qualify-sync: the console's other tier is a second record, not a
  second plugin
- release: plugin-qualify 0.15.0
- fixtures: the fake.clap scan golden is omx-clap-host 0.23.0's, rows carry
  remote_controls
- release: plugin-qualify 0.15.1
- release: the spec says 0.15.1 too
- packaging: a package transaction in a plugin folder scans once (#168)
- packaging: the path unit names the standard folders; the settings file
  adds the rest (#168)
- packaging: the sync service carries its own limits (#168)
- packaging: the install check allows the trigger's scan, and refuses one
  that qualified a plugin (#168)
- sync tests: the path unit's standard folders are watched; the settings
  file adds the rest (#168)
- sync: a plugin that is gone leaves no record, descriptor or pin behind
  (#168)
- tools: install-roundtrip.sh, the after-install scan on a clean image
  (#168)
- debian: python3-lilv is a dependency on every suite that carries it (#168)
- commit-message-check: the self-test strings name no private pointer
- Declare the schema-floor refusal code and the id-hash prefix for
  descriptors.py#142
- version 0.16.0
- commit-message-check: the self-test fixtures are built from fragments
- doc: an in-place upgrade in an extra folder is caught by the timer, not
  the path unit
- plugin-qualify-sync.timer: rescan every 15 minutes, not just at boot
- fix doc format-version drift: README to 1.5, perRateQuantum to cpuCost
  #112
- add test guarding README and design-doc format-version claims #112
- docs-format-version test: name the design note by path segments so the
  private-refs check passes (#112)
- OMX_INPROCESS_FEATURES names the adapter's full provided list,
  inPlaceBroken always met (#118)
- OMX_INPROCESS_FEATURES: the header order, and a header test that reads the
  macros (#118)
- qualify-prune: find a plugin's descriptor by id and binary hash, not by
  its record's exact version suffix (#177)
- qualify-prune: cover a CLAP record's @unversioned stem against its
  descriptor's @<version> one (#177)
- sync service: the interpreter first in ExecStart, so the service takes the
  daemon's SELinux domain on Fedora (#188)
- version 0.16.1
- tools: the commit-message check under its own name
- ci: the commit-message job is named for the check it runs
- README: distributed records, the layer the sync reads before measuring and
  the package that ships it (#195)
- sync: tests of the distributed layer, a record applied on a matching
  SHA-256 and ignored on a mismatch (#195)
- sync: read the distributed records before measuring, and take a plugin
  only on a binary checksum match (#195)
- records package: tests of the tool, a .deb whose members, control and file
  list are read back (#195)
- plugin-qualify-records-package: the Debian package of a device's
  qualification records (#195)
- sync: a set's record of other bytes of the plugin is passed over, not
  taken for a binary that differs (#195)
- README, design note: the measurement grid, the memory bound and how long a
  run takes (#193)
- tests: every cell of the grid is asked for and recorded, the verdict reads
  the host's cell, a run past the memory bound is probe.oom (#193)
- native: under the memory bound the interposer exits 121 on a refused
  allocation; a fixture that takes memory by the rate (#193)
- the grid: every declared host's rate and quantum, LV2 on the same cells as
  CLAP, runs merged into one probe output, a bounded memory (#193)
- judge: a host's cost is read at its own cell, and a failed cell is named
  by its outcome (#193)
- README: every record cell carries latency, its figures or why there are
  none (#201)
- tests: a record keeps a cell's two latency figures and names the reason
  for a cell without them (#201)
- record: a grid cell without a latency figure says why, by the contract's
  word and the hosting code (#201)
- sync: a .clap with several plugin ids is pinned and recorded once per id,
  each with the file's path (#202)
- version 0.17.0
- release: the deb build container installs python3
- version 0.17.1
- The default grid is the full one: every rate times every block size (#212)
- The sweep test runs the fast grid: it tests the budget of a hung plugin,
  not the grid (#212)
- Pin each CLAP file under its own key; descriptor writes get a timeout per
  plugin (#202)
- Test that files holding the same CLAP id stay separate targets (#202)
- Test that the descriptor writer's timeout is per plugin (#202)
- The sync removes the records of an installed plugin's other bytes,
  referenced or not (#198)
- Release PR plugin-qualify 0.17.2
- The mod-host and jalv admissions run on the device's LV2 directories
  (#224)
- plugin-qualify-sync takes a lock: a second run waits, or with --no-wait
  leaves a marker for the holder (#222)
- A pin holds the files plugin-hostd names for the plugin (#228)
- Publish the descriptor directory and files world-readable (#221)
- Publish /var/lib/omx world-readable from the package and report an
  unreadable descriptor directory (#221)
- An LV2 record carries its run under plugin-hostd's LV2 adapter (#223)
- A cell the probe did not measure keeps the plugin's declared latency and
  says why (#201)
- The unmeasured-latency LV2 test expects the declared figure beside the
  reason (#201)
- ci: the plugin-hostd the tests install is 0.15.0 or later (#228)
- test: the install action's plugin-hostd floor is 0.15.0 (#228)
- version 0.17.3: plugin-hostd 0.15.0 floor, pins from --pin-files (#228)
- trigger-scan: without systemd leave a pending marker instead of qualifying
  inline (#237)
- Release 0.17.4 (#237)
- Pins on disk get plugin-hostd's files on upgrade and at every sync start,
  measuring nothing (#239)
- version 0.17.5: pins refreshed from plugin-hostd on upgrade and at every
  sync start (#239)
- docs: state facts in the present, without dates in the pages
- Say decided and decision in the comments, as the maintainers write it
- A scoped sync keeps the pins of what it did not scan (#247)
- An LV2 plugin's isolated tier is omx-clap-host through the LV2 adapter
  (#250)
- A host that never started is no evidence; the adapter decides only when it
  measured (#250)
- RT-unsafe rates conditional, isolated in the pin, never refused (#196)
- Live fixture tests read the RT-unsafe plugin as isolated, not refused
  (#196)
- native: build the LV2 provider against omx-clap-core 0.23.0, the packages'
  floor (#146)
- hosting-codes: regenerate from omx-clap-core 0.23.0 (#146)
- design: memory footprint, growth, limit and a verdict per host profile
  (#114)
- native: the footprint of an instance, and the soak's readings past warm-up
  (#114)
- The verdict reads memory against the host's budget, and the soak reads
  leaks (#114)
- RLIMIT_AS on plugin-qualify's direct spawns, off for a sanitizer build
  (#114)
- check-installed: the RT-unsafe fixture is conditional and pinned isolated
  (#196)
- Floors: plugin-hostd 0.15.3 and omx-clap-core 0.25.1 (#114)
- debian: the two floors in the form the others are written
- test: the install action's plugin-hostd floor is 0.15.3 (#114)
- README: state the leak rule, no pointer into design notes (#114)
- native: make deps fetches omx-clap-core 0.25.1, the package floor (#114)
- native: the leaking LV2 fixture touches its leak where the compiler cannot
  drop it (#114)
- An RT violation while notes play rates conditional, isolated in the pin
  (#196)
- version 0.18.0: memory judged per host, an RT violation under notes is
  isolated (#114, #196)
- plugin-qualify-sync.service: temporary files under its own runtime
  directory (#192)
- host-admission: the jalv run ends at its deadline with SIGKILL (#187)
- native: a conformance test that the timing runs on the thread whose policy
  the record reads (#214)
- Probers: OMX_PROBE_MEMORY_ONLY takes the footprint and nothing else (#114)
- plugin-qualify-sync --rejudge and --memory-only: keep the records through
  an upgrade
- README, man page and settings: --rejudge and --memory-only
- version 0.18.1: re-judge the records offline, take the footprints alone
- qualify-sync: a plugin the machine left unmeasured is measured again, and
  a run the machine failed ends failed (#192)
- qualify-sync: an LV2 plugin is the bundle lilv loads, its record keyed by
  its uri and binary (#199)
- plugin-qualify-sync --adapter-only, and an isolated plugin is offered
- qualify-sync test: types the lint configuration checks (#192)
- version 0.18.1: the adapter-only pass, and an isolated plugin is offered
- A silent instrument under a held note does not read as qualified
- An LV2 file named by a percent-encoded IRI gets a pin
- clap-qualify, lv2_measure: each cost figure prints the policy it was timed
  under (#214)
- The isolated step: an RT-unsafe plugin is isolated only once it ran alone,
  in the same pass (#249)
- README: the isolated step and --isolated-only (#249)
- Old isolated records stay offered and owe the step; a new record missing a
  step is refused (#249)
- qualify-rejudge test: the step owed on the record that reads isolated
  (#249)
- The adapter run's level problem is not an unmeasured-reason word
- The descriptor round trip counts the spaced fixture
- isolated step: a probe's crash or hang stays its outcome, the tool is
  executable, the package check names isolated_signal (#249)
- isolated step: each command has the sync's budget, so a plugin that hangs
  in add ends there (#249)
- isolated_signal opens libjack at run time, as jack_peak does, and the
  package needs no JACK to build or install (#249)
- version 0.18.2: a silent instrument under the adapter, and a pin for a
  percent-encoded name
- The sweep test allows for the hanger's isolated step, and checks its
  record shows it (#249)
- version 0.18.2: the notes name the isolated step (#249)
- tests: the isolated step twice in a row, and tried again after not running
- The isolated step runs for every plugin of a pass, and again after it
  could not run
- plugin-qualify-sync.service gives the plugins a HOME
- A private jackd is reaped even when its stop gives up
- version 0.18.3: the isolated step for every plugin of a pass, and a HOME
  for the sync's unit
- tests: the isolated step on an instrument, silent until it hears a note
- The isolated step plays an instrument notes it can hear
- tests: the adapter pass plays a real instrument, mda Piano from the
  distribution
- sabotage, to be reverted: the adapter pass sends no note, to show the
  real-instrument test go red
- Revert the sabotage: the adapter pass plays its note again
- version 0.18.4: the isolated step plays an instrument notes it can hear
- tests: a drum kit that answers only some keys, under the adapter pass and
  the isolated step
- tests: the drum fixture's LV2 plugin has its own URI
- The held note test plays a wide range of keys, in the adapter pass and the
  isolated step
- tests: the fixture set counts the drum kit
- tests: the LV2 fixture set counts the drum kit
- version 0.18.4: the notes name the wide range of keys
- clap-qualify: a fixture that aborts when activated again at another rate,
  and the test that it is measured at every rate (red)
- clap-qualify judges each rate in an instance of its own; a record says how
  its probe child ended and how loaded the machine was; sync counts per
  plugin
- jack registry: the pass frees the server rows of its own dead servers
  (red)
- adapter pass: free the server rows of its own dead jackds, and wait for
  jackd to end before a KILL
- tests: a private JACK server stops on its TERM, not by the KILL after the
  wait, red
- adapter pass: a private jackd stops on its TERM, passed to its own pid by
  the reaping shell; a TERM to the group left it running and every stop
  KILLed it, leaving its registry row
- lv2-measure: a fixture that reads its control at activate, as swh's IIR
  filters do; the measurer crashes it, red
- lv2-measure: every instance has its ports connected before it is
  activated, as every host does; the lifecycle loop activated them
  unconnected and crashed swh's IIR filters
- lv2-measure: a fixture that aborts at instantiate without a display, as a
  Qt plugin does; the measurer gives it none, red
- lv2-measure: a run without a display names Qt's offscreen platform, so a
  Qt plugin instantiates as under the Zynthian's X server instead of
  aborting
- descriptors test: 18 LV2 fixtures, with activate-reads and needs-display
- version 0.18.5: a private jackd stops on its TERM; lv2_measure connects
  before activate and gives Qt a platform
- lv2-measure: abi-breaker.lv2, a fixture whose third run returns with
  callee-saved registers changed; the measurer must measure it to the end
  and name it, red
- lv2-measure: every call into the plugin through omx-clap-core's guard; the
  record's abi field names the first that changed a callee-saved register
- judgment: a plugin whose call changed a callee-saved register is
  conditional, isolated only (hosting.stability.callee-saved-clobbered);
  omx-clap-core 0.26.2 floor; docs note
- lv2-measure fixture: the abi-breaker's C symbols kept under link-time
  optimisation
- sync: a memory gap alone takes the isolated step, and a plugin the step
  decided gets its pin back from its record
- tests: a host with no JACK client is no evidence, and lilv loads by its
  soname
- a host with no JACK client is no evidence about the plugin; lilv is a hard
  dependency, loaded by its soname
- hosting codes: the generated file as main has it
- fixtures: the fake.clap scan golden is omx-clap-host 0.26.4's, 24 plugins
  with abi-breaker
- ci: the shared checks run from FreeMixer/.github's public-sources-check,
  and no copy is kept here
- commit-msg: the shared stub as FreeMixer/.github#114 has it
- commit-msg: the shared stub with its licence lines, as
  FreeMixer/.github#119 has it
- scan: units are spelled by omx-contract's units sheet, and no table of
  units is kept here
- docs: the notes move to openmixer.org; the comments state the behaviour
- packaging: no markdown in the packages; their descriptions name
  openmixer.org
- packaging: the package installs its licence and the short README
- sync: judge a distributed record again, and measure one that never took
  latency
- packaging: mod-host is suggested, not recommended
- compare: every plugin under omx-clap-host, plugin-hostd, mod-host and jalv
- compare: the JACK server ends on SIGTERM, and a container is told to give
  it /dev/shm
- compare: the server's log goes to a file; non-finite output fails; CLAP
  plugins by their id
- rt-watch: the report is written through stdio, so <fcntl.h> is not
  included
- compare-host: the script is executable, as its shebang says
- native: link pin.h consumers with pkg-config --libs plugin-hostd
- release: plugin-qualify 0.19.0
- native: the JSON string literals are spelled by omx-contract's one writer
- grid-runs: the live memory arm reads the runner's own answer, and CI
  cannot skip it
- fixtures: the probe output names no machine
- native: the pin header is plugin-pin's
- The pin's repository is plugin-db: every name follows
- wave-deps: plugin-db
- pins: a uri with a space is one quoted word
- pool step: the CLAP thread pool is granted by measuring it
- pool step: a sweep over CLAP fixtures pins what the step said
- descriptors test: the CLAP fixture set is 23 with the four pool fixtures
- pool step: the plugin is watched on real helper threads, and a pool whose
  helpers run nothing is named
- release 0.19.0: the changelog names the helper-thread watch of the pool
  step
- clap-qualify: the pool's threads live in pool-host.c, and a run with a
  pool times nothing
- lv2: look up a URI with a scheme by URI, only a bare or file: argument is
  a path
- plugin-qualify 0.19.0: drop the floor-only plugin-db BuildRequires; SPDX
  line on pin-refresh.test.ts
- plugin-qualify 0.19.0: omx-contract floor 3.9.1, the first release with
  omx_json_write.h (the fetched 3.9.0 headers lack it, so native/ did not
  build)
- plugin-qualify 0.19.0: tools/pool-step.mjs is executable, as its shebang
  says
- plugin-qualify: .githooks/commit-msg is the shared stub of
  FreeMixer/.github v1
- plugin-qualify 0.19.0: build the RPM for fc44 only until the channel has a
  fedora 45 tree
- plugin-qualify 0.19.0: the install check downloads the fc44 RPM artifact
  by the name the shared build gives it
- records-package: plugin-db-qualification packages, bound to this minor
- Release 0.19.1: the ranges follow plugin-db 0.2, protocol 0.4, plugin-
  hostd 0.19 and omx-clap-core 0.30
- release: build for Fedora 45 too, the channel serves what the build
  installs
- omx-clap-lv2 and libomx-clap-core ceilings follow omx-clap-core 0.30
- probe: a run's child stderr is kept beside its record
- 0.19.4: a probe run's child stderr is kept beside its record
- omx-dsp floor 0.31.0, ceiling below 0.32; the deb job runs only after the
  RPM passed
- refreshPins says why a pin was not refreshed (#316)
- Release 0.20.0
- host class: x86_64 from uname -m is x86-64 (#316)
- record: a cell not attempted is labelled not-attempted, not probe-error
  (#316)
- isolated pass: a plugin with no pin is pinned once its step has run (#316)
- lv2-measure: a cost and latency run takes each plugin's pin (#316)
- sync: a distributed set applies only at the cell it was measured at
- footprint: the record states the notes held (voices) the figure was
  measured at (#316)
- records-package: one package per cell of a run
- isolated step: a conditional reason beside the memory gap owes it too
- judged layer: a record converted to plugin-db's judged layer; the latency
  line and the rules declared once
- judged-layer: the command that prints a record's plugin-db layer, or why
  it has none
- fixtures: the Pi records are named for the plugin-qualify that wrote them,
  not a date
- judged-layer: cite plugin-db's records design note by its public issue
- tests: an LV2 cell holds latencyMs beside its latency
- Release 0.20.1
- ci: packaging runs on v* tags and workflow_dispatch only
- workflows: run in Open-Mixer while FreeMixer is restricted
- 0.19.2: LV2 names with a space, no fake isolated debt, adapter run for
  failed probes, Pi cells at 96000, no JACK server stops the run
- tests: the sweep that admits an LV2 plugin under omx-clap-host has a JACK
  server, as a run with none now stops by name
- check-installed: the sync gets a dummy JACK server for the LV2 fixture,
  or, where jackd is not installed, must name the missing server
- qualify-sync: a stray comma from the last change
- 0.19.2: a CLAP file whose name holds a space is pinned, as one percent-
  encoded word
- A descriptor name writes a non-ASCII id one '_' per UTF-8 byte, as plugin-
  hostd reads it
- measure an instrument's latency to its first sample above silence, not its
  attack
- descriptors test: the fixture bundles are 21 since synth-attack and synth-
  delay joined
- adapter admission: give a sampler its content before the notes
- release: a dispatch can release an existing tag
- native, githooks: fetch the deps and the hook checker from Open-Mixer
- workflows: run in Open-Mixer while FreeMixer is restricted
- lsan.supp: liblilv's world leak through a stripped library
- release: a tag released by source-ref builds the arm packages too
- workflows: run in Open-Mixer while FreeMixer is restricted
- native: protocol.h from plugin-hostd-protocol where no -devel is installed
- Release 0.20.2
- check: a refused row's stderr must be readable back from its record
- release: build the DEBs beside the RPMs
- sync: the isolated and pool steps start plugin-hostd on the directories
  the sync scanned
- isolated-step: a refused add carries plugin-hostd's own reason
- tests: the steps and the daemon search the directories the fixtures are in
- packaging: the package metadata names the Open-Mixer repository
- sync: the directories scanned are the ones plugin-hostd --search-path
  prints
- packaging: the path unit's folders and the installed check from plugin-
  hostd --search-path
- Release 0.20.3
- tests: the sweep's sync runs take their directories from a plugin-hostd
  --search-path stand-in
- Name Open-Mixer and OpenMixer, not FreeMixer, in the manual page, the docs
  and the CLAP host
- qualify: the console is judged at 96000/256, and 96000/1024 stays a
  measured cell (#19)
- qualify: an LV2 instrument is played with the declared count of notes held
- lv2-measure: an instrument is given time to build its sound, timed
  sounding, and timed at each count of notes
- qualify: an LV2 instrument is timed at the declared curve of notes, and
  the record keeps it
- lv2-measure: an instrument that sounded and died away is timed; only one
  that never sounded is silent
- docs: an LV2 instrument's probe count, its curve of notes, its settle and
  its silence
- types: a local shim declares omx-contract's untyped ./catalog export (#22)
- test: text-catalog-conformance turns red for a code without catalog
  entries (#22)
- catalog: ca and es translations for the five compare host-presence codes
  (#22)
- text-codes: codes for compare's verdict and reason sentences (#22)
- catalog: ca and es translations for compare's codes (#22)
- lv2-measure: an instrument with an audio input is played, by its class
  lv2:InstrumentPlugin
- compare: read verdict and reason sentences through the catalog, not raw
  source (#22)
- text-codes: codes for the pin surface's hostd-pin-files reasons (#22)
- catalog: ca and es translations for the pin surface's codes (#22)
- lv2-measure: an instrument's audio inputs carry silence in the cost pass
- lv2-measure: the voice curve is timed with every parameter at its default
- clap-qualify: the voice curve, timed with every parameter at its default
- qualify: every process that loads a plugin starts with a HOME of the run's
  own
- pool step test: the sweep over the two synth fixtures times one point of
  the voice curve
- tests: EQ10Q-shaped fixtures for a bypass toggle and a duplicate port
  symbol, red (#27)
- scan: a toggle named bypass means bypass; a duplicate port symbol refuses
  the plugin (#27)
- tests: refusal-codes reads a placeholder name the type checker can prove
  is a string (#27)
- commit-msg: the hook is the shared stub again, byte for byte
- descriptors test: the fixture bundles are 27 since the instrument fixtures
  joined the eq10q ones
- ci: a pull request fails when package.json names the wrong repository
- release: a staged run publishes to the staging channel
- record-figures: a reader of one record's figures at a rate and quantum
  (#37)
- plugin-db: the omx-files/1 digest a pin folds its files into (#38)
- plugin-db: pin and put-judged calls into its store (#38)
- describe: oracle and fixtures, red (no describe.c yet)
- catalogs: the Catalan entry is a person's, by: human
- catalogs: es, fr, de, it and pt from the English source sentence
- packaging: one language pack per listed language, at /usr/share/plugin-
  qualify/catalogs
- packaging: the rpm spec's CLAP floor follows debian's, 1.2.10 (#30)
- test: the spec and debian/control agree on the CLAP floor (#30)
- text codes: the reason codes and their sentences live in schema/codes.json
  (#22)
- catalogs: the compare and pin sentences in the six listed languages (#22)
- pin files: the reasons are codes (#22)
- compare: the two reasons the tools still wrote inline are codes (#22)
- catalogs: the forty ca sentences carry what wrote them (#22)
- build against plugin-db 0.4
- describe: the scan, taken in from plugin-hostd, in C
- ci: the native build installs cJSON, which describe's JSON reader needs
  (#31)
- describe: the moved files say where they came from, in plain words (#31)
- plugin-db: the store's comment names plugin-db's documentation, not a path
  (#38)
- release: 0.20.4, built against omx-clap-core 0.32
- packaging: 0.20.4 floors to plugin-db 0.4.1 and plugin-hostd-protocol
  0.5.7
- tools: gen-text-codes.mjs is executable
- packaging: 0.20.4 floors to omx-clap-core 0.32.3 and plugin-hostd 0.20.5
- test: pin-refresh's live arm is given an LV2 path naming its plugin in its
  bundle alone
- test: pin-refresh's live arm has an LV2 directory of its own, and says why
  a refresh was kept back
- release 0.20.4: the changelogs name #52
- test: a tool or test a source cites exists (red)
- record-figures: the citation of a Python twin goes; the fork reads figures
  through plugin-db
- release: a dispatch can catch a served version up (Open-Mixer/.github#49)
  catch-up hands on to build-rpm.yml and build-deb.yml, which build and
  publish only the cells of the set the version of source-ref lacks in the
  channel and never rewrite a served file. The install-and-qualify job
  skips, saying so, an image whose cell the catch-up did not build, and
  qualifies the new one.
- test: a measuring pass gives its memory back, and a bound ends a pass, not
  the run (red)
- test: the measurer sends an integer port integers and a toggled port 0 or
  1 (#29)
- here: the facts of this machine for a plugin-db query, --json by plugin-
  db's keys (#56)
- test: a lifecycle reading keeps the code of cycles the memory bound ended
  (red)
- lv2-measure: every pass that makes an instance runs in a child of its own
  (#28)
- measurement: readLifecycle keeps unmeasuredReason and unmeasuredDetail
  (#28)
- lv2-measure: an integer port gets integers, a toggled port 0 or 1 (#29)
- The organisation's name: FreeMixer becomes Open-Mixer and OpenMixer
- ci: an ordinary run builds against the channel, not the staging channel
- Contract files keep the $schema the floor's reader reads
- test: the repository.url sabotage keeps the value v0.20.2 shipped
- ci: every omx package comes from the channel, refused from staging;
  staging added back to show it fire (red, D25)
- ci: the staging channel out again: an ordinary run builds against the
  channel (D25)
- test: a decaying patch's voice curve rises with the notes held (#26, red)
- test: a decaying CLAP patch's voice curve rises with the notes held (#26,
  red)
- probers: an instrument's held notes are struck again as its cost is timed
  (#26)
- test: the LV2 fixture set is 28 with stepped (#29)
- test: the LV2 fixture set is 28 with synth-decay (#26)
- lv2-measure: a pass in its own child hands back what it changed of the run
  (#28)
- test: a voice-curve pass that crashes ends alone and the run writes its
  document (#28, red)
- lv2-measure: a latency or cost pass that crashes ends alone as probe-
  crashed (#28)
- test: the LV2 fixture set is 29 with synth-crash (#28)
- test: a timing proof reads the load: it warns on a loaded node and fails
  on a quiet one (red)
- tests: a cost test's timing proofs read the load: warn on a loaded node,
  fail on a quiet one
- release: 0.20.5, built against the 3.18.0 pass's releases
- packaging: 0.20.5 floors plugin-hostd-protocol >= 0.5.9 and omx-dsp >=
  0.32.1
- Merge main into the lane: the decaying-patch curves are timing proofs
  (#26)
- release 0.20.5: the changelogs name #62 (ZamVerb) and #61 (a pass that
  ends on its own)
- commit-msg: take the current stub from the checker's release line
- ca: translate qualify.compare.load-resp
- The sync fills plugin-db's store, in plugin-db's grammar (#73)
- plugin-qualify --version answers as its sibling tools do (#72)
- qualify: a killed jalv leaves its state directory in the run's scratch
- hosting codes: regenerate for omx-clap-core 0.32.5, which adds
  rtSafetyOwnThreads
- release.yml: the install matrix holds no cell the build does not make
- commit-msg: the shared stub without the old FREEMIXER names
- plugin-qualify: the Pi's records are a plain fixture, and the upgrade
  scriptlets no longer refresh pins
- qualification domain: contract.d/qualification and its TypeScript render,
  moved from omx-contract (omx-contract#81 move 2)
- qualification domain: memory-bound is a declared word the measurer reads
  rendered, and the rpm and deb install the domain (omx-contract#81)
- schema addresses: the descriptor writers and their field fixtures name
  https://openmixer.org/schema/omx-contract/v3/, not a code-hosting address
- qualification domain: items named QUALIFICATION_*, $schema stated, no
  render, words read from the installed JSON
- qualification domain: the C codes header is removed, no item is marked for
  one
- qualification domain: a page hands the document with init(doc), the CLIs
  read OMX_CONTRACT_PATH, the library reads the installed path only
- qualification domain: the TODO beside the schema const names omx-
  contract#113
- qualification domain: info.x-stability is required (experimental or
  stable) and the document states experimental
- qualification domain: OMX_CONTRACT_PATH is a colon list whose first
  directory holding the domain wins, and $id must be the domain's
- test: the qualification domain ships in plugin-qualify-contract, installed
  by the installer's domain mode (red)
- test: the spec and debian/rules call the installer's domain mode directly;
  fmt check uses the installed command (red)
- packaging: install the qualification domain with the installer's domain
  mode
- packaging: the qualification domain ships in the plugin-qualify-contract
  subpackage
- packaging: plugin-qualify requires plugin-qualify-contract of the same
  version
- qualification.json: the one formatting of omx-contract fmt
- test: the installer call spans its continuation line
- packaging: omx-contract floor 3.20.0, where the installer's domain mode is
- test: stanza returns the found paragraph without an index read
- packaging: the contract package synopsis starts without an article
- release: install plugin-qualify-contract with the package, rpm and deb
- packaging: ship ajv in the installed package, beside the code that imports
  it
- ci: the unit jobs install omx-contract 3.20.0 from the channel
- release: the install job proves the installed program loads its run-time
  modules and domain
- test: the installed package carries every module the built program imports
- ci: the tests that need omx-contract installed run in a Fedora container
  job
- test: the bundled dependency trees carry no dotfile, spec or test
  directory (red)
- packaging: prune the bundled dependency trees to what the packages publish
- packaging: floors only, no version ceiling on a dependency
- test: the records package depends on plugin-qualify by a floor only (red)
- records package: depend on plugin-qualify by a floor only
- release: 0.20.6, the qualification domain in plugin-qualify-contract
- ci: the shared deps-render check holds this repo's packaging to floors
  only
- Test: the words the records hold are items of the qualification domain
- Add the record store's words to the qualification domain (1.2.0)
- Export the record-only dimensions once and read them in the test
- QUALIFICATION_VERDICT_HOSTINGS holds every hosting path the producer
  writes
- Test: the adapter code kinds and the memory-bound outcome are items of the
  qualification domain
- The qualification domain 1.3.0: the adapter code kinds and the memory-
  bound outcome are read from it
- The adapter code kinds and the step codes hold every word their producers
  emit
- lint: the one lint workflow runs the shared trigger gate
- ci: the suite runs by workflow_dispatch only; public-sources moves to
  lint.yml
- release.yml: the install matrix is derived from the build matrix, declared
  once
- test: no reason or error of plugin-qualify's own is English inline (#42)
- reasons and usage errors are codes of schema/codes.json (#42)
- ci: the language packs job runs on the organisation's runners and fills
  its own gaps (#42)
- ci: the language packs container resolves the router through the cluster
  DNS (#42)
- test: own threads are conditional under own-threads and groupable; the
  audio thread's calls stay violations (red)
- hosting: own threads are conditional and groupable; the pin, the hosting
  and the tiers follow the reasons
- test: a plugin with a thread of its own reads own-threads with a clean
  audio thread, one verdict over five runs (red)
- rt-safety arm: the audio thread and the other threads counted apart, and
  the threads the plugin started
- test: a tier offers a plugin that started threads of its own, which never
  runs alone (red)
- tiers: a tier offers a plugin whose measured verdict shares a worker, as
  it offers a qualified one
- docs: the audio thread decides; own threads are conditional and groupable
  (D20, #53)
- test: lv2-measure's other-thread counts come back from the rt-safety child
  (#53)
- rt-safety arm: under a host's thread pool the helpers' calls stay the
  verdict's (#53)
- note sweep: under a host's thread pool the helpers' calls stay the
  verdict's too (#53)
- test: the LV2 fixture set is 31 with worker-allocates (#53)
- Refuse a Fedora 44 reference in the workflows (#120)
- Build and test on Fedora 45; the RPM is x86_64 only (#120)
- Name Fedora 45 in the container image and the install notes (#120)
- release: 0.20.7, the qualification domain words and the Fedora 45 packages
- Fix the comment above the Fedora check in lint.yml (#120)
- Keep the lint.yml comment clear of the pattern the check refuses (#120)
- docs: the qualification record's package object (#123)
- test: the record's package object is read from the package manager and
  maps onto the store's columns (#123)
- The qualification record holds the package its binary came from (#123)
- rt-interpose: the other threads' counters are atomic in both builds
- lv2-measure: ownThreads is left out when the thread count is unknown
- test: an entry point run through a symlink refuses as it does by its own
  path (red)
- entry points: decide "run, not imported" with omx-contract's isMain
- docs: the qualification store design for plugin-qualify-sync (#125)
- lint: run the CLAP floor check on a pull request (#126)
- tests: the sync on the qualification store, red first (#125)
- test: a package distro or arch the domain does not hold is null, and the
  arch is the owner's own (#123)
- The package's distro and arch are the domain's words or null (#123)
- docs: a package distro or arch outside the domain's words is null (#123)
- store: the sync's client of the qualification store, the pin match and the
  stored record form (#125)
- rejudge: judge from the store's rows alone, the passes put through the
  store (#125)
- sync: read and write the qualification store; remove the JSON layers and
  their settings (#125)
- store records: a crashed CLAP probe carries no host extensions, the file
  list is the pin's (#125)
- tests: the sync's suites on the store's stand-in, in place of the record
  directories (#125)
- docs, packaging: the store in the sync's documentation; the packages
  Require the store's (#125)
- tests: the records package no longer claims the sync reads its set
  directories (#125)
- check-clap-floor: run by real path, not a file URL string (#126)
- tests: the qualify runner's rule, before the runner (R-112)
- the qualify runner: a spool request is qualified isolated and always gets
  a verdict (R-112)
- the qualify runner's probe end has its own name, clear of the records'
  (R-112)
- store client: verdicts as the reader prints them; a NULL host_extensions
  reads as an empty list (#125)
- tests: the store commands run with the installed contract directory (#125)
- tests: the store commands' contract directory can be named for the run
  (#125)
- release: the install job takes its cells and runners from check-matrix,
  arm64 first (#130)
- release: a staged run names the trixie arm64 cell it builds (#130)
- tests: the contract tests' record carries the probe load the store
  requires (#125)
- README: install instructions for Fedora 45 and Debian trixie arm64
- tests: the contract tests' record holds only the host profiles the domain
  names (#125)
- tests: the contract tests' record is today's writer's, judged for the
  profiles the domain names (#125)
- ci: turn the commit identity check on for pull requests
- sync: put the record without the fields the store maps to no column (#125)
- sync: the record put always lists what was not measured, empty when
  nothing was left out (#125)
- deps: the lockfile resolves @openmixer/omx-contract 3.20.2
- tests: the contract tests keep one path-absolute case, the binary's own
  path (#125)
- tests: the re-judge's unreadable record lacks a count under an interposer
  (#125)
- deps: omx-contract is a floor only, 3.20.2 wherever it is built against
- test: the copied clap-floor script resolves omx-contract
- The qualification domain 1.4.0: QUALIFICATION_ADAPTER_HOSTS, the hosts a
  plugin ran under (#135)
- tools/release-matrix.mjs: executable, as its shebang says (lintian script-
  not-executable, #130)
- release-matrix: deriveMatrix returns the install architectures, not
  literal cells (#130)
- tests: the pin match compares plugin-hostd's list, red first (#125)
- sync: the pin set compared is plugin-hostd's list; a record's provenance
  is not put; dead code out (#125)
- The qualification domain 1.4.0 holds the pin verdicts and the history
  words (#135)
- tests: adjust, judge and judged-layer on the store, red first (#125)
- adjust, judge, judged-layer on the store; checkStderrKept removed (#125)
- tests: every field the writer maps is kept, red while stripped (#125)
- sync: put the record with every field the store maps (#125)
- ci: the omx-contract 3.20.2 floor in the jobs that read it
- ci: the CLAP floor lint job installs the dependencies too
- tools/release-matrix.mjs: executable again, as its shebang says
- package: tools/release-matrix.mjs does not ship
- tests: adjust reads the scope's records, the user layer over the base, red
  first (#125)
- adjust: read the scope's records, the user layer over the base (#125)
- tests: a record run under mod-host or jalv is put, not refused (#125)
- ci: the store contract tests run with the store's commands installed
  (#125)
- docs: name the store spec by its file and repository, not its path (#125)
- check-installed: the installed sync runs on the store, not a record
  directory (#125)
- records-package: the argument is a records directory, not the sync's
  (#125)
- ci: the cluster DNS only when the job runs on our runners
- ci: the cluster DNS guard tests the hosted image family
- tests: an absent store base is an empty base layer, red first (#125)
- store: an absent base is an empty base layer; floors at 2026112001 (#125)
- tests: the reader's answer with an absent base, against the real command
  (#125)
- check-installed: the user layer is where the store's commands put it
  (#125)
- release: the install comments say an absent base is an empty layer (#125)
- ci: the catalogs job only checks; the fill runs on the shared fill
  workflow
- Test, red first: the qualification domain is plugin-hostd's, read from the
  installed place (sorting pass, V5)
- tests: the judging code compares a probe's output with the probe domain's
  words (red)
- The qualification domain is plugin-hostd's: this package reads it from the
  installed place (sorting pass, V5)
- Floor plugin-hostd-contract at 0.21.0, pin the exact domain (sorting pass,
  V5)
- tests: describe takes the scopes of a field dump from the scan domain
  (red)
- describe: the scopes of a field dump are the scan domain's words
- probe words: the judging code reads the outcome and signal words from the
  probe domain
- build-native: say what the omx-clap-core-contract floor is
- tests: the sweep reader and the crash table name signals with the probe
  domain's words (red)
- tests: the signal sites test carries the sweep reader's full row (red)
- signal sites: the sweep reader and the crash table read the probe domain's
  signal words
- tests: the probe domain is plugin-hostd-protocol's, the packages floor its
  contract package (red)
- probe words: the probe domain is plugin-hostd-protocol's; the packages
  floor its contract package
- tests: the probe domain floor is plugin-hostd-protocol-contract 0.8.0
  (red)
- packaging: the probe domain floor is plugin-hostd-protocol-contract 0.8.0
- tests: describe's oracle is built where the channel serves the loader
  (red)
- ci: describe's oracle is built and run in the Fedora 45 container job
- catalogs: 450 entries made by draft-prose in ca, de, es, fr, it, pt
- release: 0.20.7 carries main: the domain 1.4.0, codes for reasons, the
  record's package
- packaging: plugin-hostd floor 0.20.8
- tests: two sets at the machine's cell, the store's claimant taken, red
  first (#152)
- sync: take the record the store's claim names at the machine's cell, whole
  (#152)
- V5: the qualification domain is plugin-hostd's; plugin-qualify drops its
  copy and reads the installed one
- V8: the probe words are plugin-hostd-protocol's; the judging code reads
  them from its installed domain
- V9: describe takes the scopes of a field dump from omx-clap-core's scan
  domain
- V6: plugin-qualify's own codes are a domain, `qualify`; schema/codes.json
  and the generated map are rendered from it
- V18: the running-history keys are read from plugin-hostd's `history`
  domain; the skipped check is gone
- M6: the meanings a designation names are held to omx-contract's closed
  list of meanings
- V19: describe is plugin-hostd's: this package drops its copy and the
  format tables
- catalogs: the hand-written entries of the two new judged codes are
  removed; the language-pack fill makes them
- catalogs: 12 entries made by draft-prose in ca, de, es, fr, it, pt
- ci: every pull request body closes an issue
- merge fallout: the imports the dropped writeUnmeasuredRecord left are
  removed
- container-tests.txt: the header names the store commands and
  STORE_CONTRACT_DIR again
- judged-layer test: a layer other than user or base is refused by
  qualify.judged.layer-one-of
- omx-clap rename: read the new names
- qualify-pool: the comment names the pin pool words new home, plugin-hostd-
  protocol pin domain (PIN_POOLS)
- omx-clap rename: the leftovers
- omx-clap rename: prose naming the package says omx-clap
- V24/27: the LV2 unit words are plugin-db's lv2 domain
- V24/27: an openmixer unit spelling is matched exactly as the domain writes
  it
- Revert "V24/27: an openmixer unit spelling is matched exactly as the
  domain writes it"
- V24/27: a test cites the domain's rule for the openmixer unit spellings
- V25: ORACLE_FLOOR_RATES and RT_HARD_TARGET are omx-dsp's
- release: plugin-qualify 0.21.0 (the sorting pass)
- packaging: every floor on a package this delivery releases is its
  delivered version
- packaging: the hosting-code modules come from omx-clap-libs, the runtime
  package that ships /usr/share/omx-clap/ts
- history: the keys are read from plugin-hostd's domain plugin-
  hostd/history, item PLUGIN_HOSTD_HISTORY_KEYS
- test_scan: the two refusal tests hide the installed contract directory
- the old-home grep: the guards build the old names from parts
- test-setup: the test contract directory holds the plugin-db domain too
- store-export: the store writer's Python is named in its own repository
- test: every workflow and the Containerfile ask for Node 26 (red)
- workflows, Containerfile: Node 26 everywhere
- qualify-sync test: the lock tests order two runs by the lock, not a 300 ms
  sleep
- test: a sync names every plugin the machine left unmeasured (red)
- qualify-sync: name every plugin the machine left unmeasured
- test: a record --out writes names its binary below the install root (red)
- records: a record names its binary below the install root wherever it is
  written
- test: a records package names its cell in the provenance's grid (red)
- records-package: the provenance names its cell in grid, as the store reads
  it
- make docs-site and docs.yml: the commands' man pages and guide published
  per release under /reference/plugin-qualify/ (Open-Mixer/.github#242)
- fixtures: the Pi's records live only under records-rpi5
- test: plugin-qualify-sync --plugin gives one plugin a record, a pin and a
  descriptor, and --under-load keeps its figures out of the store (red)
- qualify domain 1.1.0: QUALIFY_RUN_CONDITIONS, the word measured-under-load
- plugin-qualify-sync --plugin <target> [--under-load]: one plugin, never a
  scan
- qualify-spool: only an isolation that holds may start a check (lint green)
- test: QUALIFICATION_REASON_PARAM_WORDS holds every step the adapter can
  name (#169)
- tests: probe output format 2, the cost unit is nsPerSample (red first)
- readProbeOutput: probe output format 2, the cost unit nsPerSample is
  required
- packaging: every shipped script is executable, so lintian passes the DEB
- release: the Fedora install check names omx-clap-libs as the owner of the
  hosting codes
- release: a rerun keeps the tarball already attached with the same bytes
- plugin-qualify-sync: import QualificationStore, which the stored-plugin
  count constructs
- store: the spawned commands get the installed contract directory unless
  one is named
- test-setup: the tests' contract directory is the installed one, whole,
  with the named overlays
- ci, publish: the suite runs in a fedora:45 container with the channel,
  where plugin-hostd 0.21 is served
- release: plugin-qualify 0.21.1 (the v0.21.0 release fixed forward)
- packaging: 0.21.1 declares the -contract package 0.21.0 stopped building
- packaging: the store floor is plugin-db-qualification 2026112401
- ci: the container jobs mark the checkout safe, so git reads it
- packaging/ci-only.txt: the OpenMixer packages only CI jobs install
- plugin-qualify 0.21.2: the npm publish job marks its checkout safe for git
- measurement: the sweep reader lands cost and memory (format 1.7)
- .githooks/commit-msg is the shared stub, byte for byte
- ci.yml: a pull request into devel may take its packages from the staging
  channel
- qualification domain: judged by its words, never by its info.version
- domains and descriptors: no floor on a domain, and no requires in a
  scanned descriptor
- packaging: no version on the organisation's own packages
- release: a merge to devel publishes the real package to staging
- release: a devel merge that built nothing skips the install checks
- release.yml: the installed job judges each kind's skipped build on its own
- domains: every domain is at 0.1.0, its vocabulary own version, never the
  package one
- contract: the contract directory has no schema-major level
- release: a devel push's install check reads the staging channel its build
  was staged to
- The package bundles the channel's omx-contract, not the registry's, as the
  wave builds it
- build.sh packs before it links the packaged omx-contract
- release-matrix: the deb target is arm64 alone, as plugin-hostd's debs are
  (#196)
- resource hints: a plugin's declared hints are compared with what the run
  measured, per hint, and recorded beside the verdicts
- release: plugin-qualify 0.21.3 (0.21.2 to 0.21.3), a patch
- release: plugin-qualify 0.22.0 (0.21.2 to 0.22.0), a minor
- descriptors: a scanned CLAP switch is a toggle, by omx-contract's kind
  rule
- changelog: 0.22.0 names the CLAP switch written as a toggle (#208)
- ci: a pull request into devel in a wave reads that wave's devel channel
  above staging
- ci: a dispatch off main in a wave reads that wave's devel channel too, as
  it reads staging
- plugin-qualify-sync --queue lists what a run would measure and why; a
  record the writer refuses is skipped and named
- release: plugin-qualify 0.22.1 (0.22.0 to 0.22.1), a patch
- tests: the qualification and probe domains started again at 0.1.0, so
  x-since and the floors read 0.1.x
- golden: the qualification words plugin-hostd added, unit provenances,
  unmeasuredReason and remove
- hosting codes: read omx-clap's own dimensions from omx-clap-hosting-
  codes.js, and refuse a module with no table
- isolated and pool steps: accept the plugin after its first add, as plugin-
  hostd 0.22 bypasses one with no verdict
- ci: the container tests install make, which make link-packaged runs
- ci: a package dry run dispatched off main in a wave builds against that
  wave's devel channel
- isolated step: remove the instance before the host is killed, so the
  private server stops at once
- release: the install and qualify jobs read the wave's devel channel on a
  push to devel
- ci, publish, release: a job reading a wave's devel channel reads its base
  wave too
- timing proofs: a miss on a loaded node skips the test as not measured, and
  loaded is R-103's
- sync: no pin file and no pin_set: plugin-hostd reads every pin and verdict
  from the store
- spool: the quick check's verdict goes into the store; the groupable codes
  are read from the qualification domain
- spool: a check that crashed, hit its memory limit or timed out is the
  store's figure-less refusal of its files
- debian: python3-lilv is a plain Depends, no bookworm conditional
- docs: Debian is trixie only
- release: plugin-qualify 0.23.0 (0.22.1 to 0.23.0), a minor: no pin file,
  plugin-hostd reads every pin from the store
- release-matrix: the full matrix, rpm x86_64 and aarch64, deb arm64 and
  amd64
- ci, release: the dry run passes staging and the wave's channel-level to
  release.yml
- test: every package.json command is a command of both packages, and the
  spool runs as a user service (#221)
- packaging: plugin-qualify-spool is a command and a user service of both
  packages (#221)

* Sat Nov 28 2026 Pau Aliagas <linuxnow@gmail.com> - 0.23.0-1
- sync: no pin file and no pin_set: plugin-hostd reads every pin and verdict
  from the store
- spool: the quick check's verdict goes into the store; the groupable codes
  are read from the qualification domain
- spool: a check that crashed, hit its memory limit or timed out is the
  store's figure-less refusal of its files
- debian: python3-lilv is a plain Depends; Debian is trixie only

* Fri Nov 27 2026 Pau Aliagas <linuxnow@gmail.com> - 0.22.1-1
- plugin-qualify-sync --queue lists what a run would measure and why; a
  record the writer refuses is skipped and named (#207)

* Fri Nov 27 2026 Pau Aliagas <linuxnow@gmail.com> - 0.22.0-1
- Resource hints: a plugin's declared hints compared with what the run
  measured, per hint, in the record (#198).
- A scanned CLAP parameter that is stepped, no enumeration, from 0 to 1 is
  written as a toggle, by omx-contract's kind rule, so omx-panel draws the
  switch a plugin's panel declares (#208).

* Thu Nov 26 2026 Pau Aliagas <linuxnow@gmail.com> - 0.21.3-1
- Published by the devel release of the full matrix (every Fedora release
  and architecture, every Debian cell), with every change merged to devel
  since 0.21.2.

* Tue Nov 24 2026 Pau Aliagas <linuxnow@gmail.com> - 0.21.2-1
- The npm publish job marks its container checkout safe for git, so the suite it
  runs before publishing reads the tree (0.21.1 reached no npm registry).

* Tue Nov 24 2026 Pau Aliagas <linuxnow@gmail.com> - 0.21.1-1
- every shipped script is executable, so lintian passes the DEB (0.21.0's arm64
  DEB was refused on tools/gen-dsp-rates.mjs)
- plugin-qualify-sync imports QualificationStore, which its stored-plugin count
  constructs; the store's commands are handed the installed contract directory
- the release's Fedora install check names omx-clap-libs as the owner of the
  hosting codes, and a rerun keeps a tarball already attached with the same bytes
- the suite of ci.yml and publish.yml runs in a fedora:45 container with the
  channel, which serves plugin-hostd 0.21

* Sun Nov 22 2026 Pau Aliagas <linuxnow@gmail.com> - 0.21.0-1
- Sorting pass: V5, V6, V8, V9, V18, V19, V24 and V25.

* Fri Nov 20 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.7-1
- the qualification domain 1.4.0 holds the words of the record store, the 14 kinds
  of an adapter code, the memory-bound outcome and the adapter hosts; the adapter
  codes and the memory-bound outcome are read from it (#113, #115, #136)
- reasons and usage errors are codes, every language filled by the router (#145)
- the qualification record holds the package its binary came from (#124)
- the audio thread decides: plugin-qualify's own threads are conditional and
  groupable (#119)
- entry points decide "run, not imported" with omx-contract's isMain (#134)
- packages are built for Fedora 45, RPM for x86_64 only (#121)
- the release install job takes its cells and runners from check-matrix (#117, #131)
- floors: omx-contract rises to 3.20.2 (#139); plugin-hostd rises to 0.20.8, the
  published fix of 0.20.7's protocol ceiling; no ceilings

* Wed Nov 18 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.6-1
- the qualification domain ships in the new plugin-qualify-contract package and is
  read at run time (#105, #109)
- ajv now ships in the package; the installed program failed to start since #105 (#109)
- dependencies state floors only, no upper bound (#109)
- the sync fills plugin-db's store, in plugin-db's grammar (#73, #77)
- schema addresses in the descriptor writers and their field fixtures name
  https://openmixer.org/schema/omx-contract/v3/ (#108)

* Sat Nov 14 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.5-1
- built and run against the 3.18.0 pass's releases: omx-contract >= 3.18.0 and < 4;
  omx-clap-host, omx-clap-core and omx-clap-lv2 >= 0.32.5 and < 0.33; plugin-hostd
  >= 0.20.7 and < 0.21; plugin-hostd-protocol >= 0.5.9 and < 0.6; omx-dsp >= 0.32.1
  and < 0.33; plugin-db >= 0.4.4 and < 0.5 (D30); make deps fetches those tags
- here: the facts of this machine for a plugin-db query, --json by plugin-db's keys
  (#56, #59)
- lv2-measure sends an integer port integers and a toggled port 0 or 1; the LV2
  fixture set is 28 with a stepped port (#29, #62)
- ZamVerb: its integer room port is no longer swept as a float, so it no longer
  reloads its impulse response for every value; 30 lifecycles at 192 kHz in
  512-frame blocks take 55 s instead of 272 s, inside the wall clock (#62)
- a pass that hits the memory bound or crashes ends on its own and later passes are
  still measured; Surge XT no longer loses its document (#61)
- the organisation's name is Open-Mixer, the project's OpenMixer (#63)
- contract files keep the $schema the floor's reader reads
- CI builds against the channel, never the staging channel, guarded (D25, #64, #65);
  a release dispatch can catch a served version up (#58)

* Fri Nov 13 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.4-1
- built and run against the inner layers' latest releases: omx-clap-host, omx-clap-core
  and omx-clap-lv2 >= 0.32.3 and < 0.33 (0.20.3 stopped below 0.32 and could not be
  installed beside omx-clap-host 0.32), plugin-hostd >= 0.20.5, plugin-db >= 0.4.1 and
  plugin-hostd-protocol >= 0.5.7, each below the next minor; make deps fetches the two
  headers from those tags
- compare and pin verdicts are codes with catalogs; language packs (#22)
- a Python reader of a record's figures (#37)
- refused plugins: the sets are run again with the child's stderr kept, and a refused
  row's stderr reads back from its record (#6)
- a staged run publishes to the staging channel
- the CLAP floor of the build is 1.2.10, as in the Debian packaging (#30, #44)
- describe, the scan that builds a plugin's descriptor from a format's field dump, is
  taken in from plugin-hostd, in C; the native build takes libcjson >= 1.7.15 and < 2
  for it (#31)
- the pin and put-judged calls go into plugin-db's store (#38)
- test: pin-refresh's live arm has an LV2 directory of its own (#50, #52)

* Wed Nov 11 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.3-1
- the directories the sync scans are the ones plugin-hostd --search-path prints
  for hostd_conf, a new setting (plugin-hostd's own settings file by default);
  lv2_path, lv2_extra, clap_path and clap_extra are refused in qualify.conf and
  as flags, with a pointer to plugin-hostd's settings file; a list plugin-hostd
  takes from its environment or default is said to possibly differ from the running
  daemon's (#9)
- the path unit's drop-in holds the folders plugin-hostd --search-path prints
- built and run against the inner layers' latest releases: plugin-hostd >= 0.20.3
  (its --search-path), omx-clap-host, omx-clap-core and omx-clap-lv2 >= 0.31.2,
  each below the next minor
- the manual page, the overview and the CLAP host the qualifier presents name
  Open-Mixer/plugin-qualify and OpenMixer, not FreeMixer

* Tue Nov 10 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.2-1
- built and run against the inner layers' latest releases: plugin-hostd >= 0.20.2,
  omx-clap-host, omx-clap-core and omx-clap-lv2 >= 0.31.2, plugin-hostd-protocol
  >= 0.5.3, plugin-db >= 0.3.1, each below the next minor
- make deps fetches the protocol header from plugin-hostd-protocol v0.5.3 and
  pin.h from plugin-db v0.3.1, the packages' floors

* Mon Nov 09 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.1-1
- record sets per cell: the sync takes only a set measured at the cell it runs
  at, and plugin-qualify-records-package writes one package per cell (#317)
- the isolated step also runs for a verdict with a conditional reason beside
  the memory gap (#319)
- records carry plugin-db's judged layer: the latency line, the rules and the
  hosting epoch
- records say what was measured: not-attempted cells, the pins of a cost pass,
  the host class and the voices (#316)
- built against omx-contract >= 3.12.0 and < 4

* Mon Nov 09 2026 Pau Aliagas <linuxnow@gmail.com> - 0.20.0-1
- built and run against the wave's releases: plugin-hostd >= 0.20.0 and < 0.21,
  omx-clap-host, omx-clap-core and omx-clap-lv2 >= 0.31.0 and < 0.32,
  plugin-hostd-protocol >= 0.5.1 and < 0.6, plugin-db >= 0.3.0 and < 0.4,
  omx-dsp >= 0.32.0 and < 0.33, omx-contract >= 3.11.0 and < 4, CLAP >= 1.2.7
  and < 2

* Sat Nov 07 2026 Pau Aliagas <linuxnow@gmail.com> - 0.19.4-1
- A probe run's child stderr is kept beside its record, as
  <stem>.<offer>.stderr.<sha256 first 12>.log, the hash the probe copy's logs
  cites; the probe copy cites every cell's stderr, not only the first cell's.
  A plugin the sync no longer finds loses its stderr files with its record.
* Fri Nov 06 2026 Pau Aliagas <linuxnow@gmail.com> - 0.19.1-1
- Floors and ceilings follow the wave: plugin-db >= 0.2.0 and < 0.3, plugin-hostd-protocol
  >= 0.4.0 and < 0.5, plugin-hostd < 0.20, omx-clap-core and omx-clap-host < 0.31
* Wed Nov 04 2026 Pau Aliagas <linuxnow@gmail.com> - 0.19.0-1
- plugin-qualify compare: every plugin under omx-clap-host, plugin-hostd, mod-host
  and jalv with the same checks on one private JACK server, one row per plugin
  per host; --publish needs mod-host and jalv installed (#292)
- A plugin whose call changed a callee-saved register is conditional, isolated
  only (#283)
- A host with no JACK client is no evidence about the plugin; lilv is required
  and loaded by its soname (#286)
- The sync: a memory gap alone takes the isolated step (#287); a distributed
  record is judged again, and one that never took latency is measured (#289)
- mod-host is suggested, not recommended (#291)
- A port's unit is the word omx-contract's units sheet gives it
- The shared FreeMixer/.github checks (#288); the package installs its licence and
  a short README and no other markdown
- The pin header comes from plugin-db, the protocol header from
  plugin-hostd-protocol (#299)
- Every tool spells its JSON string literals through omx-contract's one writer,
  so 0x7f is escaped the same everywhere (#296)
- The live memory test reads which limit the runner applies, and CI cannot skip
  it (#297)
- The CLAP thread pool is granted by measuring it: a plugin that offers
  clap.thread-pool is first watched on real helper threads under the
  interposer, then run alone with the pool off and on, and its pin gets
  pool=cores when the pool is safe and faster, pool=off when it is not;
  --pool-only runs the step a record owes
- A CLAP plugin under a directory with a space in its name is pinned: its uri is
  one quoted word of the pin line
- Floors and ceilings: plugin-db >= 0.1.0 and < 0.2, plugin-hostd-protocol
  >= 0.3.0 and < 0.4, omx-contract >= 3.9.1 and < 4, omx-clap-core and
  omx-clap-host < 0.30, plugin-hostd < 0.19, omx-dsp < 0.31

* Sun Nov 01 2026 Pau Aliagas <linuxnow@gmail.com> - 0.18.5-1
- Each rate is measured on an instance of its own. Reactivating one instance at
  another rate crashed LSP's probes; the CLAP crashes rerun on a Raspberry Pi 5
  went from 56 to 1.
- A record says how the probe ended and its load, and the sync prints its counts
  per plugin.
- A private JACK server stops on its TERM. A TERM to the shell's process group
  left jackd running, so every stop ended in a KILL that left the server's row in
  JACK's registry. Once the eight rows were taken, every adapter run failed. The
  rows of our own dead servers are freed before a start.
- lv2_measure connects every port before it activates a plugin, as every host
  does. Plugins that read a port in activate (swh's IIR filters) no longer crash
  it.
- lv2_measure names Qt's offscreen platform when there is no display, so a Qt
  plugin instantiates instead of aborting (samplv1, drumkv1).

* Sat Oct 31 2026 Pau Aliagas <linuxnow@gmail.com> - 0.18.4-1
- The isolated step no longer refuses instruments as silent: its notes start after
  the MIDI links are made, and each third of the window adds one more, held. A
  silent refusal says how many MIDI inputs were linked.
- A silent refusal from the tool before this is run again by the next
  --isolated-only. One that heard the notes is not.
- The held note test plays 30 keys from 36, each held, read from before the first,
  in the adapter pass and the isolated step, so a drum kit that maps only some
  keys is not read as silent. A silent-under-note from one key is run again by
  --adapter-only.

* Sat Oct 31 2026 Pau Aliagas <linuxnow@gmail.com> - 0.18.3-1
- The isolated step runs for every plugin of a pass: a private jackd is now
  reaped when it ends, so the next plugin's server can start. On a Raspberry
  Pi 5 only the first of 152 steps had run.
- A step that could not run is run again by the next --isolated-only and
  replaced in the record.
- plugin-qualify-sync.service gives the plugins a HOME, /var/lib/omx/qualify-home.
  Without one Surge XT is silent under jalv and the LV2 adapter and its CLAP
  answers -503, and a sync from the unit judged it by that.

* Sat Oct 31 2026 Pau Aliagas <linuxnow@gmail.com> - 0.18.2-1
- An lv2:InstrumentPlugin is played one held note in its run under the LV2
  adapter, its output read at its JACK ports by jack_peak: a silent one
  reads unknown, omx-clap-host.silent-under-note, not qualified and not
  refused (#266).
- An LV2 file named by a percent-encoded IRI gets a pin, so Surge XT,
  Pianoteq 9 and six others can have a record; this needs plugin-hostd
  0.15.4 (#267, plugin-hostd#239).
- Each cost figure prints the scheduling policy it was timed under (#214).
- verdict=isolated means the plugin was seen running alone: a plugin rated
  conditional, or one that crashed or hung in the probe, takes an isolated
  step in the same pass, on a private JACK server under a plugin-hostd of
  its own, with a sine through it for 3 seconds. Every record carries the
  steps that judged it, and a new record missing a step is refused (#249).
- A record from before the steps keeps its word and owes the step, listed in
  qualify-owed.json; --isolated-only runs only that step (#249).

* Sat Oct 31 2026 Pau Aliagas <linuxnow@gmail.com> - 0.18.1-1
- --rejudge derives every record's verdicts, tiers and pin word again from the figures it holds, under this version's rules, measuring nothing: an RT violation is conditional and isolated, and the record says when the figures were measured and by which runner. An LV2 record with no adapter run reads unknown and owes that run, listed in qualify-owed.json. A second run changes nothing.
- --memory-only takes only the footprint of each plugin at 48000/128 and 48000/256, through the probe runner under the usual limits, and merges it into its record, leaving every other figure as it was. A leak needs a soak and is reported as not measured.
- An LV2 plugin's run under the adapter also decides its verdict on the Raspberry Pi boards.
- --adapter-only runs each LV2 plugin only under omx-clap-host's LV2 adapter, at 48000/128 and 48000/256 on private JACK servers, and merges the block with the host versions into its record, leaving every other figure as it was. A crash or a timeout is a recorded outcome; a pass cut short resumes. --rejudge then clears the list of owed runs and gives those records their real verdicts.
- An RT-unsafe plugin is offered on the isolated tier: tiers.offeredOn holds isolated for a conditional verdict, with runsAlone on the tier.

* Fri Oct 30 2026 Pau Aliagas <linuxnow@gmail.com> - 0.18.0-1
- Qualification measures and judges memory: the footprint of an instance, its growth over a soak and a hard limit, read against each host's budget as hosting.memory.* verdicts (#114). Needs plugin-hostd 0.15.3 and omx-clap-core 0.25.1.
- An allocation, lock or syscall while an instrument is played rates conditional, isolated in the pin like the same violation in the run; it is no longer refused. A process error under notes is still unsuitable (#196).
- The hosting codes are omx-clap-core's, regenerated from 0.25.1 (#146).

* Fri Oct 30 2026 Pau Aliagas <linuxnow@gmail.com> - 0.17.5-1
- Every sync starts by bringing each pin's files up to the ones plugin-hostd --pin-files names, measuring nothing; --refresh-pins does only that, and the package upgrade runs it. A pin written before 0.17.3 no longer leaves an LV2 with presets refused with -509 until it is qualified again (#239).

* Fri Oct 30 2026 Pau Aliagas <linuxnow@gmail.com> - 0.17.4-1
- A package transaction no longer runs a qualification sweep when systemd is not running (an image build took 95 minutes in it): the trigger leaves qualify-pending in /var/lib/omx and the next plugin-qualify-sync run scans and clears it; PLUGIN_QUALIFY_SYNC_INLINE=1 keeps the inline run (#237).

* Thu Oct 29 2026 Pau Aliagas <linuxnow@gmail.com> - 0.17.3-1
- The sync takes a pin's files from plugin-hostd --pin-files, preset files included (#228); records carry the LV2 adapter's admission (#223) and the latency object on every cell (#201); the mod-host probe uses the device's LV2_PATH (#224); the sync takes a lock (#222); published descriptors are readable by the console (#221). Needs plugin-hostd 0.15.0.

* Thu Oct 29 2026 Pau Aliagas <linuxnow@gmail.com> - 0.17.2-1
- The sync writes CLAP descriptors one plugin per run with its own timeout, keys CLAP targets by file, and removes the records of a plugin's other bytes (#218, #219).

* Thu Oct 29 2026 Pau Aliagas <linuxnow@gmail.com> - 0.17.1-1
- The Debian release build installs python3 for the changelog step; no code change.
* Thu Oct 29 2026 Pau Aliagas <linuxnow@gmail.com> - 0.17.0-1
- The distributed records layer: the sync reads the records a device ships before it measures, and takes a plugin
  only on a binary checksum match; plugin-qualify-records-package builds the Debian package of a device's
  qualification records (#195).
- The measurement grid covers every declared host rate and quantum, for LV2 as for CLAP, with the runs merged into
  one probe output and a bounded memory: a run past the bound is probe.oom (#193).
- A record cell without latency figures says why, by the contract's reason code (#201).
- The commit-message check is named for what it checks.
* Wed Oct 28 2026 Pau Aliagas <linuxnow@gmail.com> - 0.16.1-1
- The sync service names the interpreter first in ExecStart: executed as a script it stayed in systemd's own
  SELinux domain on Fedora, with no executable memory for V8 and no /tmp, and died at start (#188).
* Wed Oct 28 2026 Pau Aliagas <linuxnow@gmail.com> - 0.16.0-1
- A package transaction in a plugin folder scans once: debian triggers and rpm file triggers on the standard
  LV2 and CLAP folders (#169).
- The path unit names the standard folders; the settings file adds the rest (#170).
- The sync service carries its own limits (#171).
- A plugin that is gone leaves no record, descriptor or pin behind (#172).
- python3-lilv is a dependency of the deb on every suite that carries it (#175).
- tools/install-roundtrip.sh runs the after-install scan on a clean image (#173).
- The schema-floor refusal code and the id-hash prefix for descriptors.py are declared (#179, first step of
  #142).
- CI: the commit-message check is the ai-trace-check action (#156).

* Tue Oct 27 2026 Pau Aliagas <linuxnow@gmail.com> - 0.15.1-1
- The scan golden is omx-clap-host 0.23.0's: its rows carry remote_controls (the plugin's remote-control
  pages, [] for a plugin with none), and a test asserts the pages fake.clap's passthrough plugin declares.
  The live-scan test failed against 0.23.0 on the stale golden, which stopped the npm publish of 0.15.0.
- Floors: omx-clap-host >= 0.23.0, omx-clap-core >= 0.23.0.
* Tue Oct 27 2026 Pau Aliagas <linuxnow@gmail.com> - 0.15.0-1
- plugin-qualify-sync (new): qualifies every installed CLAP and LV2 plugin once, and again when
  its files change, as a systemd service started after boot and when a plugin is installed;
  it writes the pin file and the qualification records, and a plugin that crashes or
  hangs is recorded as such. tools/mod-host-admit.mjs ships with its dist (#154).
- An LV2 record carries the latency and the cost measured at the run's rate, and names the
  figures a run could not take, so an LV2 plugin can be live (#163).
- plugin-qualify adjust --history: the second verdict is decided from plugin-hostd's running
  history, demoting or promoting on cost alone and never lifting a refusal, and --pins
  writes it (#158).
- mod-host admission sends add and remove only, with no activate (#159); mod-host and jalv
  verdicts are measured by running the plugin, and the record holds the console's two
  tiers (#152).
- --all covers the LV2 bundles on the LV2 path as it covers CLAP; a bundle is a directory
  holding manifest.ttl (#66, #152).
- The --no-host-sweep flag, which nothing read, is removed.
- Floors: omx-contract >= 3.4.0.
* Sat Oct 24 2026 Pau Aliagas <linuxnow@gmail.com> - 0.14.1-1
- descriptors.py reads its scan argument intermixed with the options: on
  Python 3.11 and 3.12.3 (Debian bookworm, Ubuntu noble) `clap --descriptor-dir
  DIR -` was refused as an unrecognized argument, which also failed the 0.14.0
  npm publish (#144).
* Sat Oct 24 2026 Pau Aliagas <linuxnow@gmail.com> - 0.14.0-1
- The scanners write a scanned descriptor per plugin into descriptor_dir
  ($XDG_STATE_HOME/omx/descriptors), named <id>@<version>-<sha256 first 12>.json,
  validated against omx-contract's descriptor schema and written atomically;
  clap-qualify --json also prints the binary hash, port types, note dialects and
  the latency extension (#140). The package requires python3-jsonschema.
- Audit of plugin-qualify against omx-clap-core's compat tables, with
  audit-overlap.sh and its CI self-test (#124).
* Thu Oct 22 2026 Pau Aliagas <linuxnow@gmail.com> - 0.13.1-1
- HOSTING_CODE is build-time data (src/hosting-codes.generated.ts, written by
  tools/gen-hosting-codes.mjs from omx-clap-core's tables): no browser-reachable
  module imports a node: module, so a browser bundle of the public subpaths
  builds again (#134)

* Wed Oct 21 2026 Pau Aliagas <linuxnow@gmail.com> - 0.13.0-1
- The hosting codes are read from omx-clap-core's installed TypeScript
  module instead of omx-contract (the contract split moved
  data/hosting/*.json there): HOSTING_CODE is omx-clap-core's tables now,
  found at pkg-config --variable=tsdir omx-clap, the fetched checkout,
  or /usr/share/omx-clap/ts (OMX_CLAP_CORE_TSDIR overrides)
- Two writes stop, as omx-clap-core 0.13.0 did: a topology past the
  auxiliary limit is hosting.topology.too-many-ports instead of the retired
  extra-inputs-fed-silence, and a CLAP's feature list is no longer judged
  (the "not an audio effect" refusal is dropped)
- omx-clap-host is now a hard dependency (the TypeScript module above is
  read at import), not merely recommended. Floors: omx-contract >= 3.0.0,
  omx-clap-lv2 >= 0.13.0
* Tue Oct 20 2026 Pau Aliagas <linuxnow@gmail.com> - 0.12.0-1
- The cost of an instrument is measured with notes held, at every rate (the
  voices are part of the figure).
- lv2_measure plays an LV2 instrument through its MIDI input, so an instrument
  is measured sounding, not silent.
- The full classifier reads the note sweep, and an instrument's latency comes
  from a note instead of from an impulse it never sounds on.
* Sun Oct 18 2026 Pau Aliagas <linuxnow@gmail.com> - 0.11.0-1
- The default rates and quanta of a qualification now come from omx-contract
  instead of a copy kept here
- A worker interface whose work or work_response is NULL is refused, and the
  refusal is reported as hosting.worker.nonconforming
- The LV2 measurer resolves a relative LV2_PATH entry before lilv reads it
- CI installs the LV2 scanner and two LV2 plugin packages, so the scanner
  tests run instead of being skipped
- The LV2 measurer and the host probe take their dB readings from omx-dsp's
  omx_lin_to_db_d instead of a hand-written 20 * log10, and need omx-dsp
  0.21.0 or later to build. A NaN level in the host probe stays NaN and fails
  its claim instead of reading as silence
- Plugins are measured through the probe runner, CLAP and LV2 alike, and
  judged from its output. Each judgment is written as a qualification record
  beside a byte copy of the probe output it judged. plugin-qualify now
  requires plugin-hostd 0.4.0

* Fri Oct 16 2026 Pau Aliagas <linuxnow@gmail.com> - 0.10.1-1
- The npm package can be published again. The publish workflow now installs
  plugin-hostd the way the CI workflow does, from one shared action, so the
  package that failed to publish with 0.10.0 goes out with this release
- A check refuses private citations in the repository, and the text that
  held some now states the facts instead

* Fri Oct 16 2026 Pau Aliagas <linuxnow@gmail.com> - 0.10.0-1
- The latency check reads a plugin's delay where its impulse response
  really arrives, the first frame at or above 1/1000 of the peak, instead of
  the first sample above silence. A plugin whose fractional delay leaks a
  tiny value one frame early (a pitch shifter, for instance) was refused by
  one frame although it declared its true latency; an LV2 or CLAP plugin
  that declares a delay is now measured correctly
- plugin-qualify now installs lv2_host_probe beside the measurer. It loads
  an LV2 plugin through lilv and drives it as a host does, so a console that
  exports a plugin can test it with the installed tool. The setting
  OMX_LV2_HOST_PROBE names it, and it exits 2 when the plugin is not in the
  bundle
- The repository no longer carries the old copy of the measurer kept for
  openmixer, nor the test that compared against it

* Thu Oct 15 2026 Pau Aliagas <linuxnow@gmail.com> - 0.9.0-1
- The LV2 measurer takes its host features and options from the shared LV2
  feature provider in omx-clap-core, so a plugin that asks for options,
  bounded block length or a worker is measured with the same features the
  console's host gives it.
- --all now walks the CLAP search path as well as the LV2 path. An unreadable
  CLAP directory is a named scan refusal, and LV2 bundles on the path are
  reported instead of skipped.
- --pins writes one pin and its verdict per qualified plugin in the pin_set
  line plugin-hostd reads from its pin_file.
- Dependencies are floors only (omx-clap-lv2 >= 0.8.0, omx-dsp >= 0.18.0,
  omx-contract), with no ceiling.

* Tue Oct 13 2026 Pau Aliagas <linuxnow@gmail.com> - 0.8.0-1
- With no setting, the native tools are looked for in the checkout's own
  native/build first, then where the package installs them, so make -C native
  in a checkout is never shadowed by an older installed prober.
- A prober or the measurer and the interposer it runs under come from one
  place, the first that holds either; a place holding only one of them is
  refused instead of pairing it with the other from elsewhere.

* Tue Oct 13 2026 Pau Aliagas <linuxnow@gmail.com> - 0.7.0-1
- clap-qualify pins a symlinked .clap under the name it was handed, the name
  the console adds and plugin-hostd checks, with the target's bytes.
- A CLAP plugin with more parameters than the host accepts (2048,
  omx-clap-core's cap) reads unpinnable instead of getting a pin the host
  refuses at add.
- A parameter layout that cannot be read says why: a get_info failure, or
  memory running out while reading or hashing the layout.

* Tue Oct 13 2026 Pau Aliagas <linuxnow@gmail.com> - 0.6.0-1
- The package carries the LV2 measurer taken in from openmixer, lv2_measure,
  in /usr/libexec/plugin-qualify beside the CLAP prober. It prints what
  openmixer's copy prints, the plugin's integrity pin included, plus what
  its host now does.
- The measuring host is faithful: it runs a plugin's worker between blocks,
  sends patch:Set to patch:writable parameters, bounds the soak's control
  sweep (OMX_SWEEP_DB, OMX_SWEEP_RATIO), keeps a plugin's stdout out of its
  record, and says what it did in a "host" object.
- benchmark.py runs the plugin's worker between blocks instead of dropping
  its jobs; the cost record carries the worker's counts.
- extractJsonRecord, soakTimeoutSeconds and the soak sweep declarations are
  exported.
- A soak failure measured at the console's rate rates the plugin unsuitable
  at that rate (hosting.stability.soak-failed-at-rate). A rate the supervisor
  cut short reads timedOut, never died.
- The cost gate refuses a reading missing a field it judges
  (hosting.cost.fields-missing); COST_FIELDS, coreFraction and
  classifierCostFromDocument are exported.
- lv2-measure.mjs measures the hosting dimensions (stability, rtSafety,
  features) through it, one process per plugin under the interposer;
  --plugins names the plugins without a scan.
- The command looks for the measurer by its setting (OMX_LV2_MEASURE), then
  where the package installs it, then in the checkout's native/build.

* Tue Oct 13 2026 Pau Aliagas <linuxnow@gmail.com> - 0.5.1-1
- The package carries the CLAP prober and its interposer, in
  /usr/libexec/plugin-qualify, so an installed plugin-qualify qualifies CLAP
  plugins and prints their integrity pin with nothing set. The package is now
  built per architecture.
- The command looks for the prober by its setting, then where the package
  installs it, then in the checkout's native/build.
- omx-clap-host, which brings omx-clap-scan, is recommended.

* Mon Oct 12 2026 Pau Aliagas <linuxnow@gmail.com> - 0.5.0-1
- The CLAP prober and the measurement interchange (v1.3) carry each plugin's
  integrity pin: the SHA-256 of the files the host loads and the omx-layout/1
  fingerprint, computed through plugin-hostd 0.1.4's pin.h.
* Mon Oct 12 2026 Pau Aliagas <linuxnow@gmail.com> - 0.4.1-1
- The npm release builds the native tools before it tests, so this version
  reaches npm; 0.4.0 carries the same code and was never published there.

* Mon Oct 12 2026 Pau Aliagas <linuxnow@gmail.com> - 0.4.0-1
- Each refusal the CLAP host core can answer with now carries a one-line
  description (CLAP_CORE_REFUSAL_DESCRIPTIONS), so a console can show what a
  refused plugin did wrong in plain words.

* Mon Oct 12 2026 Pau Aliagas <linuxnow@gmail.com> - 0.3.0-1
- plugin-qualify now checks CLAP plugins directly. It loads each .clap file
  without a display, runs it at every sample rate and sweeps every parameter
  while watching for anything unsafe on the audio thread, then writes a
  verdict for that exact binary and console. A plugin that has changed since
  it was checked is never trusted on the old verdict.
- The verdict follows the extensions the chosen host profile really offers:
  asking for a profile with no CLAP support now reads as unknown instead of
  borrowing the OpenMixer console's answer.
- The CLAP scan keeps parameter value names, the plugin's modules and its
  remote-control pages, so a console can show named choices and the plugin's
  own control pages.

* Sun Oct 11 2026 Pau Aliagas <linuxnow@gmail.com> - 0.2.1-1
- The GitHub release carries the npm tarball openmixer-plugin-qualify-0.2.1.tgz,
  dist/ built in.

* Sun Oct 11 2026 Pau Aliagas <linuxnow@gmail.com> - 0.2.0-1
- New hosting code `hosting.output.non-finite`: the refusal the
  libomx-clap CLAP host gives a plugin whose output goes non-finite.
- `CLAP_CORE_REFUSALS` lists the refusals libomx-clap returns from
  open, activate and the timed open, each by the hosting code it answers
  with.
- `ScalingNoteCode` types the words `latency.scalingNote` may carry, and a
  test keeps `benchmark.py`'s scaling notes equal to the declared list.
- The CLAP host extensions list is documented as the mirror of the header
  libomx-clap's host object offers.

* Thu Oct 08 2026 Pau Aliagas <linuxnow@gmail.com> - 0.1.1-1
- plugin-qualify installs from the FreeMixer package channel: `dnf install
  plugin-qualify` on Fedora, `apt install plugin-qualify` on Debian bookworm
  and trixie (Raspberry Pi OS included).
- The npm package is now `@openmixer/plugin-qualify`, published to npm with
  provenance. The `@freemixer/plugin-qualify` name was never published;
  install the new one with `npm install @openmixer/plugin-qualify`.
- The package no longer carries Python bytecode caches.

* Wed Oct 07 2026 Pau Aliagas <linuxnow@gmail.com> - 0.1.0-1
- First release as a package of its own.
- The scan, the offline latency and cost measurement and the mod-host hosting
  sweep.
- The fail-closed hosting verdict, judged against a host profile
  (`openmixer-console`, `jalv`, `mod-host`, or your own file).
- The `lv2-plugin-measurements` document and its reader, and the
  `plugin-qualify` command.
- The package builds itself when installed from git and ships its fixtures.
