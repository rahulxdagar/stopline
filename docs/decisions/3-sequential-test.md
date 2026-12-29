# Why a sequential test

**Choice.** Wald's sequential probability ratio test, on the whole fleet, on the current stage and on each
model. Together they share one risk of a false halt.

**Why not a simple limit.** "Stop above 5%" has no notion of how much evidence there is. Two failures out of
twenty are 10%, and also quite normal. Looking every minute makes it worse: the more often you look, the
more often chance crosses the line.

**Results do not arrive fairly.** A failed install is reported in seconds. A success takes ten minutes to
prove. A dead device only shows up at its deadline. So the judge assumes the worst case against itself:

- to halt, every device that has not answered is counted as a success;
- to pass, every device that has not answered is counted as a failure.

**When it is not sure**, it adds a few more devices, up to three times. After that it asks a person.

**What it costs.** Two settings must be right: the failure rate you expect and the one you refuse. With a
wrong one it stops too much, see _noisy_ in the [results](../results.md). And a first stage that is too small
can never prove anything. At the default settings it takes 36 devices without a single failure, so a plan
with a smaller stage is refused, with that explanation.

**Was it worth it?** Partly. A 5% limit checked after each stage does nearly as well. The test wins on speed,
on late faults and on false alarms.
