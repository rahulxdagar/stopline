import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  Duration,
  aws_dynamodb as dynamodb,
  aws_iam as iam,
  aws_lambda as lambda,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import { type CfnStage, HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpIamAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  Alarm,
  ComparisonOperator,
  type IMetric,
  Metric,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Schedule, ScheduleExpression } from "aws-cdk-lib/aws-scheduler";
import { LambdaInvoke } from "aws-cdk-lib/aws-scheduler-targets";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { METRICS_NAMESPACE } from "../src/handlers/evaluator.ts";

/** Created by hand once (see docs/deploy.md), so the secret never appears in code or templates. */
export const SECRET_NAME = "/stopline/fleet-secret";
const REPORT_TIMEOUT = Duration.seconds(20);

export class StopLineStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // This is a demo that holds only simulated data, so `cdk destroy` really removes everything.
    const removalPolicy = RemovalPolicy.DESTROY;

    const table = new dynamodb.Table(this, "Table", {
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      // Pay per request, with a ceiling: a runaway loop gets throttled, not billed without end.
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      maxReadRequestUnits: 2000,
      maxWriteRequestUnits: 1000,
      removalPolicy,
    });
    table.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
      maxReadRequestUnits: 2000,
      maxWriteRequestUnits: 1000,
    });

    const deadLetters = new Queue(this, "DeadLetters", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy,
    });
    const reports = new Queue(this, "Reports", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // AWS advises six times the worker's timeout and at least five tries.
      visibilityTimeout: Duration.seconds(REPORT_TIMEOUT.toSeconds() * 6),
      deadLetterQueue: { queue: deadLetters, maxReceiveCount: 5 },
      removalPolicy,
    });

    const fn = (name: string, entry: string, timeout: Duration, env: Record<string, string> = {}) =>
      new NodejsFunction(this, name, {
        entry: fileURLToPath(new URL(`../src/lambda/${entry}.ts`, import.meta.url)),
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout,
        environment: { TABLE_NAME: table.tableName, ...env },
        logGroup: new LogGroup(this, `${name}Logs`, {
          retention: RetentionDays.ONE_WEEK,
          removalPolicy,
        }),
        bundling: {
          format: OutputFormat.ESM,
          minify: true,
          target: "node24",
          externalModules: [],
          banner:
            "import{createRequire}from'node:module';const require=createRequire(import.meta.url);",
        },
      });

    const deviceApi = fn("DeviceApi", "device-api", Duration.seconds(10), {
      QUEUE_URL: reports.queueUrl,
      SECRET_NAME,
    });
    const operatorApi = fn("OperatorApi", "operator-api", Duration.seconds(10));
    const reportWorker = fn("ReportWorker", "reports", REPORT_TIMEOUT);
    const evaluator = fn("Evaluator", "evaluator", Duration.seconds(50));

    // Each function gets the table actions it uses and nothing more. None can delete or scan.
    const read = ["dynamodb:GetItem", "dynamodb:Query"];
    const write = ["dynamodb:PutItem", "dynamodb:UpdateItem"];
    table.grant(deviceApi, "dynamodb:GetItem", ...write);
    table.grant(operatorApi, ...read, ...write);
    table.grant(reportWorker, "dynamodb:GetItem", ...write);
    table.grant(evaluator, ...read, ...write);
    reports.grantSendMessages(deviceApi);
    deviceApi.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          this.formatArn({
            service: "ssm",
            resource: "parameter",
            resourceName: SECRET_NAME.slice(1),
          }),
        ],
      }),
    );

    reportWorker.addEventSource(
      new SqsEventSource(reports, {
        batchSize: 10,
        reportBatchItemFailures: true,
        // Enough for a burst from the whole fleet, few enough not to crowd out the other functions.
        maxConcurrency: 5,
      }),
    );

    new Schedule(this, "EveryMinute", {
      description: "Looks for silent devices and decides whether the rollout may go on",
      schedule: ScheduleExpression.rate(Duration.minutes(1)),
      // A late evaluation is worthless, the next one is already on its way.
      target: new LambdaInvoke(evaluator, { retryAttempts: 0, maxEventAge: Duration.minutes(1) }),
    });

    const api = new HttpApi(this, "Api", { description: "StopLine" });
    const devices = new HttpLambdaIntegration("Devices", deviceApi);
    const operators = new HttpLambdaIntegration("Operators", operatorApi);
    // Devices sign with their own key, which the function checks. Operators sign with AWS keys.
    for (const path of ["/devices/{deviceId}/check-in", "/devices/{deviceId}/reports"]) {
      api.addRoutes({ path, methods: [HttpMethod.POST], integration: devices });
    }
    const authorizer = new HttpIamAuthorizer();
    const operatorRoutes: [string, HttpMethod[]][] = [
      ["/rollouts", [HttpMethod.GET, HttpMethod.POST]],
      ["/rollouts/{rolloutId}", [HttpMethod.GET]],
      ["/rollouts/{rolloutId}/events", [HttpMethod.GET]],
      ["/rollouts/{rolloutId}/devices", [HttpMethod.GET]],
      ["/rollouts/{rolloutId}/actions", [HttpMethod.POST]],
    ];
    for (const [path, methods] of operatorRoutes) {
      api.addRoutes({ path, methods, integration: operators, authorizer });
    }
    // The device routes are open to the internet, so this limit is also a limit on the bill.
    const stage = api.defaultStage?.node.defaultChild as CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: 50, throttlingBurstLimit: 100 };

    this.#alarm("RolloutNeedsAttention", "A rollout was stopped or needs a person.", {
      metric: this.#metric("NeedsAttention"),
    });
    this.#alarm("EvaluatorStopped", "No evaluation for 5 minutes. Offers have stopped too.", {
      metric: this.#metric("Evaluated", 5),
      threshold: 1,
      below: true,
      missing: TreatMissingData.BREACHING,
    });
    this.#alarm("ReportsLost", "Reports ended up in the dead-letter queue.", {
      metric: deadLetters.metricApproximateNumberOfMessagesVisible({ statistic: "Maximum" }),
    });

    new CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });
    new CfnOutput(this, "TableName", { value: table.tableName });
    new CfnOutput(this, "DeadLetterQueueUrl", { value: deadLetters.queueUrl });
  }

  #metric(metricName: string, minutes = 1): Metric {
    return new Metric({
      namespace: METRICS_NAMESPACE,
      metricName,
      statistic: "Sum",
      period: Duration.minutes(minutes),
    });
  }

  #alarm(
    id: string,
    alarmDescription: string,
    options: { metric: IMetric; threshold?: number; below?: boolean; missing?: TreatMissingData },
  ): void {
    new Alarm(this, id, {
      alarmDescription,
      metric: options.metric,
      threshold: options.threshold ?? 1,
      evaluationPeriods: 1,
      comparisonOperator: options.below
        ? ComparisonOperator.LESS_THAN_THRESHOLD
        : ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: options.missing ?? TreatMissingData.NOT_BREACHING,
    });
  }
}
