#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * `plugin-qualify-sync`, the entry point. Every decision is in `src/qualify-sync.ts`; this file reads argv and the
 * settings file, runs one sync, prints its summary line and exits. The exit is 0 whenever the run went through,
 * whatever the plugins' verdicts: a refused plugin is a result, not a failure of the service. A record the store's writer
 * refused is skipped and named, the run goes on, and the exit is 1. `--queue` lists what a run would measure, and why.
 */
import "../dist/qualification-cli-start.js";
import { readFileSync } from "node:fs";

import { QualificationStore, SYNC_CONF, localeOf, parseSyncArgs, parseSyncConf, notOfferedLines, pluginCounts, pluginCountsLine, queueText, requalifyQueue, resolveSyncSettings, runSync, summaryLine, syncHelpText, textOf } from "../dist/index.js";

const log = (line) => process.stderr.write(`plugin-qualify-sync: ${line}\n`);

const parsed = parseSyncArgs(process.argv.slice(2));
if (!parsed.ok) {
  log(parsed.error);
  process.stderr.write(`\n${syncHelpText()}`);
  process.exit(2);
}
if (parsed.args.help) {
  process.stdout.write(syncHelpText());
  process.exit(0);
}
const confPath = parsed.args.config ?? SYNC_CONF;
let confText = "";
try {
  confText = readFileSync(confPath, "utf8");
} catch (e) {
  // the defaults hold without a settings file; a named one that cannot be read is an error
  if (parsed.args.config !== undefined || e.code !== "ENOENT") {
    log(`cannot read ${confPath}: ${e.message}`);
    process.exit(2);
  }
}
const conf = parseSyncConf(confText, confPath);
if (!conf.ok) {
  log(conf.error);
  process.exit(2);
}
const resolved = resolveSyncSettings(conf.values, parsed.args, process.env);
if (!resolved.ok) {
  log(resolved.error);
  process.exit(2);
}
for (const w of resolved.warnings) log(textOf(w, localeOf(process.env)));
const s = resolved.settings;
if (parsed.args.queue) {
  // the re-qualify queue (#204): what a run would measure here and why; nothing is measured or written
  try {
    const q = requalifyQueue(s);
    process.stdout.write(queueText(q.queued));
    log(`queue: ${String(q.queued.length)} of ${String(q.installed)} installed plugins to measure for the class ${s.hostClass ?? "(none)"} at ${s.grid.kind === "cells" ? s.grid.cells.map((c) => `${String(c.rate)}/${String(c.quantum)}`).join(",") : s.grid.kind}`);
    process.exit(0);
  } catch (e) {
    log(`the queue could not be read: ${e.message}`);
    process.exit(2);
  }
}
const grid = s.grid.kind === "cells" ? s.grid.cells.map((c) => `${String(c.rate)}/${String(c.quantum)}`).join(",") : s.grid.kind;
log(
  `CLAP ${s.clapDirs.join(":")}; LV2 ${s.lv2Dirs.join(":")}; host ${s.hostProfile.id}; grid ${grid}` +
    `${s.cellsPerPluginBudget > 0 ? ` (first ${String(s.cellsPerPluginBudget)} cells)` : ""}; ${String(s.budgetS)} s a run; ` +
    `memory ${s.memory === undefined ? "unbounded" : `${String(s.memory.bytes)} bytes`}`,
);
try {
  const summary = await runSync(s, { ...(parsed.args.plugin === undefined ? {} : { plugin: parsed.args.plugin, underLoad: parsed.args.underLoad }), force: parsed.args.force, wait: !parsed.args.noWait, refreshOnly: parsed.args.refreshPins, rejudge: parsed.args.rejudge, memoryOnly: parsed.args.memoryOnly, adapterOnly: parsed.args.adapterOnly, isolatedOnly: parsed.args.isolatedOnly, poolOnly: parsed.args.poolOnly, store: { system: parsed.args.system }, log });
  if (summary !== undefined) {
    process.stdout.write(`${summaryLine(summary)}\n`);
    // the records counted per plugin over its offers: a CLAP plugin has a record per offer
    const countedStore = new QualificationStore(s.system ? "system" : "user");
    process.stdout.write(`${pluginCountsLine(pluginCounts(countedStore))}\n`);
    // everything not taken is named, with its reason: each plugin none of whose records is offered, by reason
    for (const line of notOfferedLines(countedStore)) process.stdout.write(`${line}\n`);
    // every plugin left unmeasured by one reason of the machine: the run failed, and the unit says so (#192)
    if (summary.machineFailure !== undefined) process.exit(1);
    // --plugin with a target no plugin on the search path is: the ask could not run
    if (summary.pluginAbsent !== undefined) process.exit(2);
    // a record the store's writer refused: skipped and named, every other stored and pinned (#205)
    if (summary.refusedRecords !== undefined) {
      log(`refused by the store's writer: ${summary.refusedRecords.join(", ")}`);
      process.exit(1);
    }
  }
} catch (e) {
  log(`the run stopped: ${e.message}`);
  process.exit(2);
}
