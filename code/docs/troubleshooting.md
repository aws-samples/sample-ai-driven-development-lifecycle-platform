# Troubleshooting Guide

This guide covers common issues you may encounter when deploying and running the AgentCore Strands stack, along with solutions and diagnostic steps.

## CDK Deployment Failures

### CDK Bootstrap Not Run

**Symptom:** `cdk deploy` fails with an error about a missing CDKToolkit stack or S3 staging bucket.

```
Error: This stack uses assets, so the toolkit stack must be deployed to the environment
```

**Solution:** Bootstrap CDK in your target account and region:

```bash
npx cdk bootstrap aws://ACCOUNT_ID/REGION
```

Replace `ACCOUNT_ID` and `REGION` with your values. You only need to do this once per account/region pair.

### Insufficient IAM Permissions

**Symptom:** `cdk deploy` fails with `AccessDenied` or `is not authorized to perform` errors.

```
User: arn:aws:iam::123456789012:user/dev is not authorized to perform: cloudformation:CreateStack
```

**Solution:** The deploying principal needs permissions for all services used by the stack:

- CloudFormation (create/update/delete stacks)
- Cognito (create user pools, app clients)
- S3 (create buckets, put objects)
- Lambda (create functions, manage permissions)
- IAM (create roles, attach policies)
- SSM (create parameters)
- Secrets Manager (create secrets)
- Bedrock AgentCore (create runtimes, gateways, memory)
- CloudWatch Logs and X-Ray (for Transaction Search setup)

If using an IAM user or role with limited permissions, ask your administrator to grant the necessary policies. For development, `AdministratorAccess` works but is not recommended for production.

### AgentCore Not Available in Region

**Symptom:** CDK synth or deploy fails with errors about unknown resource types or unsupported services.

```
Resource type 'AWS::Bedrock::AgentCoreRuntime' is not supported in this region
```

**Solution:** Bedrock AgentCore is available in select regions. Verify your `awsRegion` in `cdk/config.ts` is a supported region. Check the [AWS Regional Services List](https://aws.amazon.com/about-aws/global-infrastructure/regional-product-services/) for current availability.

### CDK Version Mismatch

**Symptom:** TypeScript compilation errors or construct API mismatches after updating dependencies.

```
error TS2345: Argument of type '...' is not assignable to parameter of type '...'
```

**Solution:** All CDK packages must be on the same version. Check `cdk/package.json` — versions are pinned for this reason. If you updated one package, update all CDK packages to the same version:

```bash
cd cdk
npm install
```

### S3 Bucket Name Already Exists

**Symptom:** Deploy fails because the S3 bucket name is already taken globally.

```
BucketAlreadyExists: The requested bucket name is not available
```

**Solution:** S3 bucket names are globally unique. Change the `s3.bucketNamePrefix` in `cdk/config.ts`:

```typescript
s3: {
  bucketNamePrefix: "my-unique-prefix",
  // ...
},
```


## AgentCore Runtime Issues

### Container Build Failures

**Symptom:** `cdk deploy` fails during the Docker image build step for the agent container.

```
Error: docker build failed with exit code 1
```

**Common causes and fixes:**

1. **Docker not running:** Make sure Docker Desktop (or the Docker daemon) is running.

   ```bash
   docker info
   ```

2. **Python dependency resolution failure:** A dependency in `pyproject.toml` may not be available. Check `code/agentcore-runtime/icode-agent/pyproject.toml` and verify all packages exist on PyPI.

   ```bash
   pip install --dry-run code/agentcore-runtime/icode-agent
   ```

3. **Disk space:** Docker builds can fail silently when disk space is low. Free up space or prune unused images:

   ```bash
   docker system prune -a
   ```

### WebSocket Connection Errors

**Symptom:** Clients cannot connect to the Runtime WebSocket endpoint, or connections drop immediately.

```
WebSocket connection to 'wss://...' failed: Error during WebSocket handshake
```

**Possible causes:**

1. **Invalid authentication token:** The JWT or OAuth token is expired, malformed, or issued by the wrong Cognito User Pool. See the [Authentication Issues](#authentication-issues) section below.

2. **Wrong WebSocket URL:** The URL format must be:
   ```
   wss://bedrock-agentcore.{region}.amazonaws.com/runtimes/{runtimeArn}/ws
   ```
   Retrieve the Runtime ARN from the stack outputs:
   ```bash
   ./scripts/get-params.sh
   ```

3. **Runtime not ready:** After deployment, the Runtime may take a few minutes to become available. Check the Runtime status in the AWS console under Bedrock > AgentCore > Runtimes.

4. **Network/VPC issues:** If `vpc.enabled: true`, ensure the VPC has NAT gateways or VPC endpoints for Bedrock, S3, Secrets Manager, and SSM. The Runtime needs outbound internet access to reach these services.

### Runtime Timeout or Slow Responses

**Symptom:** Agent responses are very slow or the WebSocket connection times out.

**Possible causes:**

1. **Bedrock model throttling:** You may be hitting Bedrock API rate limits. Check CloudWatch metrics for `ThrottlingException` errors. Request a quota increase through the AWS console if needed.

2. **Cold start:** The first invocation after deployment or a period of inactivity may be slower while the container initializes. Subsequent requests should be faster.

3. **MCP Gateway latency:** If the agent uses many tools, the Gateway tool discovery and invocation adds latency. Check Gateway CloudWatch logs for slow tool calls.

4. **Memory service latency:** AgentCore Memory operations (read/write) add overhead per invocation. If memory is not needed, you can remove the `session_manager` from the agent configuration.

### Container Crashes at Startup

**Symptom:** The Runtime shows as unhealthy or keeps restarting.

**Check the container logs in CloudWatch:**

```bash
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" \
  --filter-pattern "ERROR"
```

**Common causes:**

1. **Missing environment variables:** The agent requires all environment variables listed in the stack. If any are missing, `main_ws.py` raises a `KeyError` at startup. Verify with:
   ```bash
   ./scripts/get-params.sh
   ```

2. **Secrets Manager access denied:** The Runtime role may not have permission to read the Cognito client secret. Check the IAM role policies attached to the Runtime.

3. **OpenTelemetry instrumentation failure:** If `aws-opentelemetry-distro` fails to initialize, the container may crash. Check logs for OTel-related errors. As a workaround, you can change the Dockerfile CMD to skip instrumentation:
   ```dockerfile
   CMD ["python", "-m", "main_ws"]
   ```

## Authentication Issues

### Cognito Token Errors

**Symptom:** `401 Unauthorized` or `403 Forbidden` when connecting to the Runtime or Gateway.

**Verify your token is valid:**

```bash
# Get a fresh token
TOKEN=$(curl -s -X POST \
  "$(aws ssm get-parameter --name /agentcore/cognito/token-endpoint --query 'Parameter.Value' --output text)" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -u "CLIENT_ID:CLIENT_SECRET" \
  -d "grant_type=client_credentials&scope=agentcore/gateway" \
  | jq -r '.access_token')

echo "$TOKEN"
```

If the token request fails, check:

1. **Client ID and secret:** Retrieve the client ID from SSM and the secret from Secrets Manager:
   ```bash
   aws ssm get-parameter --name /agentcore/cognito/client-id --query 'Parameter.Value' --output text
   aws secretsmanager get-secret-value --secret-id /agentcore/secrets/cognito-client-secret --query 'SecretString' --output text
   ```

2. **Token endpoint URL:** Verify the endpoint is correct:
   ```bash
   aws ssm get-parameter --name /agentcore/cognito/token-endpoint --query 'Parameter.Value' --output text
   ```

3. **OAuth scope:** The scope must match exactly: `agentcore/gateway`. A mismatch causes a `400 Bad Request` from Cognito.

### OAuth Flow Failures

**Symptom:** The agent fails to obtain an OAuth token at startup, preventing Gateway communication.

```
urllib.error.HTTPError: HTTP Error 400: Bad Request
```

**Check these in order:**

1. **Secrets Manager ARN:** The `GATEWAY_CLIENT_SECRET_ARN` environment variable must point to a valid secret. Verify the secret exists:
   ```bash
   aws secretsmanager describe-secret --secret-id /agentcore/secrets/cognito-client-secret
   ```

2. **Cognito domain:** The User Pool must have a domain configured. The stack creates one automatically, but if it was deleted manually, the token endpoint won't work. Check in the Cognito console under App integration > Domain name.

3. **Resource server and scopes:** The `agentcore/gateway` scope must be registered on the Cognito resource server. Verify in the Cognito console under App integration > Resource servers.

### Expired Credentials

**Symptom:** The agent works initially but starts failing after ~1 hour with authentication errors.

**Cause:** Cognito access tokens expire after 1 hour by default. The agent obtains a token once per WebSocket session via `OAuthProvider.get_access_token()` in `main_ws.py` and does not refresh it.

**Solution for long-running sessions:**

1. Implement token refresh logic in `tools/oauth_provider.py` that re-obtains a token before expiry.
2. Or restart the Runtime session periodically — each new WebSocket connection triggers a fresh `OAuthProvider.get_access_token()` call.


## Gateway and Lambda Issues

### Lambda Invocation Errors

**Symptom:** The agent reports tool invocation failures or the Gateway returns errors when calling tools.

**Check Lambda logs:**

```bash
aws logs filter-log-events \
  --log-group-name "/aws/lambda/agentcore-file-tools" \
  --filter-pattern "ERROR"
```

**Common causes:**

1. **Lambda timeout:** The default timeout is 30 seconds. If S3 operations are slow (large files), increase `lambda.timeoutSeconds` in `cdk/config.ts` and redeploy.

2. **Missing BUCKET_NAME:** The Lambda requires the `BUCKET_NAME` environment variable. If it's missing, the handler raises `RuntimeError` at cold start. Verify the Lambda configuration in the AWS console.

3. **Lambda memory:** For large file operations, 256MB may not be enough. Increase `lambda.memorySize` in `cdk/config.ts`.

### S3 Permission Issues

**Symptom:** Lambda returns `"isError": true` with `AccessDenied` messages when reading or writing files.

```json
{"content": [{"text": "Failed to write file: An error occurred (AccessDenied)..."}], "isError": true}
```

**Solution:** The CDK stack grants the Lambda read/write access to the S3 bucket. If you see permission errors:

1. Verify the Lambda execution role has `s3:GetObject` and `s3:PutObject` permissions on the correct bucket.
2. Check that the `BUCKET_NAME` environment variable matches the actual bucket created by the stack.
3. If the bucket has a bucket policy that denies access, review and update it.

```bash
# Check the bucket name
aws cloudformation describe-stacks \
  --stack-name AgentCoreStrandsStack \
  --query "Stacks[0].Outputs[?OutputKey=='S3BucketName'].OutputValue" \
  --output text
```

### Tool Schema Mismatches

**Symptom:** The agent tries to call a tool but the Gateway returns an error about unknown tools or invalid input.

**Possible causes:**

1. **Tool name mismatch:** The tool names in the Gateway schema (`cdk/stack.ts`) must match exactly what the Lambda handler expects. The six registered tools are `create_folder`, `read_file`, `write_file`, `list_files`, `get_presigned_url`, and `delete_folder`.

2. **Input schema mismatch:** If you modified the tool schema in the CDK stack but didn't update the Lambda handler (or vice versa), the input fields won't match. Both sides must agree on field names and types.

3. **Gateway target not registered:** After adding a new Lambda target, you must redeploy the stack. The Gateway discovers tools from registered targets only.

**Verify registered tools:**

Check the Gateway configuration in the AWS console under Bedrock > AgentCore > Gateways, or look at the synthesized CloudFormation template:

```bash
cd cdk && npx cdk synth | grep -A 20 "ToolSchema"
```

### Gateway Connection Failures from Agent

**Symptom:** The agent logs show MCP client connection errors to the Gateway.

```
ConnectionError: Failed to connect to gateway MCP endpoint
```

**Check:**

1. **Gateway URL:** Verify `GATEWAY_MCP_URL` is set correctly:
   ```bash
   aws ssm get-parameter --name /agentcore/gateway/endpoint --query 'Parameter.Value' --output text
   ```

2. **OAuth token:** The agent needs a valid OAuth token to authenticate with the Gateway. See [Authentication Issues](#authentication-issues).

3. **Gateway status:** Check that the Gateway is active in the AWS console under Bedrock > AgentCore > Gateways.

## Using CloudWatch for Diagnostics

### Viewing Runtime Logs

Agent container logs are sent to CloudWatch Logs. Find them under the log group for your Runtime:

```bash
# List recent log events
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" \
  --start-time $(date -d '1 hour ago' +%s000 2>/dev/null || date -v-1H +%s000) \
  --filter-pattern "ERROR"
```

For all logs (not just errors):

```bash
aws logs tail "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" --follow
```

### Viewing Lambda Logs

Lambda function logs are in their own log group:

```bash
aws logs tail "/aws/lambda/agentcore-file-tools" --follow
```

### Using CloudWatch Transaction Search

Transaction Search lets you trace requests end-to-end across the Runtime, Gateway, and Lambda. The `scripts/enable-transaction-search.sh` script sets this up during deployment.

**To search for traces:**

1. Open the [CloudWatch console](https://console.aws.amazon.com/cloudwatch/).
2. Navigate to **X-Ray traces** > **Transaction Search**.
3. Filter by time range and service name to find traces for your agent invocations.
4. Click on a trace to see the full request flow: Runtime → Gateway → Lambda → S3.

**If Transaction Search shows no data:**

1. Verify the setup script ran successfully:
   ```bash
   ./scripts/enable-transaction-search.sh
   ```

2. Check that the CloudWatch Logs resource policy exists:
   ```bash
   aws logs describe-resource-policies --query "resourcePolicies[?policyName=='XRayCloudWatchLogsAccess']"
   ```

3. Verify the trace segment destination is set to CloudWatch Logs:
   ```bash
   aws xray get-trace-segment-destination
   ```

4. Confirm the agent container is using OpenTelemetry instrumentation. The Dockerfile CMD should be:
   ```dockerfile
   CMD ["opentelemetry-instrument", "python", "-m", "main_ws"]
   ```

### CloudWatch Metrics to Monitor

Key metrics to watch for operational health:

| Metric | Namespace | What It Tells You |
|--------|-----------|-------------------|
| `Invocations` | AWS/Lambda | Number of Lambda tool invocations |
| `Errors` | AWS/Lambda | Lambda execution errors |
| `Duration` | AWS/Lambda | Lambda execution time |
| `Throttles` | AWS/Lambda | Lambda throttling events |
| `ModelInvocationCount` | AWS/Bedrock | Bedrock model calls |
| `ModelLatency` | AWS/Bedrock | Bedrock response time |

### Setting Up Alarms

Create a CloudWatch alarm for Lambda errors to get notified of tool failures:

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "AgentCore-Lambda-Errors" \
  --metric-name Errors \
  --namespace AWS/Lambda \
  --dimensions Name=FunctionName,Value=agentcore-file-tools \
  --statistic Sum \
  --period 300 \
  --threshold 5 \
  --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 \
  --alarm-actions "arn:aws:sns:REGION:ACCOUNT:my-topic"
```

## Quick Diagnostic Checklist

When something isn't working, run through these steps:

1. **Check stack outputs** — verify all resources were created:
   ```bash
   ./scripts/get-params.sh
   ```

2. **Check Runtime status** — confirm the Runtime is active in the AWS console.

3. **Check logs** — look for errors in both Runtime and Lambda CloudWatch log groups.

4. **Check authentication** — try obtaining a fresh Cognito token manually.

5. **Check connectivity** — if using VPC mode, verify network configuration allows outbound access.

6. **Check Transaction Search** — trace a request end-to-end to identify where it fails.
