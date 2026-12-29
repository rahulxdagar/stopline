# DynamoDB, one table, and totals split in eight

**Choice.** One table. The keys are described at the top of [dynamo.ts](../../src/store/dynamo.ts).

**Why it fits.** Every question is known in advance: one device's progress, the totals of a rollout, the
devices that are overdue, the list of decisions. Each is a single lookup or query. Nothing scans the table,
and no function has permission to.

**Totals.** The evaluator needs counts every minute. Reading 100,000 devices to count them would be slow and
expensive, so totals are kept as devices change, in the same transaction. A report that arrives twice changes
the device only once, and so the total only once.

**Split in eight.** If every device added to the same total, they would all wait for one item. Each total is
stored as eight parts, chosen by device id, and added up when read.

**Overdue devices** sit in an index sorted by deadline. They leave it when they fail or go silent, so looking
for overdue devices reads only the overdue ones.

**When I would choose differently.** For free questions like "which site has the most failures this month?" a
SQL database would be better. DynamoDB is good here because the questions are few and fixed.
