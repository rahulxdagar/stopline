import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { type SimulationResult, simulate } from "../src/simulator/engine.ts";
import { SCENARIOS, scenarioNamed } from "../src/simulator/scenario.ts";
import { RULES } from "./judges.ts";
import { quantile, wilson } from "./statistics.ts";

const FLEET = 2000;
const FIRST_SEED = Number(process.env.FIRST_SEED ?? 2000);
const OUTPUT = process.env.OUTPUT ?? "results/run-2.json";
/** Small pieces keep every core busy to the end, instead of waiting for the slowest rule. */
const PIECE = 25;
const RUNS = Number(process.env.RUNS ?? 500);

interface Job {
  rule: string;
  scenario: string;
}

interface Piece extends Job {
  from: number;
  to: number;
}

if (isMainThread) await main();
else work();

/** Asks for a piece, plays it, hands back the results, and asks again. */
function work(): void {
  parentPort?.on("message", async ({ rule: name, scenario, from, to }: Piece) => {
    const rule = RULES.find((r) => r.name === name);
    if (!rule) throw new Error(`No rule ${name}`);
    const results: SimulationResult[] = [];
    for (let i = from; i < to; i++) {
      results.push(
        await simulate({
          scenario: scenarioNamed(scenario),
          policy: rule.policy,
          judge: rule.judge,
          fleetSize: FLEET,
          seed: FIRST_SEED + i,
        }),
      );
    }
    parentPort?.postMessage(results);
  });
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
  const pieces: Piece[] = jobs.flatMap((job) =>
    Array.from({ length: Math.ceil(RUNS / PIECE) }, (_, i) => ({
      ...job,
      from: i * PIECE,
      to: Math.min(RUNS, (i + 1) * PIECE),
    })),
  );
  const collected = new Map<string, SimulationResult[]>();
  const keyOf = (job: Job) => `${job.scenario}/${job.rule}`;
  const cores = Math.max(1, availableParallelism() - 2);

  await Promise.all(
    Array.from({ length: Math.min(cores, pieces.length) }, () => {
      const worker = new Worker(fileURLToPath(import.meta.url));
      return new Promise<void>((done, fail) => {
        let piece: Piece | undefined;
        const next = () => {
          piece = pieces.pop();
          if (piece) worker.postMessage(piece);
          else worker.terminate().then(() => done(), fail);
        };
        worker.on("error", fail);
        worker.on("message", (results: SimulationResult[]) => {
          if (piece)
            collected.set(keyOf(piece), [...(collected.get(keyOf(piece)) ?? []), ...results]);
          next();
        });
        next();
      });
    }),
  );
  const rows: Row[] = jobs.map((job) => ({
    ...job,
    ...summarize(collected.get(keyOf(job)) ?? []),
  }));

  mkdirSync("results", { recursive: true });
  const about = { fleet: FLEET, runs: RUNS, firstSeed: FIRST_SEED };
  writeFileSync(OUTPUT, `${JSON.stringify({ about, rows }, null, 2)}\n`);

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
