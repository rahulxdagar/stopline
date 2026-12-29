import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createDeviceApi } from "../handlers/device-api.ts";
import { awsStore, required } from "./clients.ts";

const sqs = new SQSClient({});
const ssm = new SSMClient({});
const QueueUrl = required("QUEUE_URL");

let secret: Promise<string> | undefined;

/** Read once per container. A failed read is forgotten, so the next request tries again. */
function fleetSecret(): Promise<string> {
  secret ??= ssm
    .send(new GetParameterCommand({ Name: required("SECRET_NAME"), WithDecryption: true }))
    .then(({ Parameter }) => {
      if (!Parameter?.Value) throw new Error("The fleet secret is empty");
      return Parameter.Value;
    })
    .catch((error) => {
      secret = undefined;
      throw error;
    });
  return secret;
}

export const handler = createDeviceApi({
  store: awsStore(),
  sendReport: async (report) => {
    await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: JSON.stringify(report) }));
  },
  fleetSecret,
  now: Date.now,
});
