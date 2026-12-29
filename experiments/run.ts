import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { type SimulationResult, simulate } from "../src/simulator/engine.ts";
import { SCENARIOS, scenarioNamed } from "../src/simulator/scenario.ts";
import { RULES } from "./judges.ts";
import { quantile, wilson } from "./statistics.ts";

const FLEET = 2000;
const FIRST_SEED = 1000;
const RUNS = Number(process.env.RUNS ?? 500);

interface Job {
  rule: string;
  scenario: string;
}

if (isMainThread) await main();
else await work(workerData as Job[]);

async function work(jobs: Job[]): Promise<void> {
  for (const job of jobs) {
    const rule = RULES.find((r) => r.name === job.rule);
    if (!rule) throw new Error(`No rule ${job.rule}`);
    const results: SimulationResult[] = [];
    for (let i = 0; i < RUNS; i++) {
      results.push(
        await simulate({
          scenario: scenarioNamed(job.scenario),
          policy: rule.policy,
          judge: rule.judge,
          fleetSize: FLEET,
          seed: FIRST_SEED + i,
        }),
      );
    }
    parentPort?.postMessage({ ...job, ...summarize(results) });
  }
}

function summarize(results: SimulationResult[]) {
  const stopped = results.filter((r) => r.status === "HALTED" || r.status === "PAUSED").length;
  const broken = results.map((r) => r.broken);
  const finished = results.filter((r) => r.status === "COMPLETED").map((r) => r.decidedAfter);
  return {
    runs: results.length,
    stopped,
    paused: results.filter((r) => r.status === "PAUSED").length,
    stoppedInterval: wilson(stopped, results.length),
    brokenMedian: quantile(broken, 0.5),
    broken95: quantile(broken, 0.95),
    minutesToDecideMedian: Math.round(
      quantile(
        results.map((r) => r.decidedAfter),
        0.5,
      ) / 60,
    ),
    minutesToFinishMedian: finished.length ? Math.round(quantile(finished, 0.5) / 60) : null,
    lastStageMedian:
      quantile(
        results.map((r) => r.stage),
        0.5,
      ) + 1,
  };
}

type Row = Job & ReturnType<typeof summarize>;

async function main(): Promise<void> {
  const jobs = SCENARIOS.flatMap((s) => RULES.map((r) => ({ rule: r.name, scenario: s.name })));
  const workers = Math.min(jobs.length, Math.max(1, availableParallelism() - 2));
  const rows: Row[] = [];
  await Promise.all(
    Array.from({ length: workers }, (_, w) => {
      const share = jobs.filter((_, i) => i % workers === w);
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: share });
      worker.on("message", (row: Row) => rows.push(row));
      return new Promise<void>((done, fail) => {
        worker.on("error", fail);
        worker.on("exit", (code) => (code === 0 ? done() : fail(new Error(`Worker: ${code}`))));
      });
    }),
  );
  const order = (row: Row) =>
    jobs.findIndex((j) => j.rule === row.rule && j.scenario === row.scenario);
  rows.sort((a, b) => order(a) - order(b));

  mkdirSync("results", { recursive: true });
  const about = { fleet: FLEET, runs: RUNS, firstSeed: FIRST_SEED };
  writeFileSync("results/experiment.json", `${JSON.stringify({ about, rows }, null, 2)}\n`);

  for (const scenario of SCENARIOS) {
    console.log(`\n${scenario.title}`);
    console.table(
      Object.fromEntries(
        rows
          .filter((row) => row.scenario === scenario.name)
          .map((row) => [
            row.rule,
            {
              "stopped %": ((100 * row.stopped) / row.runs).toFixed(1),
              interval: row.stoppedInterval.map((v) => (100 * v).toFixed(1)).join(" to "),
              "paused %": ((100 * row.paused) / row.runs).toFixed(1),
              "broken, median": row.brokenMedian,
              "broken, 95th": row.broken95,
              "minutes to decide": row.minutesToDecideMedian,
            },
          ]),
      ),
    );
  }
}
