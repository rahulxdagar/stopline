import { createOperatorApi } from "../handlers/operator-api.ts";
import { awsStore } from "./clients.ts";

export const handler = createOperatorApi({ store: awsStore(), now: Date.now });
