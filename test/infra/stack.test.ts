import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import cdkJson from "../../cdk.json" with { type: "json" };
import { StopLineStack } from "../../infra/stack.ts";
import { tableDefinition } from "../../src/store/table.ts";

// Skips bundling: these tests read the template, not the code.
const app = new App({ context: { ...cdkJson.context, "aws:cdk:bundling-stacks": [] } });
const template = Template.fromStack(new StopLineStack(app, "Test"));

interface Statement {
  Action: string | string[];
  Resource: unknown;
}
const policies = Object.values(template.findResources("AWS::IAM::Policy"));
const statements: Statement[] = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
const actions = statements.flatMap((s) => s.Action);

describe("security", () => {
  it("lets only signed AWS callers reach operator routes", () => {
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route"));
    expect(routes).toHaveLength(8);
    const open = routes.filter((r) => r.Properties.AuthorizationType !== "AWS_IAM");
    expect(open.map((r) => r.Properties.RouteKey).sort()).toEqual([
      "POST /devices/{deviceId}/check-in",
      "POST /devices/{deviceId}/reports",
    ]);
  });

  it("never grants every action, every table action, or a delete or scan", () => {
    expect(actions.filter((a) => a === "*" || a.endsWith(":*"))).toEqual([]);
    expect(actions.filter((a) => /dynamodb:.*(Delete|Scan|Batch)/.test(a))).toEqual([]);
  });

  it("does not use a wildcard for a whole resource", () => {
    expect(statements.filter((s) => s.Resource === "*")).toEqual([]);
  });

  it("gives only the device API access to the fleet secret", () => {
    const allowed = policies.filter((p) =>
      JSON.stringify(p.Properties.PolicyDocument).includes("ssm:GetParameter"),
    );
    expect(allowed).toHaveLength(1);
    expect(allowed[0]?.Properties.PolicyName).toContain("DeviceApi");
  });

  it("limits how fast the public routes can be called", () => {
    template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
    });
  });
});

describe("reliability", () => {
  it("retries reports five times before setting them aside", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      VisibilityTimeout: 120,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 5 }),
    });
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      ScalingConfig: { MaximumConcurrency: 5 },
    });
  });

  it("evaluates every minute, and raises an alarm when that stops", () => {
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "rate(1 minute)",
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "Evaluated",
      TreatMissingData: "breaching",
    });
  });

  it("has the same table keys as the one used in tests", () => {
    const local = tableDefinition("x");
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      BillingMode: local.BillingMode,
      KeySchema: local.KeySchema,
      AttributeDefinitions: Match.arrayWith(local.AttributeDefinitions ?? []),
      GlobalSecondaryIndexes: [Match.objectLike({ ...local.GlobalSecondaryIndexes?.[0] })],
    });
  });
});

describe("cost", () => {
  it("contains nothing that is billed by the hour or the month", () => {
    const types = new Set(Object.values(template.toJSON().Resources).map((r) => (r as Typed).Type));
    const expected = [
      "AWS::ApiGatewayV2::Api",
      "AWS::ApiGatewayV2::Integration",
      "AWS::ApiGatewayV2::Route",
      "AWS::ApiGatewayV2::Stage",
      "AWS::CloudWatch::Alarm",
      "AWS::DynamoDB::Table",
      "AWS::IAM::Policy",
      "AWS::IAM::Role",
      "AWS::Lambda::EventSourceMapping",
      "AWS::Lambda::Function",
      "AWS::Lambda::Permission",
      "AWS::Logs::LogGroup",
      "AWS::SQS::Queue",
      "AWS::SQS::QueuePolicy",
      "AWS::Scheduler::Schedule",
    ];
    // Alarms are the one exception, and three of them fit in the ten that are free.
    expect([...types].filter((type) => !expected.includes(type))).toEqual([]);
    template.resourceCountIs("AWS::CloudWatch::Alarm", 3);
  });

  it("keeps logs for a week and leaves nothing behind when destroyed", () => {
    template.allResourcesProperties("AWS::Logs::LogGroup", { RetentionInDays: 7 });
    for (const type of ["AWS::DynamoDB::Table", "AWS::SQS::Queue", "AWS::Logs::LogGroup"]) {
      template.allResources(type, { DeletionPolicy: "Delete" });
    }
  });
});

interface Typed {
  Type: string;
}
