#!/usr/bin/env node
// measure.mjs — spawn a command, sample aggregate memory of its whole
// descendant process tree, and report wall time + peak memory + captured
// output summary. Comparable across arms: same method, same interval.
//
// Usage: node measure.mjs -- <cmd> [args...]
// Env: BENCH_ARM (label), optional BENCH_SAMPLE_MS (default 250).

import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const raw = process.argv.slice(2);
const sep = raw.indexOf("--");
if (sep === -1 || raw.length <= sep + 1) {
  console.error("usage: node measure.mjs -- <cmd> [args...]");
  process.exit(2);
}
const cmd = raw[sep + 1];
const cmdArgs = raw.slice(sep + 2);
const label = process.env.BENCH_ARM || "arm";
const intervalMs = Number(process.env.BENCH_SAMPLE_MS || 250);

const t0 = Date.now();
const child = spawn(cmd, cmdArgs, {
  stdio: ["inherit", "pipe", "pipe"],
  env: process.env,
});

let stdoutBuf = "";
let stderrBuf = "";
child.stdout.on("data", d => {
  stdoutBuf += d;
  process.stdout.write(d);
});
child.stderr.on("data", d => {
  stderrBuf += d;
  process.stderr.write(d);
});

let peakRssKB = 0;
let peakPssKB = 0;
let peakAtMs = 0;
let peakProcs = 0;
let sampleCount = 0;
let pssAvailable = true;

// Read process table once. Returns Map<pid, {rss, pss, ppid}>.
function readProcs() {
  let names;
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  const procs = new Map();
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const pid = Number(n);
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const vm = /^VmRSS:\s+(\d+)\s*kB/m.exec(status);
      const pp = /^PPid:\s+(\d+)/m.exec(status);
      if (!vm || !pp) continue;
      let pss = null;
      if (pssAvailable) {
        try {
          const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
          const pm = /^Pss:\s+(\d+)\s*kB/m.exec(rollup);
          if (pm) pss = Number(pm[1]);
        } catch {
          // smaps_rollup not readable for this pid (e.g. exiting); keep pss null
        }
      }
      procs.set(pid, { rss: Number(vm[1]), pss, ppid: Number(pp[1]) });
    } catch {
      // process exited between readdir and readFile; ignore
    }
  }
  return procs;
}

function aggregate(rootPid, procs) {
  const members = new Set([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, p] of procs) {
      if (members.has(p.ppid) && !members.has(pid)) {
        members.add(pid);
        grew = true;
      }
    }
  }
  let rss = 0;
  let pss = 0;
  let pssCount = 0;
  for (const pid of members) {
    const p = procs.get(pid);
    if (!p) continue;
    rss += p.rss;
    if (p.pss != null) {
      pss += p.pss;
      pssCount++;
    }
  }
  return { rss, pss: pssCount > 0 ? pss : null, count: members.size };
}

function sample() {
  const procs = readProcs();
  if (!procs) return;
  sampleCount++;
  const r = aggregate(child.pid, procs);
  if (r.rss > peakRssKB) {
    peakRssKB = r.rss;
    peakProcs = r.count;
    peakAtMs = Date.now() - t0;
  }
  if (r.pss != null && r.pss > peakPssKB) {
    peakPssKB = r.pss;
  }
}

const timer = setInterval(sample, intervalMs);

function summarizeVitest(out) {
  const files = out.match(/^\s*Test Files\s+.+$/gm) || [];
  const tests = out.match(/^\s*Tests\s+.+$/gm) || [];
  const duration = out.match(/^\s*Duration\s+.+$/gm) || [];
  const startAt = out.match(/^\s*Start at\s+.+$/gm) || [];
  const failed = out.match(/^\s*Test Files\s+.+\d+\s+failed.+$/gm) || [];
  return {
    testFilesLine: files.map(s => s.trim()).join(" | "),
    testsLine: tests.map(s => s.trim()).join(" | "),
    durationLine: duration.map(s => s.trim()).join(" | "),
    startAtLine: startAt.map(s => s.trim()).join(" | "),
  };
}

child.on("exit", (code, signal) => {
  clearInterval(timer);
  sample(); // final sample
  const wallMs = Date.now() - t0;
  const result = {
    label,
    command: [cmd, ...cmdArgs].join(" "),
    exitCode: code ?? null,
    signal: signal ?? null,
    wallSeconds: Number((wallMs / 1000).toFixed(3)),
    peakAggregateRssKB: peakRssKB,
    peakAggregateRssMB: Number((peakRssKB / 1024).toFixed(2)),
    peakAggregatePssKB: peakPssKB > 0 ? peakPssKB : null,
    peakAggregatePssMB: peakPssKB > 0 ? Number((peakPssKB / 1024).toFixed(2)) : null,
    peakProcessCount: peakProcs,
    peakAtMs,
    sampleCount,
    sampleIntervalMs: intervalMs,
    method: "interval-sampled aggregate over descendant process tree; RSS via /proc/<pid>/status VmRSS, PSS via /proc/<pid>/smaps_rollup",
    vitestSummary: summarizeVitest(stdoutBuf),
  };
  try {
    writeFileSync("/tmp/measure-result.json", JSON.stringify(result, null, 2));
  } catch {}
  console.log("\n=== MEASURE RESULT (pretty) ===");
  console.log(JSON.stringify(result, null, 2));
  console.log("BENCH_RESULT_JSON=" + JSON.stringify(result));
  console.log("=== END MEASURE RESULT ===");
  process.exit(code ?? (signal ? 128 : 0));
});

child.on("error", err => {
  clearInterval(timer);
  console.error("measure.mjs: failed to spawn command:", err);
  process.exit(127);
});
