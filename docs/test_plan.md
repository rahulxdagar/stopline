# Test plan

Written and committed before the experiment was run. The results are in [results.md](results.md).

## Question

Can a bad update be stopped before it breaks everything, without also stopping good ones?

## What is compared

Every rule runs in the same system, on the same simulated devices, with the same stages
(5%, 25%, 100% of the fleet, at least 30 minutes each). Only the decision differs.

| Rule                | What it does                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| All at once         | Sends the update to everyone and never stops                                                            |
| Stages by the clock | Moves to the next stage every 30 minutes and never stops                                                |
| 5% limit            | Stops when more than 5% of the devices that answered have failed, after at least 20 answers             |
| 10% limit           | The same, with 10%                                                                                      |
| StopLine            | Sequential test on the fleet, the current stage and each model, counting pending devices against itself |

The two limits stand for what a team would normally write. They get two settings so that StopLine is
not only compared with a badly tuned one.

## Fleet

2,000 devices of three models (60%, 30%, 10%), checking in every 5 minutes. With any update, good or
bad, 1% of installs fail and 1% of devices drop off the network. That matches the 2% StopLine is told
to expect. Reports can arrive late, twice (5%) or never (0.5%).

## Situations

| Name      | What happens                                                          |
| --------- | --------------------------------------------------------------------- |
| good      | Nothing beyond the normal 2%                                          |
| crash     | 60% of devices die on first start and say nothing                     |
| install   | 30% fail to install and report it                                     |
| one-model | 80% of the smallest model dies                                        |
| subtle    | 10% of devices die                                                    |
| late      | 60% die, 5 to 60 minutes after installing                             |
| outage    | The update is good, but 30% of devices lose their network for 2 hours |

## Measures

1. **Broken devices:** how many the update itself broke, median and 95th percentile.
2. **Bad updates stopped:** share of runs that halted or paused for a person.
3. **Good updates stopped:** share of runs halted or paused although the update was fine.
4. **Time:** hours until a good update finished.

500 runs for every rule and situation, seeds 1000 to 1499, the same seeds for every rule. Rates get a
95% Wilson interval.

## What I expect

- StopLine stops under 1% of good updates. That is the risk it was set to.
- In _crash_, _install_ and _late_ it loses no more than about 5% of the fleet, the size of stage one.
- The 5% limit stops many good updates, because failures arrive before successes.
- In _outage_, StopLine stops a good update. It cannot tell a dead network from a dead device.

## What would count against it

If a simple limit breaks no more devices and stops no more good updates, the extra statistics are not
worth having, and the README has to say so.

---

# Second run

Written after the first run and before the second. The first results stay in
[results/run-1.json](../results/run-1.json).

## What the first run showed

- **One of my expectations was wrong.** StopLine never halted a good update, but it paused 11.6% of
  them to ask a person. With about 100 devices in stage one, four unlucky failures are enough to leave
  the test undecided, and then it had nothing left to do but wait six hours.
- **The comparison was unfair.** Both limits stopped almost every good update, because they judge while
  results are still coming in and failures come in first. A careful team would wait for the stage to
  finish.

## What changed

1. When a stage has answered and the result is still unclear, StopLine adds a few more devices (as many
   as stage one had), up to three times, before it asks a person.
2. Two rules were added: the 5% and 10% limits, checked **once at the end of each stage**.
3. One situation was added: _noisy_, a good update on a fleet that fails twice as often (4%) as
   StopLine was told. It shows what happens when that setting is wrong.

I built this using seeds 1 to 150. The second run uses seeds 2000 to 2499, which nothing has seen.

## What I expect now

- StopLine stops under 2% of good updates.
- Checking at the end of a stage makes the simple limits much better. For _crash_ I expect no
  difference in broken devices, because all of stage one has the update within five minutes anyway.
- StopLine should be ahead in _late_ and in how fast it stops _install_.
- In _noisy_ it will stop more good updates. In _outage_ it still stops nearly all of them.
