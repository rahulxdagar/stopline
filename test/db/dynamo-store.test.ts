import { randomUUID } from "node:crypto";
import { localStore } from "../../src/local/dynamo.ts";
import { storeContract } from "../support/store-contract.ts";

storeContract("DynamoDB store", () => localStore(`test-${randomUUID()}`));
