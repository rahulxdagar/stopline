import { type Outcome, supervise } from "../service/supervise.ts";
import type { Store } from "../store/store.ts";

export const METRICS_NAMESPACE = "StopLine";

/** CloudWatch turns this log line into metrics, so the function needs no extra permission. */
function metricsLine(outcome: Outcome, now: number): string {
  const metrics = {
    Evaluated: 1,
    NeedsAttention: outcome.action === "HALT" || outcome.action === "PAUSE" ? 1 : 0,
    WentSilent: outcome.swept,
  };
  return JSON.stringify({
    _aws: {
      Timestamp: now,
      CloudWatchMetrics: [
        {
          Namespace: METRICS_NAMESPACE,
          Dimensions: [[]],
          Metrics: Object.keys(metrics).map((Name) => ({ Name, Unit: "Count" })),
        },
      ],
    },
    level: "info",
    message: "Evaluated",
    ...metrics,
    ...outcome,
  });
}

export function createEvaluator(store: Store, now: () => number, write = console.log) {
  return async (): Promise<Outcome> => {
    const at = now();
    const outcome = await supervise(store, at);
    write(metricsLine(outcome, at));
    return outcome;
  };
}
