import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoStore } from "../store/dynamo.ts";
import { tableDefinition } from "../store/table.ts";

const LOCAL_ENDPOINT = process.env.DYNAMODB_ENDPOINT ?? "http://localhost:8123";

/** A fresh table in DynamoDB Local. The credentials are placeholders; it accepts anything. */
export async function localStore(table = `stopline-${Date.now()}`): Promise<DynamoStore> {
  const client = new DynamoDBClient({
    endpoint: LOCAL_ENDPOINT,
    region: "local",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  await client.send(new CreateTableCommand(tableDefinition(table)));
  return new DynamoStore(
    DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } }),
    table,
  );
}
