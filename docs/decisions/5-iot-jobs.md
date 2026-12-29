# Why not AWS IoT Jobs

AWS sells something close to this. [AWS IoT Jobs](https://docs.aws.amazon.com/iot/latest/developerguide/iot-jobs.html)
can send work to devices step by step and cancel when too many fail. For a real product with real devices I
would start there.

I built my own because the decision is the interesting part: what counts as a failure, how much evidence is
enough, and what happens when the watcher dies. A managed service would have hidden exactly that.

**What a real fleet would also need**, and this project leaves out:

- Certificates in the devices instead of keys derived from one secret. If that secret leaks, every device
  can be impersonated.
- Signed update files. StopLine only hands out version numbers.
- Two copies of the software on each device, so that one that does not start can go back by itself. StopLine
  can only roll back devices that still talk to it.
