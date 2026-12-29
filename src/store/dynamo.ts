import { createHash } from "node:crypto";
import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  ATTEMPT_STATES,
  type Attempt,
  type CountRow,
  emptyCounts,
  isOpen,
  type Millis,
  type Rollout,
  type RolloutEvent,
} from "../core/types.ts";
import type { AttemptPage, Store } from "./store.ts";

/**
 * One table. Every item of a rollout shares a partition key, so its counts, events and devices can
 * each be read with one query.
 *
 *   PK              SK                            what
 *   FLEET           CURRENT                       which rollout devices follow, and if it is open
 *   ROLLOUT#<id>    META                          the rollout
 *   ROLLOUT#<id>    EVENT#<revision>              what changed, when, by whom, why
 *   ROLLOUT#<id>    ATTEMPT#<device>              one device's progress
 *   ROLLOUT#<id>    COUNT#<stage>#<model>#<n>     totals, split so writers do not queue up
 *
 *   GSI1PK          GSI1SK
 *   ROLLOUTS        <created>                     list of rollouts
 *   WAITING#<id>#n  <deadline>                    devices that still owe us an answer
 */
export const COUNT_SHARDS = 8;
const WAITING_SHARDS = 4;
const MAX_TRIES = 8;

const pad = (n: number, width: number): string => String(n).padStart(width, "0");
const rolloutKey = (id: string) => `ROLLOUT#${id}`;
const shardOf = (deviceId: string, shards: number): number =>
  createHash("md5").update(deviceId).digest().readUInt32BE(0) % shards;

type TransactItems = NonNullable<TransactWriteCommandInput["TransactItems"]>;

export class DynamoStore implements Store {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;

  constructor(db: DynamoDBDocumentClient, table: string) {
    this.#db = db;
    this.#table = table;
  }

  createRollout(rollout: Rollout, event: RolloutEvent): Promise<boolean> {
    return this.#transact([
      {
        Put: {
          TableName: this.#table,
          Item: {
            PK: rolloutKey(rollout.id),
            SK: "META",
            GSI1PK: "ROLLOUTS",
            GSI1SK: pad(rollout.createdAt, 15),
            ...rollout,
          },
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      this.#pointAt(rollout, "attribute_not_exists(PK) OR #open = :false"),
      this.#putEvent(event),
    ]);
  }

  async currentRollout(): Promise<Rollout | null> {
    const { Item } = await this.#db.send(
      new GetCommand({ TableName: this.#table, Key: { PK: "FLEET", SK: "CURRENT" } }),
    );
    return Item ? this.getRollout(Item.rolloutId) : null;
  }

  /** Strongly consistent, so an offer is never based on a status from before a halt. */
  async getRollout(id: string): Promise<Rollout | null> {
    const { Item } = await this.#db.send(
      new GetCommand({
        TableName: this.#table,
        Key: { PK: rolloutKey(id), SK: "META" },
        ConsistentRead: true,
      }),
    );
    return Item ? clean<Rollout>(Item) : null;
  }

  async listRollouts(): Promise<Rollout[]> {
    const { Items = [] } = await this.#db.send(
      new QueryCommand({
        TableName: this.#table,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :pk",
        ExpressionAttributeValues: { ":pk": "ROLLOUTS" },
        ScanIndexForward: false,
        Limit: 50,
      }),
    );
    return Items.map((item) => clean<Rollout>(item));
  }

  changeRollout(next: Rollout, event: RolloutEvent): Promise<boolean> {
    const items: TransactItems = [
      {
        Update: {
          TableName: this.#table,
          Key: { PK: rolloutKey(next.id), SK: "META" },
          UpdateExpression:
            "SET #status = :status, #stage = :stage, reach = :reach, widened = :widened, " +
            "stageStartedAt = :started, " +
            "statusReason = :reason, revision = :next, supervisedUntil = :until, sweepFrom = :sweep",
          ConditionExpression: "revision = :expected",
          ExpressionAttributeNames: { "#status": "status", "#stage": "stage" },
          ExpressionAttributeValues: {
            ":status": next.status,
            ":stage": next.stage,
            ":reach": next.reach,
            ":widened": next.widened,
            ":started": next.stageStartedAt,
            ":reason": next.statusReason,
            ":next": next.revision,
            ":expected": next.revision - 1,
            ":until": next.supervisedUntil,
            ":sweep": next.sweepFrom,
          },
        },
      },
      this.#putEvent(event),
    ];
    if (!isOpen(next)) items.push(this.#pointAt(next, "rolloutId = :id"));
    return this.#transact(items);
  }

  async extendSupervision(id: string, until: Millis, sweepFrom: Millis): Promise<void> {
    await this.#db.send(
      new UpdateCommand({
        TableName: this.#table,
        Key: { PK: rolloutKey(id), SK: "META" },
        UpdateExpression: "SET supervisedUntil = :until, sweepFrom = :sweep",
        ExpressionAttributeValues: { ":until": until, ":sweep": sweepFrom },
      }),
    );
  }

  async getAttempt(rolloutId: string, deviceId: string): Promise<Attempt | null> {
    const { Item } = await this.#db.send(
      new GetCommand({
        TableName: this.#table,
        Key: { PK: rolloutKey(rolloutId), SK: `ATTEMPT#${deviceId}` },
        ConsistentRead: true,
      }),
    );
    return Item ? clean<Attempt>(Item) : null;
  }

  createAttempt(attempt: Attempt): Promise<boolean> {
    return this.#transact([
      {
        Put: {
          TableName: this.#table,
          Item: this.#attemptItem(attempt),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      this.#addToCounts(attempt, { [attempt.state]: 1 }),
    ]);
  }

  async replaceAttempt(before: Attempt, after: Attempt): Promise<boolean> {
    const change: Record<string, number> = {};
    if (before.state !== after.state) {
      change[before.state] = -1;
      change[after.state] = 1;
    }
    if (after.rolledBack && !before.rolledBack) change.rolledBack = 1;

    const put = {
      TableName: this.#table,
      Item: this.#attemptItem(after),
      ConditionExpression: "rev = :rev",
      ExpressionAttributeValues: { ":rev": before.rev },
    };
    if (Object.keys(change).length > 0) {
      return this.#transact([{ Put: put }, this.#addToCounts(before, change)]);
    }
    // No totals to move, so a plain write will do. A transaction would cost twice as much.
    try {
      await this.#db.send(new PutCommand(put));
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async listAttempts(rolloutId: string, cursor?: string): Promise<AttemptPage> {
    const { Items = [], LastEvaluatedKey } = await this.#db.send(
      new QueryCommand({
        TableName: this.#table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": rolloutKey(rolloutId), ":sk": "ATTEMPT#" },
        ...(cursor
          ? { ExclusiveStartKey: { PK: rolloutKey(rolloutId), SK: `ATTEMPT#${cursor}` } }
          : {}),
      }),
    );
    const next = LastEvaluatedKey?.SK?.slice("ATTEMPT#".length);
    return {
      attempts: Items.map((item) => clean<Attempt>(item)),
      ...(next ? { cursor: next } : {}),
    };
  }

  async overdueAttempts(rolloutId: string, now: Millis, limit: number): Promise<Attempt[]> {
    const pages = await Promise.all(
      Array.from({ length: WAITING_SHARDS }, (_, shard) =>
        this.#db.send(
          new QueryCommand({
            TableName: this.#table,
            IndexName: "GSI1",
            KeyConditionExpression: "GSI1PK = :pk AND GSI1SK <= :now",
            ExpressionAttributeValues: {
              ":pk": `WAITING#${rolloutId}#${shard}`,
              ":now": pad(now, 15),
            },
            Limit: Math.ceil(limit / WAITING_SHARDS),
          }),
        ),
      ),
    );
    return pages.flatMap(({ Items = [] }) => Items.map((item) => clean<Attempt>(item)));
  }

  async counts(rolloutId: string): Promise<CountRow[]> {
    const rows = new Map<string, CountRow>();
    for await (const item of this.#queryAll(rolloutId, "COUNT#")) {
      const key = `${item.stage}#${item.model}`;
      const row = rows.get(key) ?? {
        stage: item.stage,
        model: item.model,
        rolledBack: 0,
        ...emptyCounts(),
      };
      for (const state of ATTEMPT_STATES) row[state] += item[state] ?? 0;
      row.rolledBack += item.rolledBack ?? 0;
      rows.set(key, row);
    }
    return [...rows.values()];
  }

  async events(rolloutId: string): Promise<RolloutEvent[]> {
    const events: RolloutEvent[] = [];
    for await (const item of this.#queryAll(rolloutId, "EVENT#")) {
      events.push(clean<RolloutEvent>(item));
    }
    return events;
  }

  // biome-ignore lint/suspicious/noExplicitAny: items are plain attribute maps
  async *#queryAll(rolloutId: string, prefix: string): AsyncGenerator<Record<string, any>> {
    // biome-ignore lint/suspicious/noExplicitAny: DynamoDB's own cursor
    let start: Record<string, any> | undefined;
    do {
      const { Items = [], LastEvaluatedKey } = await this.#db.send(
        new QueryCommand({
          TableName: this.#table,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": rolloutKey(rolloutId), ":sk": prefix },
          ConsistentRead: true,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      yield* Items;
      start = LastEvaluatedKey;
    } while (start);
  }

  #attemptItem(attempt: Attempt): Record<string, unknown> {
    return {
      PK: rolloutKey(attempt.rolloutId),
      SK: `ATTEMPT#${attempt.deviceId}`,
      ...attempt,
      // Settled devices leave the index, so checking for silence never reads the whole fleet.
      ...(attempt.deadline === undefined
        ? {}
        : {
            GSI1PK: `WAITING#${attempt.rolloutId}#${shardOf(attempt.deviceId, WAITING_SHARDS)}`,
            GSI1SK: pad(attempt.deadline, 15),
          }),
    };
  }

  #addToCounts(attempt: Attempt, change: Record<string, number>): TransactItems[number] {
    const { rolloutId, stage, model, deviceId } = attempt;
    const names = Object.keys(change);
    return {
      Update: {
        TableName: this.#table,
        Key: {
          PK: rolloutKey(rolloutId),
          SK: `COUNT#${pad(stage, 2)}#${model}#${shardOf(deviceId, COUNT_SHARDS)}`,
        },
        UpdateExpression:
          "SET #stage = :stage, #model = :model " +
          `ADD ${names.map((_, i) => `#n${i} :n${i}`).join(", ")}`,
        ExpressionAttributeNames: {
          "#stage": "stage",
          "#model": "model",
          ...Object.fromEntries(names.map((name, i) => [`#n${i}`, name])),
        },
        ExpressionAttributeValues: {
          ":stage": stage,
          ":model": model,
          ...Object.fromEntries(names.map((name, i) => [`:n${i}`, change[name]])),
        },
      },
    };
  }

  #pointAt(rollout: Rollout, condition: string): TransactItems[number] {
    const usesOpen = condition.includes(":false");
    return {
      Update: {
        TableName: this.#table,
        Key: { PK: "FLEET", SK: "CURRENT" },
        UpdateExpression: "SET rolloutId = :id, #open = :open",
        ConditionExpression: condition,
        ExpressionAttributeNames: { "#open": "open" },
        ExpressionAttributeValues: {
          ":id": rollout.id,
          ":open": isOpen(rollout),
          ...(usesOpen ? { ":false": false } : {}),
        },
      },
    };
  }

  #putEvent(event: RolloutEvent): TransactItems[number] {
    return {
      Put: {
        TableName: this.#table,
        Item: {
          PK: rolloutKey(event.rolloutId),
          SK: `EVENT#${pad(event.revision, 8)}`,
          ...event,
        },
        ConditionExpression: "attribute_not_exists(PK)",
      },
    };
  }

  /** False when a condition did not hold. Collisions with other writers are retried. */
  async #transact(items: TransactItems): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#db.send(new TransactWriteCommand({ TransactItems: items }));
        return true;
      } catch (error) {
        if (!(error instanceof TransactionCanceledException)) throw error;
        const codes = error.CancellationReasons?.map((reason) => reason.Code) ?? [];
        if (codes.includes("ConditionalCheckFailed")) return false;
        if (!codes.includes("TransactionConflict") || attempt === MAX_TRIES) throw error;
        await new Promise((done) => setTimeout(done, Math.random() * 20 * 2 ** attempt));
      }
    }
  }
}

/** Drops the key attributes, which are storage details. */
function clean<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, GSI1PK: _gpk, GSI1SK: _gsk, ...rest } = item;
  return rest as T;
}
