# WebSocket Message Protocol Reference

Complete reference for the WebSocket message protocol between the frontend SPA and the AgentCore Runtime agent.

## Connection

### URL Format

```
wss://bedrock-agentcore.{region}.amazonaws.com/runtimes/{runtimeArn}/ws
```

### Authentication

Browser clients pass the OAuth bearer token via the `Sec-WebSocket-Protocol` header using base64url encoding:

```
Sec-WebSocket-Protocol: base64UrlBearerAuthorization.{base64url(token)}
```

The token is a Cognito access token obtained via PKCE flow (browser) or client credentials flow (server).

### Session ID

Passed as a query parameter:

```
?X-Amzn-Bedrock-AgentCore-Runtime-Session-Id={sessionId}
```

Format: `{project_name}_{user_email}` with non-alphanumeric characters replaced by underscores. Must match `[a-zA-Z0-9][a-zA-Z0-9-_]*`.

### Handshake Sequence

```
1. Client opens WebSocket with auth subprotocol + session ID query param
2. Server accepts connection
3. Client sends init message (JSON):
   {"project_id": "my-project", "project_name": "My Project", "request": "Start workflow"}
4. Server sends greeting (approval_required or human_input_notify)
5. Bidirectional message exchange begins
```

## Inbound Messages (Client → Server)

All inbound messages are plain text strings (not JSON-wrapped).

| Context | Format | Example |
|---------|--------|---------|
| Init message | JSON string | `{"project_id":"proj","project_name":"My Project","request":"Start workflow"}` |
| Approval response | Plain text | `Approve & Continue` |
| Human input response | Plain text | `2` or `React with TypeScript` |
| Follow-up message | Plain text | `Build a REST API for user management` |

## Outbound Messages (Server → Client)

All outbound messages are JSON objects with a `type` field.

### `text_chunk`

Streaming text content from the agent. Multiple chunks accumulate into a single chat bubble.

```json
{"type": "text_chunk", "content": "Let me analyze your requirements..."}
```

- Sent frequently during agent reasoning
- Frontend accumulates consecutive chunks into one AI message bubble
- Content may contain markdown (headings, lists, code blocks, tables)
- May contain special tags: `[PROGRESS_BANNER]...[/PROGRESS_BANNER]`, `[STAGE_SUMMARY]...[/STAGE_SUMMARY]`

### `stage_start`

A new SDLC stage has begun execution.

```json
{"type": "stage_start", "node_id": "requirements_analysis"}
```

- `node_id`: one of the 13 stage identifiers (see Stage Identifiers below)
- Frontend updates the current stage badge

### `stage_complete`

An SDLC stage has finished execution.

```json
{"type": "stage_complete", "node_id": "requirements_analysis"}
```

### `approval_required`

An approval gate requiring user action. Rendered as clickable buttons.

```json
{
  "type": "approval_required",
  "stage": "Workflow Planning",
  "summary": "I've created an execution plan with 5 stages...",
  "options": ["Request Changes", "Approve & Continue"]
}
```

- `stage`: display name of the current stage
- `summary`: markdown-formatted summary text
- `options`: array of button labels the user can click
- Standard options: `["Request Changes", "Approve & Continue"]`
- Some gates add: `"Add Skipped Stages"`

### `human_input`

A question requiring free-text or numbered-option response. Rendered as a text input with prompt.

```json
{
  "type": "human_input",
  "prompt": "📚 **Requirements Analysis — Question 1 of 8**\n\nWhat is the target audience?\n\n**Options:**\n1. Internal team\n2. External customers\n3. Both\nX) Other — please describe\n\nPlease type the number of your choice, or type `X` and describe your response."
}
```

- `prompt`: markdown-formatted question text
- Frontend detects approval-style prompts (containing both "Approve & Continue" and "Request Changes") and converts them to `approval_required` for button rendering

### `human_input_notify`

Informational message from the agent (no response expected).

```json
{"type": "human_input_notify", "message": "✅ Project data cleared. Starting fresh!"}
```

### `artifact_updated`

A document artifact was created or updated in S3.

```json
{
  "type": "artifact_updated",
  "file_path": "my-project/aidlc-docs/inception/requirements/requirements.md",
  "presigned_url": "https://agentcore-files-123456789012-us-west-2.s3.us-west-2.amazonaws.com/..."
}
```

- `file_path`: S3 key (includes session prefix)
- `presigned_url`: short-lived S3 GET URL for fetching content (optional, may be absent on error)
- Frontend fetches content via the presigned URL and displays in the Document Viewer
- Internal files (audit logs, question files) are filtered out by the frontend

### `workflow_complete`

The SDLC workflow has finished all stages.

```json
{"type": "workflow_complete"}
```

- Frontend shows a green completion banner
- Input bar is disabled

### `error`

An error occurred during processing.

```json
{"type": "error", "message": "Workflow execution failed"}
```

## Stage Identifiers

Used in `stage_start` and `stage_complete` messages:

| Stage ID | Display Name | Phase |
|----------|-------------|-------|
| `workspace_detection` | Workspace Detection | Inception |
| `reverse_engineering` | Reverse Engineering | Inception |
| `requirements_analysis` | Requirements Analysis | Inception |
| `user_stories` | User Stories | Inception |
| `workflow_planning` | Workflow Planning | Inception |
| `application_design` | Application Design | Inception |
| `units_generation` | Units Generation | Inception |
| `functional_design` | Functional Design | Construction |
| `nfr_requirements` | NFR Requirements | Construction |
| `nfr_design` | NFR Design | Construction |
| `infrastructure_design` | Infrastructure Design | Construction |
| `code_generation` | Code Generation | Construction |
| `build_and_test` | Build & Test | Construction |

## Message Flow Examples

### Fresh Project Start

```
Client → Server: {"project_id":"todo-app","project_name":"Todo App","request":"Start workflow"}
Server → Client: {"type":"approval_required","stage":"Project Confirmation","summary":"👋 Welcome...","options":["Yes — let's build Todo App","No — ..."]}
Client → Server: Yes — let's build Todo App
Server → Client: {"type":"stage_start","node_id":"workspace_detection"}
Server → Client: {"type":"text_chunk","content":"Scanning workspace..."}
Server → Client: {"type":"text_chunk","content":"[STAGE_SUMMARY]..."}
Server → Client: {"type":"artifact_updated","file_path":"todo-app/aidlc-docs/aidlc-state.md","presigned_url":"..."}
Server → Client: {"type":"stage_complete","node_id":"workspace_detection"}
Server → Client: {"type":"stage_start","node_id":"requirements_analysis"}
...
```

### Approval Gate Flow

```
Server → Client: {"type":"text_chunk","content":"Here is the execution plan..."}
Server → Client: {"type":"artifact_updated","file_path":".../execution-plan.md","presigned_url":"..."}
Server → Client: {"type":"human_input","prompt":"**Please choose:**\n1. **Request Changes**...\n2. **Approve & Continue**..."}
Client → Server: 2
Server → Client: {"type":"text_chunk","content":"✅ Workflow Planning is complete..."}
Server → Client: {"type":"stage_complete","node_id":"workflow_planning"}
```

### Session Resume

```
Client → Server: {"project_id":"todo-app","project_name":"Todo App","request":"Start workflow"}
Server → Client: {"type":"approval_required","stage":"Session Recovery","summary":"👋 Welcome back...","options":["Resume — continue where I left off","Start Fresh — ..."]}
Client → Server: Resume — continue where I left off
Server → Client: {"type":"stage_start","node_id":"application_design"}
...
```

## Constraints

| Constraint | Value |
|-----------|-------|
| Max frame size | 32 KB |
| Default idle timeout | 900 seconds |
| Reconnection retries (frontend) | 3 with exponential backoff (1s, 2s, 4s) |
| Human input timeout | 600 seconds (10 minutes) |

## WebSocket Close Codes

| Code | Meaning |
|------|---------|
| 1000 | Normal closure |
| 1001 | Server shutting down or session timeout |
| 1008 | Authentication failed or token expired |
| 1009 | Message exceeded 32KB frame limit |
| 1011 | Internal server error |

## Source Files

- Message type definitions: `code/ui-frontend/app/types/ws-messages.ts`
- Stream adapter (server → client): `code/agentcore-runtime/icode-agent/tools/stream_adapter.py`
- WebSocket handler: `code/agentcore-runtime/icode-agent/main_ws.py`
- Frontend WebSocket context: `code/ui-frontend/app/context/WebSocketContext.tsx`
- Human input tool: `code/agentcore-runtime/icode-agent/tools/human_input.py`
