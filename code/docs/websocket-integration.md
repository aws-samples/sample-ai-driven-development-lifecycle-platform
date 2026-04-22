# WebSocket Integration Guide

This guide covers how to connect frontend and backend clients to the AgentCore Runtime via WebSocket. It includes the connection URL format, authentication methods, session management, message format, and example code for both Python and browser JavaScript clients.

## WebSocket URL Format

The AgentCore Runtime exposes a WebSocket endpoint at:

```
wss://bedrock-agentcore.{region}.amazonaws.com/runtimes/{agentRuntimeArn}/ws
```

Replace `{region}` with your AWS region (e.g. `us-west-2`) and `{agentRuntimeArn}` with the full Runtime ARN from the CloudFormation stack output `RuntimeArn`.

Example:

```
wss://bedrock-agentcore.us-west-2.amazonaws.com/runtimes/arn:aws:bedrock:us-west-2:123456789012:agent-runtime/abc123/ws
```

## Authentication Methods

AgentCore Runtime supports three authentication methods for WebSocket connections.

### 1. SigV4 Headers

Sign the WebSocket upgrade request using AWS Signature Version 4 headers. This is the standard approach for server-side clients with AWS credentials.

Use the `AgentCoreRuntimeClient` helper:

```python
from bedrock_agentcore.runtime_client import AgentCoreRuntimeClient

client = AgentCoreRuntimeClient(region_name="us-west-2")
connection = client.generate_ws_connection(agent_runtime_arn=RUNTIME_ARN)
```

`generate_ws_connection` returns a connection object with SigV4 authorization headers pre-applied.

### 2. SigV4 Pre-Signed URL

Generate a pre-signed WebSocket URL with SigV4 query parameters. Useful when you cannot set custom headers (e.g. some WebSocket client libraries).

```python
from bedrock_agentcore.runtime_client import AgentCoreRuntimeClient

client = AgentCoreRuntimeClient(region_name="us-west-2")
presigned_url = client.generate_presigned_url(agent_runtime_arn=RUNTIME_ARN)
# presigned_url contains ?X-Amz-Algorithm=...&X-Amz-Credential=...&X-Amz-Signature=...
```

### 3. OAuth 2.0 Bearer Token

Obtain an access token from the Cognito User Pool using the client credentials flow, then pass it to the WebSocket connection. This is the recommended approach for browser clients and third-party integrations.

```python
from bedrock_agentcore.runtime_client import AgentCoreRuntimeClient

client = AgentCoreRuntimeClient(region_name="us-west-2")
connection = client.generate_ws_connection_oauth(
    agent_runtime_arn=RUNTIME_ARN,
    access_token=access_token,
)
```

## Obtaining an OAuth Token (Client Credentials Flow)

To authenticate with OAuth, obtain an access token from the Cognito token endpoint using the client credentials grant:

```bash
curl -X POST "$TOKEN_ENDPOINT" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=client_credentials" \
  -d "client_id=$COGNITO_CLIENT_ID" \
  -d "client_secret=$CLIENT_SECRET" \
  -d "scope=agentcore/gateway"
```

The token endpoint URL follows the format:

```
https://{domain-prefix}.auth.{region}.amazoncognito.com/oauth2/token
```

You can retrieve the token endpoint from SSM Parameter Store at `{parameterStorePrefix}cognito/token-endpoint` (default: `/agentcore/cognito/token-endpoint`).

The client ID is available as a CloudFormation output (`CognitoClientId`) and the client secret is stored in Secrets Manager at `{parameterStorePrefix}secrets/cognito-client-secret`.

## Browser JavaScript OAuth Pattern

Browsers cannot set custom `Authorization` headers on WebSocket connections. Instead, pass the OAuth bearer token via the `Sec-WebSocket-Protocol` header using base64url encoding:

1. Base64url-encode the access token (no padding).
2. Prefix it with `base64UrlBearerAuthorization.`.
3. Pass the result as a WebSocket subprotocol.

```javascript
// Base64url-encode the token (no padding)
function base64UrlEncode(str) {
  return btoa(str)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const token = "eyJraWQiOi..."; // OAuth access token
const subprotocol = `base64UrlBearerAuthorization.${base64UrlEncode(token)}`;

const ws = new WebSocket(WS_URL, [subprotocol]);
```

The AgentCore service extracts the token from the subprotocol header and validates it against the Cognito User Pool.

## Session Management

### Session ID Header

Use the `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header to associate a WebSocket connection with a specific session. This enables memory continuity across multiple connections.

The session ID can be passed as:

- A request header during the WebSocket upgrade: `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: my-session-123`
- A URL query parameter: `wss://...?X-Amzn-Bedrock-AgentCore-Runtime-Session-Id=my-session-123`

If no session ID is provided, the Runtime creates a new session automatically.

### Stopping a Session

Use the `stop_runtime_session` API to explicitly stop a session and release resources. This is important for cost management — idle sessions consume resources until they time out.

```python
import boto3

client = boto3.client("bedrock-agent-runtime", region_name="us-west-2")
client.stop_runtime_session(
    agentRuntimeArn=RUNTIME_ARN,
    sessionId="my-session-123",
)
```

Sessions also expire automatically after the configured idle timeout (default: 900 seconds).

## Custom Headers

Pass custom headers to the Runtime using the `X-Amzn-Bedrock-AgentCore-Runtime-Custom-` prefix. Since WebSocket upgrade requests have limited header support, custom headers are passed as URL query parameters:

```
wss://bedrock-agentcore.{region}.amazonaws.com/runtimes/{arn}/ws?X-Amzn-Bedrock-AgentCore-Runtime-Custom-UserId=user-42&X-Amzn-Bedrock-AgentCore-Runtime-Custom-Tenant=acme
```

Custom headers must be included in the Runtime's `allowlistedHeaders` configuration in `cdk/config.ts` to be forwarded to the agent container.

## Message Format

### Sending a Request

Send a plain text message over the WebSocket connection. The Runtime forwards it to the agent's `@app.websocket` handler:

```json
"What files are in the projects folder?"
```

### Receiving Streaming Responses

The agent sends responses as JSON text frames with a `type` field. Responses arrive as multiple streaming chunks:

```json
{"type": "text_chunk", "content": "Let me check the projects folder for you..."}
```

```json
{"type": "text_chunk", "content": "I found the following files:\n- readme.md\n- config.json"}
```

Other message types include `stage_start`, `stage_complete`, `approval_required`, `human_input`, `human_input_notify`, `artifact_updated`, `workflow_complete`, and `error`. See `docs/websocket-message-protocol.md` for the complete message type reference.

The first message sent by the client after connection should be a JSON init message:

```json
{"project_id": "my-project", "project_name": "My Project", "request": "Start workflow"}
```

## Limits and Close Codes

### Frame Size Limit

WebSocket message frames are limited to 32KB. Messages exceeding this limit will be rejected. For large payloads, consider chunking the content or using S3 for file transfer.

### WebSocket Close Codes

| Code | Meaning | Description |
|------|---------|-------------|
| 1000 | Normal Closure | Connection closed cleanly after the session completes |
| 1001 | Going Away | Server is shutting down or the session timed out |
| 1008 | Policy Violation | Authentication failed or token expired |
| 1009 | Message Too Big | Message exceeded the 32KB frame size limit |
| 1011 | Internal Error | Unexpected server-side error during processing |

## Python Client Example

A complete Python client using `websocket-client`:

```python
import json
import ssl
import base64
import threading
import requests
import websocket

# --- Configuration ---
REGION = "us-west-2"
RUNTIME_ARN = "arn:aws:bedrock:us-west-2:123456789012:agent-runtime/abc123"
TOKEN_ENDPOINT = "https://your-domain.auth.us-west-2.amazoncognito.com/oauth2/token"
CLIENT_ID = "your-cognito-client-id"
CLIENT_SECRET = "your-cognito-client-secret"

# --- Step 1: Obtain OAuth token ---
token_response = requests.post(
    TOKEN_ENDPOINT,
    data={
        "grant_type": "client_credentials",
        "client_id": CLIENT_ID,
        "client_secret": CLIENT_SECRET,
        "scope": "agentcore/gateway",
    },
    headers={"Content-Type": "application/x-www-form-urlencoded"},
)
access_token = token_response.json()["access_token"]

# --- Step 2: Build WebSocket URL ---
ws_url = f"wss://bedrock-agentcore.{REGION}.amazonaws.com/runtimes/{RUNTIME_ARN}/ws"

# --- Step 3: Encode token for Sec-WebSocket-Protocol header ---
token_b64 = base64.urlsafe_b64encode(access_token.encode()).decode().rstrip("=")
subprotocol = f"base64UrlBearerAuthorization.{token_b64}"

# --- Step 4: Connect and send a message ---
done = threading.Event()


def on_open(ws):
    print("[connected]")
    ws.send("What tools do you have available?")


def on_message(ws, msg):
    print(f"[response] {msg}")


def on_error(ws, error):
    print(f"[error] {error}")


def on_close(ws, status_code, msg):
    print(f"[closed] status={status_code} reason={msg}")
    done.set()


ws = websocket.WebSocketApp(
    ws_url,
    on_open=on_open,
    on_message=on_message,
    on_error=on_error,
    on_close=on_close,
    subprotocol=[subprotocol],
)

ws_thread = threading.Thread(
    target=ws.run_forever,
    kwargs={"sslopt": {"cert_reqs": ssl.CERT_REQUIRED}},
)
ws_thread.daemon = True
ws_thread.start()

# Wait up to 30 seconds for the response
done.wait(timeout=30)
ws.close()
```

### Python Client with AgentCoreRuntimeClient

For server-side Python clients with AWS credentials, use the SDK helper:

```python
from bedrock_agentcore.runtime_client import AgentCoreRuntimeClient

REGION = "us-west-2"
RUNTIME_ARN = "arn:aws:bedrock:us-west-2:123456789012:agent-runtime/abc123"

client = AgentCoreRuntimeClient(region_name=REGION)

# Option A: SigV4 headers (default AWS credentials)
connection = client.generate_ws_connection(agent_runtime_arn=RUNTIME_ARN)

# Option B: Pre-signed URL
presigned_url = client.generate_presigned_url(agent_runtime_arn=RUNTIME_ARN)

# Option C: OAuth bearer token
connection = client.generate_ws_connection_oauth(
    agent_runtime_arn=RUNTIME_ARN,
    access_token="your-oauth-token",
)
```

## Browser JavaScript Client Example

A complete browser JavaScript client:

```javascript
// --- Configuration ---
const REGION = "us-west-2";
const RUNTIME_ARN = "arn:aws:bedrock:us-west-2:123456789012:agent-runtime/abc123";
const TOKEN_ENDPOINT =
  "https://your-domain.auth.us-west-2.amazoncognito.com/oauth2/token";
const CLIENT_ID = "your-cognito-client-id";
const CLIENT_SECRET = "your-cognito-client-secret";

// --- Step 1: Obtain OAuth token ---
async function getAccessToken() {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      scope: "agentcore/gateway",
    }),
  });
  const data = await response.json();
  return data.access_token;
}

// --- Step 2: Base64url-encode the token ---
function base64UrlEncode(str) {
  return btoa(str)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// --- Step 3: Connect via WebSocket ---
async function connectToAgent(message) {
  const accessToken = await getAccessToken();
  const subprotocol = `base64UrlBearerAuthorization.${base64UrlEncode(accessToken)}`;
  const wsUrl = `wss://bedrock-agentcore.${REGION}.amazonaws.com/runtimes/${RUNTIME_ARN}/ws`;

  const ws = new WebSocket(wsUrl, [subprotocol]);

  ws.onopen = () => {
    console.log("[connected]");
    ws.send(message);
  };

  ws.onmessage = (event) => {
    console.log("[response]", event.data);
    // Parse typed JSON messages
    try {
      const data = JSON.parse(event.data);
      if (data.type === "text_chunk") {
        document.getElementById("output").textContent += data.content;
      }
    } catch {
      document.getElementById("output").textContent += event.data;
    }
  };

  ws.onerror = (event) => {
    console.error("[error]", event);
  };

  ws.onclose = (event) => {
    console.log(`[closed] code=${event.code} reason=${event.reason}`);
  };

  return ws;
}

// Usage
connectToAgent("What tools do you have available?");
```

> **Security note:** The example above includes the client secret in browser code for demonstration purposes. In production, obtain the OAuth token from your backend server and pass only the access token to the browser. Never expose client secrets in frontend code.

## Session Management with JavaScript

To maintain session continuity across reconnections, pass a session ID as a query parameter:

```javascript
const sessionId = "my-session-123";
const wsUrl = `wss://bedrock-agentcore.${REGION}.amazonaws.com/runtimes/${RUNTIME_ARN}/ws?X-Amzn-Bedrock-AgentCore-Runtime-Session-Id=${sessionId}`;

const ws = new WebSocket(wsUrl, [subprotocol]);
```

To stop a session from the backend (e.g. via a Node.js server):

```javascript
import {
  BedrockAgentRuntimeClient,
  StopRuntimeSessionCommand,
} from "@aws-sdk/client-bedrock-agent-runtime";

const client = new BedrockAgentRuntimeClient({ region: "us-west-2" });
await client.send(
  new StopRuntimeSessionCommand({
    agentRuntimeArn: RUNTIME_ARN,
    sessionId: "my-session-123",
  })
);
```

## Quick Reference

| Item | Value |
|------|-------|
| WebSocket URL | `wss://bedrock-agentcore.{region}.amazonaws.com/runtimes/{arn}/ws` |
| Auth methods | SigV4 headers, SigV4 pre-signed URL, OAuth 2.0 bearer token |
| Browser auth | `Sec-WebSocket-Protocol: base64UrlBearerAuthorization.{base64url-token}` |
| Session header | `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` |
| Custom header prefix | `X-Amzn-Bedrock-AgentCore-Runtime-Custom-` |
| Max frame size | 32KB |
| Default idle timeout | 900 seconds |
| Stop session API | `stop_runtime_session` |
