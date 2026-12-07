// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * One runner per spool (#241). The package ships the spool runner as a user unit (the default) and as a system unit
 * (plugin-qualify-spool-system.service, for a host whose audio runs as a system service); both run as the spool's
 * user and name the same spool directory, so the second to start would answer the same requests as the first. systemd
 * cannot conflict a user manager's unit with a system manager's, so the runner holds the spool itself: a lock file
 * beside the spool names the process that serves it, and a runner that finds a live holder does not run.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

/** The exit status of a runner refused by a live holder; both units list it in SuccessExitStatus, so it is not a failure and not restarted. */
export const SPOOL_HELD_EXIT = 75;

export type SpoolLock = { readonly held: true; readonly release: () => void } | { readonly held: false; readonly holder: number };

/** The lock file of a spool directory: a sibling, so it is never read as a request. */
export function lockPathOf(spoolDir: string): string {
  return join(dirname(spoolDir), "qualify.lock");
}

/** True when `pid` is a running plugin-qualify-spool (a reused pid of another program is not a holder). */
export function isRunner(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("plugin-qualify-spool");
  } catch {
    return process.platform !== "linux";
  }
}

/** Take the lock of `spoolDir` for `pid`, or name the live process that holds it; a lock whose holder is gone is taken over. */
export function acquireSpoolLock(spoolDir: string, pid: number = process.pid, alive: (p: number) => boolean = isRunner): SpoolLock {
  const path = lockPathOf(spoolDir);
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o644);
      try { writeSync(fd, `${pid}\n`); } finally { closeSync(fd); }
      return { held: true, release: () => { try { if (Number(readFileSync(path, "utf8")) === pid) unlinkSync(path); } catch { /* gone */ } } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const holder = Number.parseInt((() => { try { return readFileSync(path, "utf8"); } catch { return ""; } })(), 10);
    if (Number.isInteger(holder) && holder !== pid && alive(holder)) return { held: false, holder };
    try { unlinkSync(path); } catch { /* taken over by another */ }
  }
  return { held: false, holder: 0 };
}
