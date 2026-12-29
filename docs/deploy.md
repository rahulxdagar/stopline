# Deploying to AWS

Nothing in this project has been deployed yet. This is the plan, with the AWS facts checked on 29 December
2026. Prices and plans change, so look again before you start.

## 1. Before you open an account

- The free plan runs for **six months from the day you sign up** and cannot be extended. When it ends, or when
  the credits are used up, the account closes unless you upgrade.
  ([AWS](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html))
- You get $100 in credits, and $20 more for each of several tasks. Three fit this project: a Lambda app, a
  DynamoDB table and a budget.
  ([AWS](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans-activities.html))
- There are [two ways to sign up](https://docs.aws.amazon.com/accounts/latest/reference/sign-up-for-aws.html).
  The new one is simpler, and its
  [free plan rules](https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html)
  allow every service used here. It picks the region from your country. AWS does not say in so many words that
  CDK works there, so step 4 is the first real test.
- After signing up, check that the account is on the **Free plan**. People who are not eligible are put on the
  paid one.

## 2. Sign in from the terminal

```
brew install awscli
aws login
aws configure list
export AWS_REGION=us-east-2     # use the region that the last command shows
```

## 3. Set a budget and create the fleet secret

Set a budget first, in the console under Billing, Budgets. A budget warns you, it does not stop anything.

```
aws ssm put-parameter --name /stopline/fleet-secret --type SecureString --value "$(openssl rand -hex 32)"
```

## 4. Deploy

```
npm ci
npx cdk bootstrap     # once per account
npm run deploy
```

CDK lists the permissions it is about to create and asks before it goes on. If it says it cannot find
credentials, run `eval "$(aws configure export-credentials --format env)"` and try again.

## 5. Use it

Copy `ApiUrl` from the output of the deployment.

```
export API_URL=https://...
npm run dashboard
```

In a second terminal, with the same `AWS_REGION` and `API_URL`:

```
export FLEET_SECRET=$(aws ssm get-parameter --name /stopline/fleet-secret --with-decryption \
  --query Parameter.Value --output text)
npm run fleet -- crash
```

This takes a few minutes, because the evaluator runs once a minute.

**Things to check the first time**

- [ ] `npm run fleet -- good` completes and `npm run fleet -- crash` halts
- [ ] A request without a signature gets a 403 on `/rollouts` and a 401 on `/devices/...`
- [ ] Turning off the schedule in the console stops new offers within three minutes and sets off the alarm
- [ ] The dead-letter queue is empty
- [ ] The cost of one run, in Billing, a day later

## 6. Remove it

```
npm run destroy
aws ssm delete-parameter --name /stopline/fleet-secret
```

The `CDKToolkit` stack stays behind, with a small S3 bucket. Keep it if you want to deploy again.

## What it costs

My estimate for one run with 1,000 devices is **under 10 cents**: about 30,000 requests at
[$1 per million](https://aws.amazon.com/api-gateway/pricing/), and a similar amount of DynamoDB
[reads and writes](https://aws.amazon.com/dynamodb/pricing/on-demand/). Lambda, SQS, the schedule, the logs
and the alarms should stay inside what AWS gives away every month.

Two settings keep a mistake from getting expensive: the API accepts 50 requests a second, and the table has a
limit on reads and writes. Still, remove the stack when you are not using it. The device routes
are open to the internet, and a request with a wrong device signature still runs a Lambda function.
