// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { acquireSpoolLock, lockPathOf } from "./spool-lock.js";

const dirs: string[] = [];
const spool = (): string => { const d = mkdtempSync(join(tmpdir(), "spool-lock-")); dirs.push(d); return join(d, "plugin-hostd", "qualify"); };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("one runner per spool (#241)", () => {
  it("a second runner is refused while the first is alive, and names it", () => {
    const s = spool();
    const a = acquireSpoolLock(s, 111, () => true);
    expect(a.held).toBe(true);
    const b = acquireSpoolLock(s, 222, () => true);
    expect(b).toEqual({ held: false, holder: 111 });
    expect(readFileSync(lockPathOf(s), "utf8")).toBe("111\n");
  });

  it("the lock of a dead holder is taken over", () => {
    const s = spool();
    acquireSpoolLock(s, 111, () => true);
    const b = acquireSpoolLock(s, 222, () => false);
    expect(b.held).toBe(true);
    expect(readFileSync(lockPathOf(s), "utf8")).toBe("222\n");
  });

  it("an unreadable lock is taken over", () => {
    const s = spool();
    acquireSpoolLock(s, 111, () => true);
    writeFileSync(lockPathOf(s), "junk");
    expect(acquireSpoolLock(s, 222, () => true).held).toBe(true);
  });

  it("release frees the lock for the next runner, and releases only its own", () => {
    const s = spool();
    const a = acquireSpoolLock(s, 111, () => true);
    if (!a.held) throw new Error("expected held");
    writeFileSync(lockPathOf(s), "333\n");
    a.release();
    expect(existsSync(lockPathOf(s))).toBe(true);
    writeFileSync(lockPathOf(s), "111\n");
    a.release();
    expect(existsSync(lockPathOf(s))).toBe(false);
    expect(acquireSpoolLock(s, 222, () => true).held).toBe(true);
  });

  it("the real liveness check: this test process is not a spool runner, so its lock is taken over", () => {
    const s = spool();
    acquireSpoolLock(s, process.pid);
    expect(acquireSpoolLock(s, 222).held).toBe(true);
  });
});
