// Prints what DEPLOY-FLOCI.bat created, read back live from Floci (SHOW-ON-FLOCI.bat runs it).
// The Floci web console lists REST APIs only, so it does not show this service's HTTP API, and it
// does not show the text of IAM policies. This script shows both, plus everything else the
// deployment made. It changes nothing and never prints a secret's value.
const fs = require('fs');
const path = require('path');
const { ApiGatewayV2Client, GetApiCommand, GetRoutesCommand, GetStagesCommand } = require('@aws-sdk/client-apigatewayv2');
const { LambdaClient, GetFunctionConfigurationCommand, GetPolicyCommand } = require('@aws-sdk/client-lambda');
const { IAMClient, ListRolePoliciesCommand, GetRolePolicyCommand } = require('@aws-sdk/client-iam');
const { DynamoDBClient, DescribeTableCommand, ScanCommand } = require('@aws-sdk/client-dynamodb');
const { S3Client, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const { SecretsManagerClient, DescribeSecretCommand } = require('@aws-sdk/client-secrets-manager');
const { CloudWatchLogsClient, DescribeLogGroupsCommand, DescribeMetricFiltersCommand } = require('@aws-sdk/client-cloudwatch-logs');
const { CloudWatchClient, DescribeAlarmsCommand } = require('@aws-sdk/client-cloudwatch');
const { SNSClient, ListSubscriptionsByTopicCommand } = require('@aws-sdk/client-sns');

const PROJECT = process.env.PROJECT_DIR || path.resolve(__dirname, '../../..');
const ENDPOINT = process.env.FLOCI_ENDPOINT || 'http://floci:4566';
const AWS = { region: 'us-east-1', endpoint: ENDPOINT, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } };
const BUCKETS = ['team07-meal-plan-web', 'team07-meal-plan-artifacts'];

const apigw = new ApiGatewayV2Client(AWS);
const lambda = new LambdaClient(AWS);
const iam = new IAMClient(AWS);
const dynamo = new DynamoDBClient(AWS);
const s3 = new S3Client({ ...AWS, forcePathStyle: true });
const secrets = new SecretsManagerClient(AWS);
const logs = new CloudWatchLogsClient(AWS);
const cloudwatch = new CloudWatchClient(AWS);
const sns = new SNSClient(AWS);

const printed = [];
const say = (text = '') => {
  console.log(text);
  printed.push(text);
};
const title = (text) => say(`\n== ${text} ${'='.repeat(Math.max(3, 76 - text.length))}`);
const item = (label, value) => say(`  ${label.padEnd(27)} ${value}`);
const nameOf = (arn) => String(arn || '').split(/[:/]/).pop();

// One failing section must not hide the others.
async function section(heading, show) {
  title(heading);
  try {
    await show();
  } catch (error) {
    say(`  (could not read this part: ${error.name || error.message})`);
  }
}

async function main() {
  const file = path.join(PROJECT, 'infra', 'floci', 'deploy', 'out', 'deployment.json');
  if (!fs.existsSync(file)) {
    say('Nothing deployed yet: double-click DEPLOY-FLOCI.bat first.');
    process.exit(1);
  }
  const deployed = JSON.parse(fs.readFileSync(file, 'utf8'));

  say('Meal Plan and Shopping List service: what is running on Floci');
  say(`Deployed ${deployed.deployedAt}, read live from ${ENDPOINT}`);

  await section('API Gateway (HTTP API)', async () => {
    const api = await apigw.send(new GetApiCommand({ ApiId: deployed.apiId }));
    item('Name', `${api.Name} (id ${api.ApiId}, ${api.ProtocolType})`);
    item('Address', deployed.api);
    const stages = await apigw.send(new GetStagesCommand({ ApiId: api.ApiId }));
    item('Stage', (stages.Items || []).map((stage) => `${stage.StageName}${stage.AutoDeploy ? ' (auto-deploy)' : ''}`).join(', '));
    const cors = api.CorsConfiguration || {};
    item('CORS origins', (cors.AllowOrigins || []).join(', ') || 'none');
    const routes = await apigw.send(new GetRoutesCommand({ ApiId: api.ApiId }));
    const keys = (routes.Items || []).map((route) => route.RouteKey).sort();
    item('Routes', `${keys.length}, all sent to the Lambda below:`);
    for (const key of keys) say(`      ${key}`);
  });

  await section('Lambda', async () => {
    const fn = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: nameOf(deployed.function) }));
    item('Function', `${fn.FunctionName} (${fn.Runtime}, ${fn.MemorySize} MB, ${fn.Timeout} s timeout)`);
    item('Handler', fn.Handler);
    item('Role', nameOf(fn.Role));
    const variables = (fn.Environment && fn.Environment.Variables) || {};
    item('Settings', 'secret values are never stored here, only the secret\'s NAME:');
    for (const [key, value] of Object.entries(variables).sort()) {
      const shown = /PASSWORD|TOKEN|PRIVATE/i.test(key) || (/SECRET/i.test(key) && !/_ID$/.test(key) && value !== 'test') ? '(hidden)' : value;
      say(`      ${key} = ${shown}`);
    }
    try {
      const policy = JSON.parse((await lambda.send(new GetPolicyCommand({ FunctionName: fn.FunctionName }))).Policy);
      for (const statement of policy.Statement || []) {
        const source = statement.Condition && statement.Condition.ArnLike && statement.Condition.ArnLike['AWS:SourceArn'];
        item('Who may call it', `${statement.Principal && (statement.Principal.Service || JSON.stringify(statement.Principal))}${source ? ` from ${source}` : ''}`);
      }
    } catch {
      item('Who may call it', '(no resource policy returned)');
    }
  });

  await section('IAM role and its least-privilege policy', async () => {
    const role = nameOf(deployed.role);
    item('Role', role);
    const names = await iam.send(new ListRolePoliciesCommand({ RoleName: role }));
    for (const policyName of names.PolicyNames || []) {
      const policy = await iam.send(new GetRolePolicyCommand({ RoleName: role, PolicyName: policyName }));
      item('Policy', policyName);
      const document = JSON.parse(decodeURIComponent(policy.PolicyDocument));
      for (const statement of document.Statement || []) {
        say(`      ${statement.Sid || ''}: ${statement.Effect} ${[].concat(statement.Action).join(', ')}`);
        for (const resource of [].concat(statement.Resource)) say(`          on ${resource}`);
      }
    }
  });

  await section('DynamoDB', async () => {
    for (const table of deployed.tables || []) {
      const info = await dynamo.send(new DescribeTableCommand({ TableName: table }));
      const keys = info.Table.KeySchema.map((key) => `${key.AttributeName} (${key.KeyType === 'HASH' ? 'partition' : 'sort'})`).join(' + ');
      const count = await dynamo.send(new ScanCommand({ TableName: table, Select: 'COUNT' }));
      item(table, `key ${keys}, ${count.Count} records, ${info.Table.BillingModeSummary ? info.Table.BillingModeSummary.BillingMode : 'on-demand'}`);
    }
  });

  await section('S3', async () => {
    for (const bucket of BUCKETS) {
      const objects = await s3.send(new ListObjectsV2Command({ Bucket: bucket }));
      const bytes = (objects.Contents || []).reduce((sum, object) => sum + (object.Size || 0), 0);
      const count = objects.KeyCount || (objects.Contents || []).length;
      item(bucket, `${count} ${count === 1 ? 'file' : 'files'}, ${(bytes / 1024).toFixed(0)} KB`);
    }
    item('Website', deployed.website);
  });

  await section('Secrets Manager', async () => {
    const secret = await secrets.send(new DescribeSecretCommand({ SecretId: deployed.secret }));
    item(secret.Name, `${secret.Description || ''} (the value is never printed)`);
  });

  await section('CloudWatch Logs, metric filters, alarms and SNS', async () => {
    for (const prefix of [deployed.logGroup, `/aws/lambda/${nameOf(deployed.function)}`]) {
      const groups = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: prefix }));
      for (const group of (groups.logGroups || []).filter((found) => found.logGroupName === prefix)) {
        item('Log group', `${group.logGroupName} (kept ${group.retentionInDays ? `${group.retentionInDays} days` : 'forever'})`);
      }
    }
    const filters = await logs.send(new DescribeMetricFiltersCommand({ logGroupName: deployed.logGroup }));
    for (const filter of filters.metricFilters || []) {
      const metric = filter.metricTransformations[0];
      item('Metric filter', `${filter.filterName}: ${filter.filterPattern} -> ${metric.metricNamespace}/${metric.metricName}`);
    }
    const alarms = await cloudwatch.send(new DescribeAlarmsCommand({ AlarmNamePrefix: 'recipe-organizer-' }));
    for (const alarm of alarms.MetricAlarms || []) {
      item('Alarm', `${alarm.AlarmName}: ${alarm.StateValue}, when ${alarm.MetricName} sum >= ${alarm.Threshold} in ${alarm.Period / 60} min -> ${nameOf((alarm.AlarmActions || [])[0])}`);
    }
    const subscriptions = await sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: deployed.alarmTopic }));
    item('SNS topic', `${nameOf(deployed.alarmTopic)} (${(subscriptions.Subscriptions || []).length} subscriptions)`);
  });

  // Recipe Library (Ahmed Shakib): its photo bucket, KMS key, secret, IAM statements, routes, alarms
  await require('./recipes').show({ section, item, AWS, deployed });

  say('');
  // the same text, kept for the report (the folder is git-ignored)
  const saved = path.join(PROJECT, 'infra', 'floci', 'deploy', 'out', 'show-on-floci.txt');
  fs.writeFileSync(saved, `${printed.join('\n')}\n`);
  console.log('Saved to infra\\floci\\deploy\\out\\show-on-floci.txt');
}

main().catch((error) => {
  console.error(`\nCould not read from Floci: ${error.message}`);
  console.error('Is Floci running? Double-click DEPLOY-FLOCI.bat (it starts Floci and deploys).');
  process.exit(1);
});
