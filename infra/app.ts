import { App } from "aws-cdk-lib";
import { StopLineStack } from "./stack.ts";

const app = new App();
new StopLineStack(app, "StopLine", {
  description: "Staged software updates that stop and roll back by themselves",
  tags: { project: "stopline" },
});
