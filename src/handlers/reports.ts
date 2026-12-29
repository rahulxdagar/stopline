import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { applyReport, type Report } from "../service/devices.ts";
import type { Store } from "../store/store.ts";
import { log } from "./http.ts";

/**
 * Applies queued reports. Only the ones that failed go back to the queue, and after five tries to
 * the dead-letter queue. A report lost for good is not dangerous: that device misses its deadline
 * and counts as silent, which can only make the rollout more careful.
 */
export function createReportWorker(store: Store) {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const results = await Promise.allSettled(
      // async, so that an unreadable message fails alone instead of taking its batch with it.
      event.Records.map(async ({ body }) => applyReport(store, JSON.parse(body) as Report)),
    );
    const batchItemFailures = results.flatMap((result, i) => {
      if (result.status === "fulfilled") return [];
      const itemIdentifier = event.Records[i]?.messageId ?? "";
      log("error", "Report failed", { messageId: itemIdentifier, error: String(result.reason) });
      return [{ itemIdentifier }];
    });
    return { batchItemFailures };
  };
}
