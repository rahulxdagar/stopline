# StopLine

In 2024, one faulty CrowdStrike update crashed
[about 8.5 million Windows computers](https://blogs.microsoft.com/blog/2024/07/20/helping-our-customers-through-the-crowdstrike-outage/).
StopLine sends software updates to a fleet of machines in stages, watches what happens, and stops and
rolls back by itself when too many of them fail.

The project is built to answer one question with numbers: **can a bad update be stopped before it
breaks everything?**

![The dashboard after StopLine stopped a bad update](docs/img/stopped.png)

> **The devices are simulated.** No real machines are involved, and the results do not show how StopLine
> would do on a real fleet.

## The answer

Yes. An update that crashes 60% of devices breaks **57 of 2,000**, instead of 1,144 when it goes to
everyone at once. StopLine decides after 16 minutes, and in 500 runs it never stopped a good update.

But most of that comes from two simple ideas: **going in stages** and **treating silence as a failure**.
A crashed device cannot report that it crashed. The statistics on top help less than I expected:

| Broken devices out of 2,000, median (95th percentile) | All at once   | 5% limit, checked after each stage | StopLine    |
| ----------------------------------------------------- | ------------- | ---------------------------------- | ----------- |
| Crashes 60% of devices                                | 1,144 (1,181) | 57 (71)                            | 57 (71)     |
| Fails to install on 30%                               | 573 (605)     | 28 (39)                            | **17 (23)** |
| Crashes 80% of one model                              | 151 (172)     | 8 (16)                             | 8 (13)      |
| Crashes 10% of devices                                | 191 (213)     | 9 (15)                             | 10 (17)     |
| Crashes 60%, up to an hour later                      | 858 (893)     | 27 (159)                           | 35 (**62**) |
| **Good updates stopped by mistake**                   | 0%            | 2.6%                               | **0%**      |

What StopLine adds is speed (16 minutes against 30), a much better worst case when faults show up late,
and no false alarms on a normal fleet. It also has two clear weaknesses:

- **It cannot tell a dead network from a dead device.** When 30% of the sites lose their connection, it
  stops a good update every time. So does every other rule that can stop at all.
- **It has to be told how reliable the fleet normally is.** On a fleet that fails twice as often as
  expected, it stops 23% of good updates.

500 runs for every number. The rules were [written down before the test](docs/test_plan.md). See the
[full results](docs/results.md), including a first run that did not go as I expected.

## Try it

You need Node.js 24. Nothing is sent to AWS.

```
npm ci
npm run demo             # an update that crashes 60% of devices
npm run demo -- good     # a good one
npm run demo -- late     # one that crashes devices up to an hour later
```

Open http://localhost:4000 and watch 1,000 devices take the update, about sixty times faster than real
life. With Docker running, add `--db` to store everything in DynamoDB Local.

## How it works

```
 devices ──signed with their own key──┐
                                      ▼
                                 API Gateway ──► Device API ──► DynamoDB
                                      ▲              │              ▲
 operators ──signed with AWS keys─────┘              ▼              │
              (Operator API)                    SQS ──► Report worker
                                                 │                  │
                                                 ▼                  │
                                        dead-letter queue           │
                                                                    │
             EventBridge Scheduler ──every minute──► Evaluator ─────┘
```

| Service                   | Its job                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| **API Gateway**           | The front door. Checks operators' AWS signatures and limits the request rate                  |
| **Lambda**                | Four small functions: device API, operator API, report worker, evaluator                      |
| **DynamoDB**              | Devices, totals, decisions. Conditional writes make sure nothing is counted twice             |
| **SQS**                   | Absorbs thousands of reports at once, retries them, and sets aside the ones that keep failing |
| **EventBridge Scheduler** | Runs the evaluator every minute                                                               |
| **CloudWatch**            | Logs and three alarms. One goes off when the evaluator itself stops                           |
| **CDK**                   | All of the above in one [TypeScript file](infra/stack.ts)                                     |

A device checks in, and is told to install, to go back, or to do nothing. Every minute the evaluator marks
devices that went quiet, weighs the evidence, and moves on, widens the test group, stops, or asks a person.

Some choices I would like to be asked about:

- [Silence counts as a failure, also when StopLine itself goes silent](docs/decisions/1-silence.md)
- [Stopping is a single write](docs/decisions/2-stopping.md)
- [Why a sequential test](docs/decisions/3-sequential-test.md)
- [DynamoDB, one table, and totals split in eight](docs/decisions/4-dynamodb.md)
- [Why not AWS IoT Jobs](docs/decisions/5-iot-jobs.md)

## Status

| Part                                     | State                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------- |
| Decision logic, simulator, experiment    | Done                                                                      |
| API, workers, dashboard, running locally | Done                                                                      |
| AWS infrastructure                       | Written and tested, **not deployed yet**. See [the steps](docs/deploy.md) |
| Fleet test against AWS                   | Planned                                                                   |

## Tests

```
npm run check      # formatting, lint, types
npm test           # logic, handlers, whole rollouts over HTTP, infrastructure
npm run test:db    # the same storage tests on DynamoDB Local, and the built Lambda files (needs Docker)
```

The in-memory store used by the simulator and the DynamoDB store pass
[the same tests](test/support/store-contract.ts), so what holds in the experiment holds for the real one.

## Where things are

| Folder                         | What's in it                                                              |
| ------------------------------ | ------------------------------------------------------------------------- |
| `src/core/`                    | The rules. No AWS, no clock, no network                                   |
| `src/service/`                 | What happens when a device checks in, a report arrives or a minute passes |
| `src/store/`                   | The two stores                                                            |
| `src/handlers/`, `src/lambda/` | The Lambda functions                                                      |
| `src/simulator/`               | The fleet, on a pretend clock and live over HTTP                          |
| `infra/`                       | The CDK stack                                                             |
| `experiments/`, `results/`     | The comparison and its numbers                                            |
| `dashboard/`                   | Plain HTML, CSS and JavaScript                                            |
