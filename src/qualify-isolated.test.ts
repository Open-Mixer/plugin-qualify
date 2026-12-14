// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * THE ISOLATED STEP (plugin-qualification#249). `verdict=isolated` means the plugin was seen running alone, each record shows the
 * steps that judged it, a record missing a step its outcome calls for is refused, and a completion adds only that step.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import type { QualificationRecord } from "./qualification-record.js";
import {
  ISOLATED_CODE,
  ISOLATED_RESULT,
  RUN_STEP,
  baseSteps,
  completeIsolated,
  judgeIsolatedRun,
  missingSteps,
  owesIsolated,
  pinAfterStep,
  pinFromRecord,
  provenAlone,
  spawnedIsolatedRunner,
  stepsCalledFor,
  SLOW_LOAD_RESULT,
  timedOutEveryCell,
  type IsolatedRunFacts,
} from "./qualify-isolated.js";
import { hostdSearchEnv, isolatedPass, type SyncContext, type SyncState } from "./qualify-sync.js";
import { QualificationStore, type ShadowKey } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";

/** A store that holds records which are not whole (the writer's refusals are off), each under a key of its own: its offer is its name. */
function holding() {
  const store = new QualificationStore("user", { run: fakeStore({ validate: false }).run });
  const put = (name: string, r: QualificationRecord): ShadowKey => {
    const key: ShadowKey = { sha256: r.binary?.sha256 ?? "0".repeat(64), format: r.plugin.format, uri: r.plugin.id, offer: name, hostClass: "x86-64" };
    store.put(key, r);
    return key;
  };
  return { store, put };
}

const scratch = mkdtempSync(join(tmpdir(), "qualify-isolated-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CELL = { rate: 48000, quantum: 128 };
const WELL: IsolatedRunFacts = { started: true, added: true, alive: true, workers: 1, instancesInWorker: 1, latencyFrames: 128, cpuPercent: 12.5, xruns: 0, finite: true, silent: false, midiInputsLinked: 1 };
const pin = { uri: "urn:p", integrity: {}, verdict: "isolated" as const };

function record(over: { rating?: string; outcome?: string; run?: QualificationRecord["run"] } = {}): QualificationRecord {
  return {
    plugin: { format: "lv2", id: "urn:p" },
    verdicts: [{ host: "omx-clap-host", measured: true, rating: over.rating ?? "conditional", qualified: false, hosting: "isolated", arm: "run", reasons: [] }],
    cost: [{ host: "omx-clap-host", rate: 48000, quantum: 128, reasons: [] }],
    measurements: { grid: [{ rtSafety: {} }] },
    rejudged: { figures: { runId: "run-from-the-figures" } },
    probe: { file: "p.probe.json", outcome: over.outcome ?? "probe.ok" },
    ...(over.run === undefined ? {} : { run: over.run }),
  } as unknown as QualificationRecord;
}

describe("the decision table", () => {
  it("a plugin added, alive, alone and sounding is isolated, with the figures", () => {
    expect(judgeIsolatedRun(WELL)).toEqual({ step: "isolated", result: "isolated", figures: { latencyFrames: 128, cpuPercent: 12.5, xruns: 0, midiInputsLinked: 1 } });
  });

  it.each([
    ["never added", { ...WELL, added: false }, ISOLATED_CODE.notAdded],
    ["crashed in the window", { ...WELL, alive: false }, ISOLATED_CODE.crashed],
    ["no worker", { ...WELL, workers: 0 }, ISOLATED_CODE.noWorker],
    ["a second worker", { ...WELL, workers: 2 }, ISOLATED_CODE.notAlone],
    ["sharing its worker", { ...WELL, instancesInWorker: 2 }, ISOLATED_CODE.notAlone],
    ["silent output", { ...WELL, silent: true }, ISOLATED_CODE.silent],
    ["non-finite output", { ...WELL, finite: false }, ISOLATED_CODE.nonFinite],
    ["output nobody read", { started: true, added: true, alive: true, workers: 1, instancesInWorker: 1 }, ISOLATED_CODE.nonFinite],
  ] as const)("%s is refused, with the reason", (_name, facts, code) => {
    const step = judgeIsolatedRun(facts);
    expect(step.result).toBe(ISOLATED_RESULT.refused);
    expect(step.code).toBe(code);
  });

  it("silent says whether a note was linked", () => {
    expect(judgeIsolatedRun({ ...WELL, silent: true }).detail).toBe("notes held on 1 MIDI input and a sine at its audio inputs");
    expect(judgeIsolatedRun({ ...WELL, silent: true, midiInputsLinked: 0 }).detail).toBe("no note input to link: a sine played at its audio inputs");
  });

  it("a machine that could not run it decides nothing about the plugin", () => {
    const step = judgeIsolatedRun({ started: false, problem: "no jackd" });
    expect(step.result).toBe(ISOLATED_RESULT.notRun);
    expect(step.detail).toBe("no jackd");
  });

  it("the pin's word follows the step, and a step not run leaves no word", () => {
    expect(pinAfterStep({ uri: "u", integrity: {} }, judgeIsolatedRun(WELL))?.verdict).toBe("isolated");
    expect(pinAfterStep(pin, judgeIsolatedRun({ ...WELL, silent: true }))?.verdict).toBe("refused");
    expect(pinAfterStep(pin, judgeIsolatedRun({ started: false }))).toEqual({ uri: "urn:p", integrity: {} });
  });
});

describe("the steps a record's outcome calls for", () => {
  it("an RT-unsafe rating and a probe that crashed or hung take the isolated step; a suitable plugin does not", () => {
    expect(owesIsolated(record())).toBe(true);
    expect(owesIsolated(record({ rating: "unknown", outcome: "probe.crashed" }))).toBe(true);
    expect(owesIsolated(record({ rating: "unknown", outcome: "probe.timeout" }))).toBe(true);
    expect(owesIsolated(record({ rating: "suitable" }))).toBe(false);
    expect(stepsCalledFor(record({ rating: "suitable" }))).toEqual(["scan", "describe", "probe", "rt-safety"]);
  });

  it("sabotage: each step dropped from a whole run is named as missing, and the whole run lacks none", () => {
    const whole = [...baseSteps(record()), judgeIsolatedRun(WELL)];
    expect(missingSteps(record({ run: { id: "r", steps: whole } }))).toEqual([]);
    for (const dropped of Object.values(RUN_STEP)) {
      if (dropped === RUN_STEP.slowLoad) continue; // called for by a record of every cell timed out only, below
      const run = { id: "r", steps: whole.filter((s) => s.step !== dropped) };
      expect(missingSteps(record({ run }))).toEqual([dropped]);
    }
    // a record of every cell timed out is called for the slow-load step too (2026-12-02), and lacks it until a judge of today measures it
    expect(timedOutEveryCell(record())).toBe(false);
    const hung: QualificationRecord = { ...record({ rating: "unknown", outcome: "probe.timeout" }), measurements: { grid: [{ rate: 48000, quantum: 128, outcome: "probe.timeout" }] } } as unknown as QualificationRecord;
    expect(timedOutEveryCell(hung)).toBe(true);
    const hungWhole = [...baseSteps(hung), judgeIsolatedRun(WELL), { step: RUN_STEP.slowLoad, result: SLOW_LOAD_RESULT.timedOut }];
    expect(missingSteps({ ...hung, run: { id: "r", steps: hungWhole } })).toEqual([]);
    expect(missingSteps({ ...hung, run: { id: "r", steps: hungWhole.filter((s) => s.step !== RUN_STEP.slowLoad) } })).toEqual([RUN_STEP.slowLoad]);
  });

  it("a record from before the steps lacks none: it owes a completion, not a new measurement", () => {
    expect(missingSteps(record())).toEqual([]);
  });

  it("only a step that saw it alone proves it: an old record's word does not, nor a refusal, nor a step not run", () => {
    expect(provenAlone(record())).toBe(false);
    const after = (facts: IsolatedRunFacts) => record({ run: { id: "r", steps: [...baseSteps(record()), judgeIsolatedRun(facts)] } });
    expect(provenAlone(after(WELL))).toBe(true);
    expect(provenAlone(after({ ...WELL, silent: true }))).toBe(false);
    expect(provenAlone(after({ started: false }))).toBe(false);
  });
});

/** The environment the sync gives a step for a .clap it scanned: the plugin's directory is the daemon's clap_path, as the
 * sync's clap_path is (hostdSearchEnv); plugin-hostd from 0.20.1 refuses a first use outside its search path (-508). */
const onItsClapPath = (uri: string): NodeJS.ProcessEnv => ({
  ...process.env,
  ...hostdSearchEnv({ lv2Dirs: [], clapDirs: [dirname(uri.slice("clap:".length).split("#")[0]!)] }),
});

describe("the step itself, on a private server", () => {
  const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "build", "fixtures", "rt-safe.clap");
  const ID = "org.freemixer.plugin-qualify.fixture.rt-safe";
  const SYNTH = join(dirname(FIXTURE), "synth.clap");
  const SYNTH_ID = "org.freemixer.plugin-qualify.fixture.synth";
  const installed = (tool: string): boolean => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;
  const ready = existsSync(FIXTURE) && installed("jackd") && installed("plugin-hostd");

  it("the fixture gain runs alone and sounds: isolated, with the figures of its window", (ctx) => {
    if (!ready) {
      if (process.env["CI"] !== undefined) throw new Error("jackd, plugin-hostd or native/build is missing: CI installs them");
      ctx.skip("needs jackd, plugin-hostd and native/build");
    }
    const facts = spawnedIsolatedRunner()(`clap:${FIXTURE}#${ID}`, CELL, onItsClapPath(`clap:${FIXTURE}#${ID}`));
    const step = judgeIsolatedRun(facts);
    expect(step.result, JSON.stringify(facts)).toBe(ISOLATED_RESULT.isolated);
    expect(facts.xruns).toBeGreaterThanOrEqual(0);
    expect(facts.cpuPercent).toBeGreaterThanOrEqual(0);
  });

  it("an instrument, silent until it hears a note, gets the note and sounds: isolated", (ctx) => {
    if (!ready) {
      if (process.env["CI"] !== undefined) throw new Error("jackd, plugin-hostd or native/build is missing: CI installs them");
      ctx.skip("needs jackd, plugin-hostd and native/build");
    }
    const facts = spawnedIsolatedRunner()(`clap:${SYNTH}#${SYNTH_ID}`, CELL, onItsClapPath(`clap:${SYNTH}#${SYNTH_ID}`));
    const step = judgeIsolatedRun(facts);
    expect(step.result, JSON.stringify(facts)).toBe(ISOLATED_RESULT.isolated);
    expect(facts.midiInputsLinked, JSON.stringify(facts)).toBeGreaterThan(0);
  });

  it("a drum kit, which answers only some keys with a short hit, is heard: isolated", (ctx) => {
    if (!ready) {
      if (process.env["CI"] !== undefined) throw new Error("jackd, plugin-hostd or native/build is missing: CI installs them");
      ctx.skip("needs jackd, plugin-hostd and native/build");
    }
    const facts = spawnedIsolatedRunner()(`clap:${join(dirname(FIXTURE), "synth-drum.clap")}#${SYNTH_ID}-drum`, CELL, onItsClapPath(`clap:${join(dirname(FIXTURE), "synth-drum.clap")}#${SYNTH_ID}-drum`));
    expect(judgeIsolatedRun(facts).result, JSON.stringify(facts)).toBe(ISOLATED_RESULT.isolated);
  });

  it("a pass runs the step plugin after plugin: the server of the last one leaves its name free", (ctx) => {
    if (!ready) {
      if (process.env["CI"] !== undefined) throw new Error("jackd, plugin-hostd or native/build is missing: CI installs them");
      ctx.skip("needs jackd, plugin-hostd and native/build");
    }
    const runner = spawnedIsolatedRunner();
    for (const run of ["first", "second", "third"]) {
      const facts = runner(`clap:${FIXTURE}#${ID}`, CELL, onItsClapPath(`clap:${FIXTURE}#${ID}`));
      expect(judgeIsolatedRun(facts).result, `${run}: ${JSON.stringify(facts)}`).toBe(ISOLATED_RESULT.isolated);
    }
  });
});

describe("the completion of a record already judged", () => {
  it("adds the step and keeps the run's id; the rest of the record is untouched", () => {
    const steps = baseSteps(record());
    const before = record({ run: { id: "run-1", steps } });
    const { store, put } = holding();
    const key = put("keep", before);
    const done = completeIsolated(store, key, before, "urn:p", CELL, () => WELL, {});
    const after = store.record(key)!;
    expect(after.run?.id).toBe("run-1");
    expect(after.run?.steps).toEqual([...steps, done?.step]);
    expect({ ...after, run: undefined }).toEqual(JSON.parse(JSON.stringify({ ...before, run: undefined })));
  });

  it("a record with no run takes the id its re-judge names", () => {
    const { store, put } = holding();
    expect(completeIsolated(store, put("old", record()), record(), "urn:p", CELL, () => WELL, {})?.record.run?.id).toBe("run-from-the-figures");
  });

  it("runs nothing when the record owes nothing, or has the step already", () => {
    let ran = 0;
    const runner = () => {
      ran++;
      return WELL;
    };
    const { store, put } = holding();
    const suitable = record({ rating: "suitable" });
    expect(completeIsolated(store, put("s", suitable), suitable, "urn:p", CELL, runner, {})).toBeUndefined();
    const done = record({ run: { id: "r", steps: [...baseSteps(record()), judgeIsolatedRun(WELL)] } });
    expect(completeIsolated(store, put("d", done), done, "urn:p", CELL, runner, {})).toBeUndefined();
    expect(ran).toBe(0);
  });

  it("a step that could not run is tried again and replaced; one that ran is not", () => {
    const { store, put } = holding();
    const notRun = judgeIsolatedRun({ started: false, problem: "no server" });
    const before = record({ run: { id: "r", steps: [...baseSteps(record()), notRun] } });
    const key = put("again", before);
    const done = completeIsolated(store, key, before, "urn:p", CELL, () => WELL, {});
    expect(done?.step.result).toBe(ISOLATED_RESULT.isolated);
    expect(store.record(key)!.run?.steps.filter((s) => s.step === "isolated")).toEqual([done?.step]);
    // silence from the tool that played its note before the link says nothing; silence that heard the notes does
    const { midiInputsLinked: _linked, ...beforeTheLink } = WELL;
    const unheard = judgeIsolatedRun({ ...beforeTheLink, silent: true });
    const old = record({ run: { id: "r", steps: [...baseSteps(record()), unheard] } });
    expect(completeIsolated(store, put("unheard", old), old, "urn:p", CELL, () => WELL, {})?.step.result).toBe(ISOLATED_RESULT.isolated);
    const heard = record({ run: { id: "r", steps: [...baseSteps(record()), judgeIsolatedRun({ ...WELL, silent: true })] } });
    expect(completeIsolated(store, put("heard", heard), heard, "urn:p", CELL, () => WELL, {})).toBeUndefined();
    const refused = judgeIsolatedRun({ started: true, added: false });
    const seen = record({ run: { id: "r", steps: [...baseSteps(record()), refused] } });
    expect(completeIsolated(store, put("seen", seen), seen, "urn:p", CELL, () => WELL, {})).toBeUndefined();
  });

  it("the pass moves each pin with its step, counts them, and a second pass runs only the step that could not run", () => {
    const { store, put } = holding();
    const keys = ["a", "b", "c"].map((n) => put(n, record()));
    const facts: Record<string, IsolatedRunFacts> = { "urn:a": WELL, "urn:b": { ...WELL, silent: true }, "urn:c": { started: false, problem: "no jackd" } };
    const ctx = { settings: { hostProfile: { id: "omx-clap-host" }, lv2Dirs: [], clapDirs: [] }, store, env: {}, log: () => {}, isolatedRunner: (uri: string) => facts[uri]! } as unknown as SyncContext;
    const state = {
      entries: { k: { plugins: ["a", "b", "c"].map((n, i) => ({ uri: `urn:${n}`, outcome: "qualified", record: keys[i], pin: { uri: `urn:${n}`, integrity: {}, verdict: "isolated" } })) } },
    } as unknown as SyncState;
    const first = isolatedPass(ctx, state);
    expect(first).toMatchObject({ isolated: 1, refused: 1, notRun: 1 });
    const [a, b, c] = first.state.entries["k"]!.plugins;
    expect([a?.outcome, a?.pin?.verdict]).toEqual(["qualified", "isolated"]);
    expect([b?.outcome, b?.pin?.verdict, b?.code]).toEqual(["refused", "refused", ISOLATED_CODE.silent]);
    expect([c?.outcome, c?.pin?.verdict]).toEqual(["unmeasured", undefined]);
    const second = isolatedPass(ctx, first.state);
    expect(second).toMatchObject({ isolated: 0, refused: 0, notRun: 1 });
  });
});

describe("a memory gap and nothing else (the Pi, 2026-11-02: 38 plugins qualified with no pin)", () => {
  const gap = (reasons: { rating: string; code: string }[], rating = "unknown") =>
    ({ host: "openmixer-console", measured: true, rating, qualified: false, hosting: "isolated", arm: "declaration", reasons }) as unknown as QualificationRecord["verdicts"][number];
  const clean = { rating: "suitable", code: "hosting.rt-safety.clean-under-sweep" };
  const memory = { rating: "unknown", code: "hosting.memory.unmeasured" };
  const withVerdict = (v: QualificationRecord["verdicts"][number]) => ({ ...record({ rating: "suitable" }), verdicts: [v] }) as QualificationRecord;

  it("a verdict unknown for memory alone owes the isolated step; any other gap beside it does not", () => {
    expect(owesIsolated(withVerdict(gap([clean, memory])))).toBe(true);
    expect(owesIsolated(withVerdict(gap([clean, memory, { rating: "unknown", code: "hosting.rt-safety.unmeasured" }])))).toBe(false);
    expect(owesIsolated(withVerdict(gap([clean, { rating: "unsuitable", code: "hosting.memory.above-ceiling" }], "unsuitable")))).toBe(false);
    expect(owesIsolated(withVerdict(gap([clean])))).toBe(false);
    // a conditional reason beside the gap is one the step answers, as a conditional verdict's is (#319)
    expect(owesIsolated(withVerdict(gap([clean, memory, { rating: "conditional", code: "hosting.rt-safety.violations-in-run" }])))).toBe(true);
    expect(owesIsolated(withVerdict(gap([{ rating: "conditional", code: "hosting.rt-safety.violations-in-run" }])))).toBe(false);
  });

  it("the pass gives the pin back from the record: the files hostd names, hashed, and the word the step earned", () => {
    const dir = mkdtempSync(join(scratch, "repin-"));
    writeFileSync(join(dir, "a.so"), "so");
    writeFileSync(join(dir, "b.ttl"), "ttl");
    const bytes = { files: [{ path: "b.ttl", sha256: "b".repeat(64) }, { path: "a.so", sha256: "a".repeat(64) }], layout: { scheme: "omx-layout/1", sha256: "c".repeat(64) } };
    const rec = (result: string) => ({ ...withVerdict(gap([clean, memory])), binary: { path: "a.so", ...bytes }, run: { id: "r", steps: [...baseSteps(record()), { step: "isolated", result }] } });
    const { store, put } = holding();
    const keys = ["ok", "no"].map((n) => put(n, rec(n === "ok" ? "isolated" : "refused") as unknown as QualificationRecord));
    const ctx = {
      settings: { hostProfile: { id: "omx-clap-host" }, lv2Dirs: [], clapDirs: [] },
      store,
      env: {},
      log: () => {},
      isolatedRunner: () => { throw new Error("nothing is run again"); },
      pinFilesRun: () => ({ status: 0, stdout: `root ${dir}\nfile a.so\nfile b.ttl\n`, stderr: "" }),
    } as unknown as SyncContext;
    const state = { entries: { k: { root: dir, plugins: ["ok", "no"].map((n, i) => ({ uri: `urn:${n}`, outcome: "qualified", code: "x", record: keys[i] })) } } } as unknown as SyncState;
    const r = isolatedPass(ctx, state);
    expect(r.repinned).toBe(2);
    const [ok, no] = r.state.entries["k"]!.plugins;
    expect([ok?.outcome, ok?.pin?.verdict, ok?.pin?.integrity.files?.map((f) => f.path)]).toEqual(["qualified", "isolated", ["a.so", "b.ttl"]]);
    expect(ok?.pin?.integrity.files?.[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ok?.pin?.integrity.layout).toEqual(bytes.layout);
    expect([no?.outcome, no?.pin?.verdict]).toEqual(["refused", "refused"]);
    // a pin the state already holds is left as it is
    expect(isolatedPass(ctx, r.state).repinned).toBe(0);
  });

  it("a plugin the state holds no pin for, whose step is still owed, is pinned once the step has run (plugin-qualification#316)", () => {
    const dir = mkdtempSync(join(scratch, "owed-"));
    writeFileSync(join(dir, "a.so"), "so");
    const bytes = { files: [{ path: "a.so", sha256: "a".repeat(64) }], layout: { scheme: "omx-layout/1", sha256: "c".repeat(64) } };
    const owed = { ...withVerdict(gap([clean, memory])), binary: { path: "a.so", ...bytes }, run: { id: "r", steps: baseSteps(record()) } };
    const { store, put } = holding();
    const keys = ["ok", "no", "off"].map((n) => put(n, { ...owed, plugin: { ...owed.plugin, id: `urn:${n}` } } as unknown as QualificationRecord));
    const facts: Record<string, IsolatedRunFacts> = { "urn:ok": WELL, "urn:no": { ...WELL, silent: true }, "urn:off": { started: false, problem: "no jackd" } };
    const ctx = {
      settings: { hostProfile: { id: "omx-clap-host" }, lv2Dirs: [], clapDirs: [] },
      store,
      env: {},
      log: () => {},
      isolatedRunner: (uri: string) => facts[uri]!,
      pinFilesRun: () => ({ status: 0, stdout: `root ${dir}\nfile a.so\n`, stderr: "" }),
    } as unknown as SyncContext;
    const state = { entries: { k: { root: dir, plugins: ["ok", "no", "off"].map((n, i) => ({ uri: `urn:${n}`, outcome: "unmeasured", record: keys[i] })) } } } as unknown as SyncState;
    const [ok, no, off] = isolatedPass(ctx, state).state.entries["k"]!.plugins;
    expect([ok?.outcome, ok?.pin?.verdict, ok?.pin?.integrity.files?.map((f) => f.path)]).toEqual(["qualified", "isolated", ["a.so"]]);
    expect([no?.outcome, no?.pin?.verdict]).toEqual(["refused", "refused"]);
    // a step that could not run decided nothing: no word to pin, and the next pass tries it again
    expect([off?.outcome, off?.pin]).toEqual(["unmeasured", undefined]);
  });
});

describe("two plugins owing the step in one run, whichever comes first (#319)", () => {
  // the records a Raspberry Pi 5 wrote at 48000/256 (plugin-qualify): drumkv1 and samplv1, both silent under notes
  // for omx-clap-host, samplv1's run also seeing an RT violation; drumkv1 got the step and samplv1 did not
  const PI = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "records-rpi5");
  const STEMS = ["http___drumkv1.sourceforge.net_lv2@0.2-7d179bdcf9e5.default", "http___samplv1.sourceforge.net_lv2@0.2-c9cd8fb3102f.default"];
  /** The record as the sweep wrote it before any isolated step. */
  const before = (stem: string): QualificationRecord => {
    const r = JSON.parse(readFileSync(join(PI, `${stem}.qualification.json`), "utf8")) as QualificationRecord;
    return { ...r, run: { ...r.run!, steps: r.run!.steps.filter((s) => s.step !== RUN_STEP.isolated) } };
  };

  it("both records owe the step", () => {
    expect(STEMS.map((s) => owesIsolated(before(s)))).toEqual([true, true]);
  });

  it.each([
    ["drumkv1 first", STEMS],
    ["samplv1 first", [...STEMS].reverse()],
  ])("%s: the pass runs the step for both and both end qualified, pinned isolated", (_order, stems) => {
    const { store, put } = holding();
    const keys = stems.map((s) => put(s, before(s)));
    const ran: string[] = [];
    const ctx = { store, settings: { hostProfile: { id: "omx-clap-host" }, lv2Dirs: [], clapDirs: [] }, env: {}, log: () => {}, isolatedRunner: (uri: string) => (ran.push(uri), WELL) } as unknown as SyncContext;
    const state = {
      entries: { k: { plugins: stems.map((s, i) => ({ uri: before(s).plugin.id, outcome: "unmeasured", code: "omx-clap-host.silent-under-note", pin: { uri: before(s).plugin.id, integrity: {} }, record: keys[i] })) } },
    } as unknown as SyncState;
    const done = isolatedPass(ctx, state);
    expect(ran).toEqual(stems.map((s) => before(s).plugin.id));
    expect(done).toMatchObject({ isolated: 2, refused: 0, notRun: 0 });
    expect(done.state.entries["k"]!.plugins.map((p) => [p.outcome, p.pin?.verdict])).toEqual([["qualified", "isolated"], ["qualified", "isolated"]]);
  });
});

describe("pinFromRecord — the pin a record gives back", () => {
  const bytes = { files: [{ path: "b.ttl", sha256: "b".repeat(64) }, { path: "a.so", sha256: "a".repeat(64) }], layout: { scheme: "omx-layout/1", sha256: "c".repeat(64) } };
  const withStep = (result: string): QualificationRecord =>
    ({ ...record(), binary: { path: "a.so", ...bytes }, run: { id: "r", steps: [{ step: "isolated", result }] } }) as unknown as QualificationRecord;

  it("keys the pin by the installed file, sorts its files by path and carries the word the step earned", () => {
    const pinned = pinFromRecord(withStep("isolated"), "/b/amp.lv2");
    expect(pinned).toEqual({ uri: "urn:p", integrity: { files: [bytes.files[1], bytes.files[0]], layout: bytes.layout }, verdict: "isolated" });
    expect(pinFromRecord(withStep("refused"), "/b/amp.lv2")?.verdict).toBe("refused");
  });

  it("gives nothing when no step decided, or the record holds no whole pin", () => {
    expect(pinFromRecord(withStep("not-run"), "/b")).toBeUndefined();
    expect(pinFromRecord(record(), "/b")).toBeUndefined();
    expect(pinFromRecord({ ...withStep("isolated"), binary: { path: "a.so", files: [] } } as unknown as QualificationRecord, "/b")).toBeUndefined();
  });
});
