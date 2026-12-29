import { createEvaluator } from "../handlers/evaluator.ts";
import { awsStore } from "./clients.ts";

export const handler = createEvaluator(awsStore(), Date.now);
