# Silence counts as a failure

**Choice.** A device that was told to install and is not heard from in time counts as failed. Healthy
devices stay under watch for as long as the rollout runs.

**Why.** The worst updates are the ones that stop a machine from starting. Such a device sends no error. If
only reported failures counted, the most dangerous update would look like the best one: nobody complains.

**The same rule applies to StopLine.** While a rollout runs, offers are only made until `supervisedUntil`, and
the evaluator has to keep moving that forward, three minutes at a time. If the evaluator crashes, offers stop by
themselves. A report lost for good is safe too: its device misses the deadline and counts as silent.

**What it costs**

- A device that is simply switched off looks dead. It gets a second chance: if it comes back and stays up,
  it counts as healthy again.
- A network outage looks like a bad update. This is the biggest weakness in the [results](../results.md).
- Healthy devices need a write now and then to renew their deadline. It is only renewed when half of it is
  used up, so most check-ins write nothing.

**How I learned it.** The first version stopped watching a device once it was healthy. The simulator then
showed a run with 59 dead devices and 91 "healthy" ones.
