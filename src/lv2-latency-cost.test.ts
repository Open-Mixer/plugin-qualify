// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * An LV2 plugin's record carries the latency and the cost a CLAP plugin's does (plugin-qualification#163): the measurer
 * (`native/lv2-measure.c`) is run on fixture plugins whose delay is known by construction, and its line is read through
 * the probe output, the judge and the record, down to `measurements.grid[]`, where zynthian-ui reads
 * `latency.measuredFrames`. On CI a missing build is a failure; elsewhere the live tests skip, saying how to build.
 * Its cost comparisons are timing proofs (timing-proof.support.ts): a miss on a loaded node skips the test, not measured.
 *
 * verify: timing-proof
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { JALV_PROFILE, OPENMIXER_CONSOLE_PROFILE } from "./host-profiles.js";
import { unmeasuredTerm } from "./measurement/vocabulary.js";
import { judgeProbeOutput } from "./probe-judge.js";
import { readProbeOutput } from "./probe-output.js";
import { probeOutputOfLv2Line, type Lv2MeasureLine } from "./probe-output-fixtures.js";
import { unmeasuredFigures, writeQualification } from "./qualification-record.js";
import { timing } from "./timing-proof.support.js";

const BUILD = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "build");
const MEASURE = join(BUILD, "lv2_measure");
const INTERPOSER = join(BUILD, "rt_interpose.so");
const LV2_FIXTURES = join(BUILD, "fixtures", "lv2");
const LATENCY = (kind: string): string => `urn:plugin-qualify:fixture:lv2-latency-${kind}`;
const GAIN = "urn:plugin-qualify:fixture:lv2-rt-safe";
const SYNTH = "urn:plugin-qualify:fixture:lv2-synth";
const SYNTH_ATTACK = "urn:plugin-qualify:fixture:lv2-synth-attack";
const SYNTH_DELAY = "urn:plugin-qualify:fixture:lv2-synth-delay";
const SYNTH_LATE = "urn:plugin-qualify:fixture:lv2-synth-late";
const SYNTH_DECAY = "urn:plugin-qualify:fixture:lv2-synth-decay";
const SYNTH_DRUM = "urn:plugin-qualify:fixture:lv2-synth-drum";
const SYNTH_INPUT = "urn:plugin-qualify:fixture:lv2-synth-input";
const SYNTH_THRU = "urn:plugin-qualify:fixture:lv2-synth-thru";
const SYNTH_SWEEP = "urn:plugin-qualify:fixture:lv2-synth-sweep";
const BUILT = [
  MEASURE,
  INTERPOSER,
  join(LV2_FIXTURES, "latency.lv2", "latency.so"),
  join(LV2_FIXTURES, "rt-safe.lv2", "gain.so"),
  join(LV2_FIXTURES, "synth.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-attack.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-delay.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-late.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-drum.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-input.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-thru.lv2", "synth.so"),
  join(LV2_FIXTURES, "synth-sweep.lv2", "synth.so"),
].every((p) => existsSync(p));

const scratch = mkdtempSync(join(tmpdir(), "lv2-latency-cost-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function live(name: string, body: () => void): void {
  it(name, (ctx) => {
    if (!BUILT) {
      if (process.env["CI"]) throw new Error("native/build is missing: CI builds it with make -C native deps all");
      ctx.skip("native/build is missing: make -C native deps all");
    }
    body();
  });
}

function measure(uri: string, rate: number, env: Record<string, string> = {}): Lv2MeasureLine {
  const r = spawnSync(MEASURE, [uri, String(rate), "512", "1", "1"], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"], LV2_PATH: LV2_FIXTURES, LD_PRELOAD: INTERPOSER, ...env },
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Lv2MeasureLine;
}

const latencyAt = (line: Lv2MeasureLine, rate: number): Record<string, unknown> => line["latency"][String(rate)];
const RATES = [44100, 48000, 88200, 96000, 176400, 192000];

describe("lv2-measure, live: the latency of fixtures whose delay is known", () => {
  live("a plugin that reports its latency: declared from the port, measured by the impulse, at every rate", () => {
    for (const rate of RATES) {
      // the fixture delays 10 ms and reports the same figure on its lv2:designation lv2:latency port
      const frames = Math.round(rate * 0.01);
      expect(latencyAt(measure(LATENCY("declared"), rate), rate), `${rate} Hz`).toEqual({ declaredFrames: frames, declaredFrom: "port", measuredFrames: frames });
    }
  });

  live("a plugin with no latency port is measured, never read as 0: declared 0 from none, measured by the impulse", () => {
    for (const rate of [44100, 96000]) {
      expect(latencyAt(measure(LATENCY("undeclared"), rate), rate)).toEqual({ declaredFrames: 0, declaredFrom: "none", measuredFrames: 883 });
    }
  });

  live("a plugin that reports the wrong figure (on the older lv2:reportsLatency port) is measured as it is: both are kept", () => {
    expect(latencyAt(measure(LATENCY("misdeclared"), 48000), 48000)).toEqual({ declaredFrames: 128, declaredFrom: "port", measuredFrames: 883 });
  });

  live("a plugin with no delay measures 0, which is a measurement", () => {
    expect(latencyAt(measure(GAIN, 48000), 48000)).toEqual({ declaredFrames: 0, declaredFrom: "none", measuredFrames: 0 });
  });

  live("an instrument is played a note: its onset is measured from the note", () => {
    for (const rate of [44100, 48000, 192000]) {
      // the fixture's sine starts at phase 0, so its first frame is silent and its second is the onset
      expect(latencyAt(measure(SYNTH, rate), rate)).toEqual({ declaredFrames: 0, declaredFrom: "none", measuredFrames: 1, from: "note" });
    }
  });

  live("an instrument's latency is its first sample above silence: a 50 ms linear attack is the patch's, never a delay", () => {
    for (const rate of [48000, 192000]) {
      // the attack ramps from the note on, so its first sample above silence comes within the sine's own first frames
      // (1 at 48 kHz, 2 at 192 kHz); read against the response's peak (the impulse's rule) the ramp reads 7 and 27
      const at = latencyAt(measure(SYNTH_ATTACK, rate), rate);
      expect(at).toMatchObject({ declaredFrames: 0, declaredFrom: "none", from: "note" });
      expect(at["measuredFrames"]).toBeLessThanOrEqual(2);
    }
  });

  live("an instrument with a real 64-frame processing delay measures 64, at every rate", () => {
    for (const rate of [44100, 48000, 192000]) {
      expect(latencyAt(measure(SYNTH_DELAY, rate), rate)).toEqual({ declaredFrames: 0, declaredFrom: "none", measuredFrames: 64, from: "note" });
    }
  });

  live("an instrument that ignores notes until it has built its sound is given the time: its note is heard, at every rate", () => {
    // the fixture drops every note for 300 ms after activate; the probe waits NOTE_SETTLE_S before it plays
    for (const rate of [48000, 192000]) {
      expect(latencyAt(measure(SYNTH_LATE, rate), rate)).toEqual({ declaredFrames: 0, declaredFrom: "none", measuredFrames: 1, from: "note" });
    }
  });

  live("a plugin whose output stays silent has no measured figure, and says why by a code of the unmeasured vocabulary", () => {
    const at = latencyAt(measure(LATENCY("mute"), 48000), 48000);
    expect(at).not.toHaveProperty("measuredFrames");
    expect(at["declaredFrames"]).toBe(0);
    expect(at["unmeasuredReason"]).toBe("silent-output");
    expect(unmeasuredTerm(at["unmeasuredReason"] as string)).toMatchObject({ code: "silent-output" });
    expect(String(at["unmeasuredDetail"]).length).toBeGreaterThan(0);
  });
});

describe("lv2-measure, live: the cost", () => {
  live("is nanoseconds per sample over the blocks after the warm-up, in the CLAP prober's shape", () => {
    const cost = measure(GAIN, 48000)["cost"];
    expect(cost).toMatchObject({ stimulus: "noise", blockFrames: 512, warmupBlocks: 64, percentile: 95 });
    const at = cost.perRate["48000"];
    expect(at.blocks).toBe(512);
    expect(at.nsPerSampleMedian).toBeGreaterThan(0);
    expect(at.nsPerSampleMin).toBeLessThanOrEqual(at.nsPerSampleMedian);
    expect(at.nsPerSampleMedian).toBeLessThanOrEqual(at.nsPerSampleP95);
    expect(at.nsPerSampleP95).toBeLessThanOrEqual(at.nsPerSampleMax);
  });

  live("an instrument with no probe count holds no note and is not timed, saying so", () => {
    const at = measure(SYNTH, 48000)["cost"].perRate["48000"];
    expect(at).not.toHaveProperty("nsPerSampleMedian");
    expect(at["unmeasuredReason"]).toBe("voices-unknown");
    expect(unmeasuredTerm(at["unmeasuredReason"])).toMatchObject({ code: "voices-unknown" });
  });

  live("an instrument that ignores notes until it has built its sound is timed playing them, not silent", () => {
    // the fixture drops notes for 300 ms after activate: held from the first block, they would never sound and the
    // block would be timed idle; after the settle it costs what the same instrument costs from the start
    const late = measure(SYNTH_LATE, 48000, { OMX_PROBE_NOTES: "16" })["cost"].perRate["48000"];
    const prompt = measure(SYNTH, 48000, { OMX_PROBE_NOTES: "16" })["cost"].perRate["48000"];
    expect(late).not.toHaveProperty("unmeasuredReason");
    timing("a late voice is timed sounding", () => expect(late.nsPerSampleMedian).toBeGreaterThan(prompt.nsPerSampleMedian * 0.5));
  });

  live("an instrument whose notes sounded and died away before the timed blocks is timed, not called silent", () => {
    // the drum fixture's hits last 20 ms: struck at the first block, they are over before the warm-up ends
    const at = measure(SYNTH_DRUM, 48000, { OMX_PROBE_NOTES: "16" })["cost"].perRate["48000"];
    expect(at).not.toHaveProperty("unmeasuredReason");
    expect(at.nsPerSampleMedian).toBeGreaterThan(0);
  });

  live("an instrument whose held notes never make a sound is not timed as playing: silent-output", () => {
    // one note held is A4, which the drum fixture maps to nothing (it plays keys 36 to 40)
    const at = measure(SYNTH_DRUM, 48000, { OMX_PROBE_NOTES: "1" })["cost"].perRate["48000"];
    expect(at).not.toHaveProperty("nsPerSampleMedian");
    expect(at["unmeasuredReason"]).toBe("silent-output");
    expect(unmeasuredTerm(at["unmeasuredReason"])).toMatchObject({ code: "silent-output" });
  });

  live("an instrument with an audio input is still played: its class says it is an instrument (Surge XT on the Pi)", () => {
    // the fixture is lv2:InstrumentPlugin with an audio input it never reads; taken for an effect it would get an
    // impulse (silent-output), hold no note and have no curve
    const line = measure(SYNTH_INPUT, 48000, { OMX_PROBE_NOTES: "16", OMX_PROBE_NOTES_CURVE: "1,8" });
    expect(latencyAt(line, 48000)).toMatchObject({ measuredFrames: 1, from: "note" });
    const at = line["cost"].perRate["48000"];
    expect(line["cost"]["stimulus"]).toBe("notes-held");
    expect(at["voices"]).toEqual({ held: 16, basis: "probe" });
    expect((at["voiceCurve"] as { held: number }[]).map((e) => e.held)).toEqual([1, 8]);
  });

  live("noise on an instrument's audio input never counts as its notes sounding (Surge XT on the Pi read idle as played)", () => {
    // the fixture plays no note and copies its input to its outputs: whatever the cost pass puts on that input comes out
    const at = measure(SYNTH_THRU, 48000, { OMX_PROBE_NOTES: "16" })["cost"].perRate["48000"];
    expect(at).not.toHaveProperty("nsPerSampleMedian");
    expect(at["unmeasuredReason"]).toBe("silent-output");
  });

  live("the curve is timed with every parameter at its default: a cost only a sweep causes stays out of it", () => {
    // the fixture burns a large load whenever its gain is moved off its default (1.0); at the default it costs what the plain
    // synth does. The main cost keeps the sweep (its own cell); the curve is what a played instrument costs
    const swept = measure(SYNTH_SWEEP, 48000, { OMX_PROBE_NOTES: "16", OMX_PROBE_NOTES_CURVE: "16" })["cost"].perRate["48000"];
    const plain = measure(SYNTH, 48000, { OMX_PROBE_NOTES: "16", OMX_PROBE_NOTES_CURVE: "16" })["cost"].perRate["48000"];
    const curve16 = (swept["voiceCurve"] as { nsPerSampleMedian: number }[])[0]!.nsPerSampleMedian;
    const plain16 = (plain["voiceCurve"] as { nsPerSampleMedian: number }[])[0]!.nsPerSampleMedian;
    timing("the LV2 curve is timed with every parameter at its default", () => {
      expect(swept.nsPerSampleMedian).toBeGreaterThan(plain.nsPerSampleMedian * 5);
      expect(curve16).toBeLessThan(plain16 * 2);
    });
  });

  live("an instrument is timed at each count of the curve: the cost grows with the notes up to its voices, then stops", () => {
    // the fixture has 32 voices and drops a note it has no voice for, as Surge XT at its limit of 16 does on the Pi
    // (openmixer.org/notes/instruments-on-a-pi-5: 32 notes cost what 16 do)
    const at = measure(SYNTH, 48000, { OMX_PROBE_NOTES: "16", OMX_PROBE_NOTES_CURVE: "1,8,32,48" })["cost"].perRate["48000"];
    const curve = at["voiceCurve"] as { held: number; nsPerSampleMedian: number; nsPerSampleP95: number }[];
    expect(curve.map((e) => e.held)).toEqual([1, 8, 32, 48]);
    const [one, eight, thirtyTwo, fortyEight] = curve.map((e) => e.nsPerSampleMedian) as [number, number, number, number];
    // ns per sample at each count: a timing proof (ruling 2026-11-11), a warning on a loaded node, a failure on a quiet one
    for (const e of curve) expect(e.nsPerSampleP95).toBeGreaterThanOrEqual(e.nsPerSampleMedian);
    timing("an instrument is timed at each count of the curve", () => {
      expect(eight).toBeGreaterThan(one);
      expect(thirtyTwo).toBeGreaterThan(eight);
      expect(Math.abs(fortyEight - thirtyTwo) / thirtyTwo).toBeLessThan(0.25);
    });
  });

  live("a decaying patch is timed while its voices sound: its curve rises with the notes held (#26)", () => {
    // every voice of the fixture ends 100 ms after its note on: struck once before a 64-block warm-up, the held notes
    // are gone before the first timed block and every count reads the idle cost; struck again as the run goes on, it
    // is timed playing them
    const at = measure(SYNTH_DECAY, 48000, { OMX_PROBE_NOTES: "16", OMX_PROBE_NOTES_CURVE: "1,8,32" })["cost"].perRate["48000"];
    const curve = at["voiceCurve"] as { held: number; nsPerSampleMedian: number }[];
    expect(curve.map((e) => e.held)).toEqual([1, 8, 32]);
    const [one, eight, thirtyTwo] = curve.map((e) => e.nsPerSampleMedian) as [number, number, number];
    timing("a decaying patch's LV2 curve rises with the notes held", () => {
      expect(eight).toBeGreaterThan(one * 1.5);
      expect(thirtyTwo).toBeGreaterThan(eight * 1.5);
    });
  });

  live("an effect has no curve: only an instrument holds notes", () => {
    expect(measure(GAIN, 48000, { OMX_PROBE_NOTES_CURVE: "1,8" })["cost"].perRate["48000"]).not.toHaveProperty("voiceCurve");
  });

  live("an instrument is timed holding the notes it is given, and the cost follows them", () => {
    const one = measure(SYNTH, 48000, { OMX_PROBE_NOTES: "1" })["cost"].perRate["48000"];
    const many = measure(SYNTH, 48000, { OMX_PROBE_NOTES: "32" })["cost"].perRate["48000"];
    expect(one.voices).toEqual({ held: 1, basis: "probe" });
    expect(many.voices).toEqual({ held: 32, basis: "probe" });
    // a sine per held key per sample: thirty-two keys cost several times one
    timing("an instrument's cost follows the notes it holds", () => expect(many.nsPerSampleMedian).toBeGreaterThan(2 * one.nsPerSampleMedian));
  });
});

describe("the record of an LV2 plugin", () => {
  const recordOf = (line: Lv2MeasureLine) => {
    const text = JSON.stringify(probeOutputOfLv2Line(line));
    const read = readProbeOutput(text);
    if (!read.ok) throw new Error(read.problem);
    const judgment = judgeProbeOutput(read.output, [OPENMIXER_CONSOLE_PROFILE, JALV_PROFILE]);
    return writeQualification(join(scratch, String(Math.random()).slice(2)), Buffer.from(text), judgment).record;
  };

  live("holds latency and cost in measurements.grid[], under the field names a CLAP record has", () => {
    const record = recordOf(measure(LATENCY("declared"), 48000));
    expect(record.plugin).toMatchObject({ format: "lv2", id: LATENCY("declared") });
    const point = record.measurements.grid[0]!;
    expect(Object.keys(point).sort()).toEqual(["cost", "latency", "latencyMs", "noteSweep", "outcome", "quantum", "rate", "rtSafety"]);
    expect([point.rate, point.quantum]).toEqual([48000, 512]);
    expect(point.latency).toEqual({ declaredFrames: 480, measuredFrames: 480 });
    expect(point.cost).toMatchObject({ blocks: 512, warmupBlocks: 64, percentile: { p: 95 } });
    expect(point.cost!.median).toBeGreaterThan(0);
    expect(record.measurements.unmeasured).toBeUndefined();
  });

  live("a plugin whose latency cannot be measured has no measured figure in its grid: its declared figure, the reason and a named code stand in its place", () => {
    const record = recordOf(measure(LATENCY("mute"), 48000));
    // the plugin loaded, so its declared figure is recorded beside the reason (#201)
    expect(record.measurements.grid[0]!.latency).toEqual({ declaredFrames: 0, unmeasuredReason: "silent-output", code: "hosting.latency.unmeasured" });
    expect(record.measurements.grid[0]!.cost).toBeDefined();
    expect(record.measurements.unmeasured).toEqual([
      { dimension: "latency", rate: 48000, quantum: 512, code: "hosting.latency.unmeasured", detail: expect.stringMatching(/^silent-output: /) },
    ]);
    // the run still ended well: the plugin is judged on what was measured, not turned unknown for a figure it cannot give
    expect(record.probe.outcome).toBe("probe.ok");
    expect(record.verdicts.every((v) => v.measured)).toBe(true);
  });

  live("an instrument's cost carries the notes it held", () => {
    const point = recordOf(measure(SYNTH, 48000, { OMX_PROBE_NOTES: "8" })).measurements.grid[0]!;
    expect(point.latency).toEqual({ declaredFrames: 0, measuredFrames: 1 });
    expect(point.cost!.voices).toEqual({ held: 8, basis: "probe" });
  });

  it("names every figure the run could not take, from the steps that say so", () => {
    const line: Lv2MeasureLine = {
      uri: "urn:example:x",
      rate: 48000,
      block: 512,
      latency: { "48000": { declaredFrames: 0, declaredFrom: "none", unmeasuredReason: "no-audio-in", unmeasuredDetail: "no audio input" } },
      cost: { percentile: 95, warmupBlocks: 64, perRate: { "48000": { unmeasuredReason: "voices-unknown", unmeasuredDetail: "no notes" } } },
      rtSafety: { interposer: false },
    };
    const read = readProbeOutput(JSON.stringify(probeOutputOfLv2Line(line)));
    if (!read.ok) throw new Error(read.problem);
    expect(unmeasuredFigures(read.output)).toEqual([
      { dimension: "latency", rate: 48000, quantum: 512, code: "hosting.latency.unmeasured", detail: "no-audio-in: no audio input" },
      { dimension: "cost", rate: 48000, quantum: 512, code: "hosting.cost.unmeasured-at-rate-and-quantum", detail: "voices-unknown: no notes" },
    ]);
  });
});
