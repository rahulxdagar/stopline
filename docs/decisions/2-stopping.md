# Stopping is a single write

**Choice.** A halt changes one item, the rollout, and adds its log entry in the same transaction. Devices
read the rollout, with a strongly consistent read,
every time they check in. No device has to be contacted and no list has to be updated.

**Why.** Stopping has to work best when everything else is going wrong.

**What I gave up.** A check-in that read "running" just before the halt can still make its offer just after
it. The gap is one request long, a few milliseconds.

I could close it by making every offer a transaction that also checks the rollout. But then thousands of
devices would lock the item that the halt needs to change, and the halt could lose. A few extra offers are
better than a halt that has to wait.

**Also**

- Every status change carries a revision number, so two people, or a person and the evaluator, cannot
  overwrite each other. The loser is told to look again.
- Halting is the exception. It ignores an outdated revision and tries again if it collides.
- Extending supervision never touches the status, so it cannot undo a halt.
