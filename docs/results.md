# Results

2,000 simulated devices, 500 runs for every rule and situation. The plan was committed first:
[test_plan.md](test_plan.md). The raw numbers are in [results/](../results).

`npm run experiments` repeats the second run in about a minute and a half on a 15-core laptop.
For a quick look, use `RUNS=50 OUTPUT=/tmp/quick.json npm run experiments`.

## Short version

- Going in stages and counting silence as a failure does most of the work. Any reasonable rule on top of
  that keeps a crashing update to about 57 devices instead of 1,144.
- StopLine is ahead when a fault is reported quickly or shows up late, and it had no false alarms on a
  normal fleet.
- A 5% limit, checked once after each stage, is nearly as good and much easier to explain. For many teams
  it would be the right choice.
- Nothing here can tell a network outage from dead devices.

## Broken devices

Median, with the 95th percentile in brackets. Lower is better.

| Rule                    | Crashes 60%   | Fails to install on 30% | Crashes 80% of one model | Crashes 10% | Crashes 60%, late |
| ----------------------- | ------------- | ----------------------- | ------------------------ | ----------- | ----------------- |
| All at once             | 1,144 (1,181) | 573 (605)               | 151 (172)                | 191 (213)   | 858 (893)         |
| Stages by the clock     | 1,151 (1,185) | 577 (608)               | 152 (173)                | 193 (215)   | 931 (970)         |
| 5% limit                | 57 (71)       | 28 (35)                 | 8 (13)                   | 9 (14)      | 25 (149)          |
| 10% limit               | 57 (71)       | 28 (35)                 | 10 (45)                  | 10 (47)     | 347 (954)         |
| 5% limit, end of stage  | 57 (71)       | 28 (39)                 | 8 (16)                   | 9 (15)      | 27 (159)          |
| 10% limit, end of stage | 57 (71)       | 28 (39)                 | 38 (160)                 | 12 (53)     | 921 (963)         |
| **StopLine**            | 57 (71)       | 17 (23)                 | 8 (13)                   | 10 (17)     | 35 (62)           |

## Bad updates that were stopped

All rules that can stop did so in every run, with these exceptions:

| Rule                    | Situation                | Stopped (95% interval) |
| ----------------------- | ------------------------ | ---------------------- |
| 10% limit               | Crashes 60%, late        | 67.4% (63.2 to 71.4)   |
| 10% limit, end of stage | Crashes 80% of one model | 80.0% (76.3 to 83.3)   |
| 10% limit, end of stage | Crashes 60%, late        | 31.0% (27.1 to 35.2)   |

## Good updates that were stopped by mistake

With the 95% interval. Lower is better.

| Rule                    | Normal fleet           | Fleet fails twice as often | 30% lose their network |
| ----------------------- | ---------------------- | -------------------------- | ---------------------- |
| All at once             | 0.0% (0.0 to 0.8)      | 0.0% (0.0 to 0.8)          | 0.0% (0.0 to 0.8)      |
| Stages by the clock     | 0.0% (0.0 to 0.8)      | 0.0% (0.0 to 0.8)          | 0.0% (0.0 to 0.8)      |
| 5% limit                | 100.0% (99.2 to 100.0) | 100.0% (99.2 to 100.0)     | 100.0% (99.2 to 100.0) |
| 10% limit               | 100.0% (99.2 to 100.0) | 100.0% (99.2 to 100.0)     | 100.0% (99.2 to 100.0) |
| 5% limit, end of stage  | 2.6% (1.5 to 4.4)      | 42.6% (38.3 to 47.0)       | 100.0% (99.2 to 100.0) |
| 10% limit, end of stage | 0.0% (0.0 to 0.8)      | 0.2% (0.0 to 1.1)          | 100.0% (99.2 to 100.0) |
| **StopLine**            | 0.0% (0.0 to 0.8)      | 23.2% (19.7 to 27.1)       | 100.0% (99.2 to 100.0) |

## Minutes until the decision

Median. For a good update, that is when it finished.

| Rule                    | Good update | Crashes 60% | Fails to install on 30% | Crashes 80% of one model | Crashes 10% | Crashes 60%, late |
| ----------------------- | ----------- | ----------- | ----------------------- | ------------------------ | ----------- | ----------------- |
| 5% limit                | 45          | 17          | 5                       | 17                       | 17          | 29                |
| 10% limit               | 45          | 17          | 5                       | 17                       | 17          | 74                |
| 5% limit, end of stage  | 90          | 30          | 30                      | 30                       | 30          | 30                |
| 10% limit, end of stage | 90          | 30          | 30                      | 60                       | 30          | 90                |
| **StopLine**            | 90          | 16          | 3                       | 18                       | 19          | 31                |

## What I got right and wrong

**First run**

| Expected                                                           | Happened                                                                           |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| StopLine stops under 1% of good updates                            | **Wrong.** It paused 11.6% (9.1 to 14.7) to ask a person. It never rolled one back |
| No more than 5% of the fleet lost in _crash_, _install_ and _late_ | Right                                                                              |
| The 5% limit stops many good updates                               | Right, but the test was unfair. It judged while results were still coming in       |
| StopLine stops a good update in _outage_                           | Right                                                                              |

**Second run**, after letting StopLine add a few devices when it is unsure, and giving the simple limits a
fair chance

| Expected                                                                              | Happened                                                                                                                                                |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| StopLine stops under 2% of good updates                                               | Right: none in 500 (0.0 to 0.8)                                                                                                                         |
| Checking after each stage makes the limits much better, with no difference in _crash_ | Right                                                                                                                                                   |
| StopLine is ahead in _late_, and faster in _install_                                  | **Half right.** Faster in _install_. In _late_ its median is worse than the 5% limit (35 against 27), but its bad days are much better (62 against 159) |
| StopLine stops more good updates in _noisy_ and nearly all in _outage_                | Right: 23% and 100%                                                                                                                                     |

## Limits

- I wrote both the simulator and the rules. Real failures will not look this tidy.
- Every device checks in every five minutes. Machines that are switched off at the end of a shift would look
  like dead ones.
- The fleet size, the stages and the timing are the same everywhere. Other settings may change the order.
- The two limits are my guess at what a team would write, not something a real team uses.

## Next

Compare with devices that did not get the update. If those go quiet too, the update is not to blame. That
should fix the _outage_ case, except in the last stage, where nobody is left to compare with.
