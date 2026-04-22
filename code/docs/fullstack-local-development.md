# Full-Stack Local Development Guide

This guide explains how to run both the frontend and agent locally for rapid iteration on UI components and agent prompts without redeploying to AWS.

## Prerequisites

- The stack has been deployed at least once (`bash scripts/deploy.sh`) so that the Gateway, Memory, Cognito, and S3 resources exist in AWS
- AWS CLI v2 configured with credentials
- Node.js 18+
- Python 3.13+
- `agentcore` CLI installed (`pip install bedrock-agentcore`)

## Architecture

```
┌──────────────────────┐         ┌──────────────────────┐
│  Vite Dev Server     │  ws://  │  agentcore dev       │  <!-- nosemgrep: detect-insecure-websocket -->
│  localhost:5173      │────────►│  localhost:8080       │
│                      │         │                      │
│  React SPA           │         │  main_ws.py          │
│  (hot reload)        │         │  orchestrator.py     │
│                      │         │  agents/*.py         │
└──────────────────────┘         └──────┬───────────────┘
                                        │ HTTPS (deployed AWS)
                                        ▼
                                 ┌──────────────────────┐
                                 │  Gateway (MCP)       │
                                 │  Memory (STM/LTM)    │
                                 │  Bedrock (LLM)       │
                                 │  S3 (files)          │
                                 │  Cognito (OAuth)     │
                                 └──────────────────────┘
```

The frontend runs locally via Vite with hot module replacement. The agent runs locally via `agentcore dev`. Both connect to the deployed AWS resources (Gateway, Memory, Bedrock, S3) — only the compute is local.

## What You Can Iterate On Locally

| Change | Restart Required | Hot Reload |
|--------|-----------------|------------|
| React components, styling, layout | No | Yes (Vite HMR) |
| Agent system prompts | Yes (`agentcore dev`) | No |
| Agent tool logic (Python) | Yes (`agentcore dev`) | No |
| Orchestrator graph edges | Yes (`agentcore dev`) | No |
| SharedState schema | Yes (`agentcore dev`) | No |
| CDK infrastructure | No (requires `cdk deploy`) | No |

## Setup

### Step 1: Retrieve Deployed Resource Values

```bash
bash scripts/get-params.sh
```

Also get the CloudFormation outputs:

```bash
aws cloudformation describe-stacks --stack-name AgentCoreStrandsStack \
  --query "Stacks[0].Outputs" --output table
```

Note down these values — you'll need them for both the agent and frontend environment variables.

### Step 2: Add localhost to Cognito Callback URLs

The Cognito PKCE client only allows callbacks to the CloudFront domain by default. You need to add `http://localhost:5173` so the browser auth flow works locally.

In `cdk/stack.ts`, find the PKCE client callback URL section (around line 576) and add localhost:

```typescript
    // Use L1 escape hatch to add OAuth settings now that CloudFront domain is known
    const cfnPkceClient = pkceClient.node.defaultChild as cognito.CfnUserPoolClient;
    cfnPkceClient.allowedOAuthFlows = ["code"];
    cfnPkceClient.allowedOAuthFlowsUserPoolClient = true;
    cfnPkceClient.allowedOAuthScopes = ["openid", "email", "profile"];
    cfnPkceClient.callbackUrLs = [cloudFrontUrl, cloudFrontUrlSlash, "http://localhost:5173", "http://localhost:5173/"];
    cfnPkceClient.logoutUrLs = [cloudFrontUrl, cloudFrontUrlSlash, "http://localhost:5173", "http://localhost:5173/"];
```

Deploy the change:

```bash
bash scripts/deploy.sh
```

This is a one-time change. The localhost URLs are harmless in production (Cognito only redirects to URLs the client explicitly requests).

### Step 3: Add WebSocket URL Override to Frontend Config

Add `wsUrl` to the `AppConfig` interface in `code/ui-frontend/app/lib/config.ts`:

```typescript
export interface AppConfig {
  cognitoUserPoolId: string;
  cognitoClientId: string;
  cognitoDomain: string;
  awsRegion: string;
  runtimeArn: string;
  filesBucket: string;
  wsUrl: string;  // Optional: override WebSocket URL for local dev
}
```

Update the env var fallback in the `loadConfig` function in the same file:

```typescript
  cachedConfig = {
    cognitoUserPoolId: import.meta.env.VITE_COGNITO_USER_POOL_ID ?? '',
    cognitoClientId: import.meta.env.VITE_COGNITO_CLIENT_ID ?? '',
    cognitoDomain: import.meta.env.VITE_COGNITO_DOMAIN ?? '',
    awsRegion: import.meta.env.VITE_AWS_REGION ?? '',
    runtimeArn: import.meta.env.VITE_RUNTIME_ARN ?? '',
    filesBucket: import.meta.env.VITE_FILES_BUCKET ?? '',
    wsUrl: import.meta.env.VITE_WS_URL ?? '',
  };
```

### Step 4: Use the Override in WebSocketContext

In `code/ui-frontend/app/context/WebSocketContext.tsx`, update the `openConnection` function to check for the override URL. Find the line that builds the URL (inside `openConnection`):

```typescript
      const url = buildWebSocketUrl(region, runtimeArn);
```

Replace it with:

```typescript
      const configWsUrl = getConfig().wsUrl;
      const url = configWsUrl || buildWebSocketUrl(region, runtimeArn);
```

When `VITE_WS_URL` is set, the frontend connects to that URL directly. When empty (production), behavior is unchanged.

For local dev, `agentcore dev` does not require the Cognito bearer token subprotocol. The connection logic should skip the subprotocol auth when connecting to a local URL. Update the WebSocket constructor call in the same `openConnection` function:

```typescript
      // agentcore dev does not require bearer token auth
      const isLocalDev = url.startsWith('ws://localhost') || url.startsWith('ws://127.0.0.1');

      const ws = isLocalDev
        ? new WebSocket(wsUrl)
        : new WebSocket(wsUrl, [
            `base64UrlBearerAuthorization.${base64url}`,
            'base64UrlBearerAuthorization',
          ]);
```

Also skip the access token check for local dev. Find the early return that checks for `token`:

```typescript
      if (!token) {
        setStatus('error');
        ...
        return;
      }
```

Wrap it so local dev can proceed without a token:

```typescript
      const configWsUrl = getConfig().wsUrl;
      const isLocalDev = configWsUrl && (configWsUrl.startsWith('ws://localhost') || configWsUrl.startsWith('ws://127.0.0.1'));

      if (!token && !isLocalDev) {
        setStatus('error');
        setMessages((prev) => [
          ...prev,
          { id: nextId(), type: 'error', content: 'No access token available. Please sign in.', timestamp: Date.now() },
        ]);
        return;
      }
```

### Step 5: Add VITE_WS_URL to .env.example

Update `code/ui-frontend/.env.example`:

```
VITE_COGNITO_USER_POOL_ID=
VITE_COGNITO_CLIENT_ID=
VITE_COGNITO_DOMAIN=
VITE_AWS_REGION=
VITE_RUNTIME_ARN=
VITE_FILES_BUCKET=
VITE_WS_URL=
```

### Step 6: Create Local .env Files

Create `code/ui-frontend/.env.local` (git-ignored by Vite automatically):

```
VITE_COGNITO_USER_POOL_ID=<cognito/user-pool-id from get-params.sh>
VITE_COGNITO_CLIENT_ID=<cognito/pkce-client-id from get-params.sh>
VITE_COGNITO_DOMAIN=<domain from cognito/token-endpoint, e.g. xxx.auth.us-west-2.amazoncognito.com>
VITE_AWS_REGION=us-west-2
VITE_RUNTIME_ARN=<runtime/arn from get-params.sh>
VITE_FILES_BUCKET=<S3BucketName from CloudFormation outputs>
VITE_WS_URL=ws://localhost:8080/ws
```

## Running

### Terminal 1: Start the Agent

```bash
# Set environment variables for the agent
export GATEWAY_MCP_URL="<gateway/endpoint from get-params.sh>"
export GATEWAY_CLIENT_ID="<cognito/client-id from get-params.sh>"
export GATEWAY_CLIENT_SECRET_ARN="<from Secrets Manager: /agentcore/secrets/cognito-client-secret>"
export GATEWAY_TOKEN_ENDPOINT="<cognito/token-endpoint from get-params.sh>"
export GATEWAY_SCOPE="agentcore/gateway"
export AGENTCORE_MEMORY_ID="<memory/id from get-params.sh>"
export BEDROCK_MODEL_ID="us.anthropic.claude-sonnet-4-6"
export SYSTEM_PROMPT_BUCKET="<S3BucketName from CloudFormation outputs>"
export SYSTEM_PROMPT_PREFIX="runtime-strands_agent-systemprompts"
export AWS_REGION="us-west-2"

# Start the local agent server
cd code/agentcore-runtime/icode-agent
agentcore dev
```

The agent starts on `ws://localhost:8080/ws`.

### Terminal 2: Start the Frontend

```bash
cd code/ui-frontend
npm install
npx vite dev
```

The frontend starts on `http://localhost:5173`.

### Use It

1. Open `http://localhost:5173` in your browser
2. Sign in with your Cognito credentials (the same account you use on the deployed version)
3. Create or select a project
4. The frontend connects to `ws://localhost:8080/ws` instead of the deployed Runtime
5. The agent runs locally, calling deployed Gateway/Memory/Bedrock in AWS

## Iteration Workflows

### Changing a React Component

1. Edit the component file (e.g., `code/ui-frontend/app/components/chat/TextMessage.tsx`)
2. Save — Vite hot-reloads the change instantly in the browser
3. No restart needed

### Changing an Agent System Prompt

1. Edit the agent file (e.g., `code/agentcore-runtime/icode-agent/agents/inception/requirements_analysis.py`)
2. Stop `agentcore dev` (Ctrl+C)
3. Restart: `agentcore dev`
4. Refresh the browser and start a new project session to see the prompt change

### Changing Agent Tool Logic

1. Edit the tool file (e.g., `code/agentcore-runtime/icode-agent/tools/approval.py`)
2. Stop and restart `agentcore dev`
3. Test via the frontend or `wscat`:
   ```bash
   npx wscat -c ws://localhost:8080/ws
   ```

## Switching Between Local and Deployed

To switch back to the deployed Runtime, either:

- Remove or comment out `VITE_WS_URL` in your `.env.local` file and restart Vite
- Or delete `.env.local` entirely — the frontend falls back to `config.json` (production) or `.env` values

The deployed stack is completely unaffected. The `VITE_WS_URL` override only takes effect when the env var is set and non-empty.

## Frontend-Only Iteration (No Local Agent)

If you only need to iterate on UI components and don't need to change agent prompts:

1. Leave `VITE_WS_URL` empty (or don't set it)
2. Fill in the other `VITE_*` vars pointing at the deployed stack
3. Run `npx vite dev`
4. The frontend connects directly to the deployed Runtime in AWS
5. You get real agent responses while tweaking how they render

This requires the Cognito localhost callback URLs from Step 2.

## Troubleshooting

| Issue | Solution |
|-------|----------|
| `agentcore: command not found` | `pip install bedrock-agentcore` |
| Frontend shows "No access token" | Make sure `VITE_WS_URL` is set in `.env.local` (enables local dev mode which skips token check) |
| Cognito sign-in redirects to CloudFront | Add `http://localhost:5173` to PKCE client callback URLs (Step 2) |
| Agent can't connect to Gateway | Verify all `GATEWAY_*` env vars are set correctly. Run `bash scripts/get-params.sh` to get current values. |
| WebSocket connection refused | Make sure `agentcore dev` is running in Terminal 1 |
| Agent crashes on startup | Check that all env vars are exported. Common miss: `GATEWAY_CLIENT_SECRET_ARN` (get from Secrets Manager, not SSM) |
| Changes to agent not reflected | Restart `agentcore dev` after editing Python files |
| Vite port conflict | Use `npx vite dev --port 3000` and update `VITE_WS_URL` and Cognito callback URLs accordingly |

## What This Does NOT Change

- The `scripts/deploy.sh` flow is unchanged
- The CDK stack deploys identically (the localhost callback URLs are harmless in production)
- The `config.json` generated by CDK does not include `wsUrl` (it's only in the Vite env var fallback)
- The production frontend ignores `VITE_WS_URL` because it loads config from `/config.json` which doesn't have that field
- No new infrastructure, no new containers, no Docker required for local dev
