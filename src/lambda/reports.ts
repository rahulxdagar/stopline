import { createReportWorker } from "../handlers/reports.ts";
import { awsStore } from "./clients.ts";

export const handler = createReportWorker(awsStore());
