# Architecture Decision Records

This document captures key architectural decisions made in the project, their context, and rationale. Each ADR follows the format: Context → Decision → Rationale → Consequences.

## ADR-001: Strands GraphBuilder for Agent Orchestration

**Context:** The system needs to orchestrate 13 specialist agents through a multi-stage SDLC workflow with conditional routing, per-unit loops, and session resumption.

**Decision:** Use the Strands Agent SDK `GraphBuilder` to construct a directed graph with conditional edges.

**Rationale:**
- Strands is the native SDK for Bedrock AgentCore, providing first-class integration with Runtime, Gateway, and Memory
- `GraphBuilder` supports conditional edges via Python callables that read SharedState at evaluation time
- The graph model naturally represents the SDLC workflow with its branching (brownfield vs greenfield) and looping (per-unit construction)
- Strands provides `stream_async` for real-time WebSocket streaming of agent output

**Consequences:**
- Session persistence via AgentCore Memory does not work on graph nodes (only single-agent usage) — see comment in `orchestrator.py`, line 485
- Graph conditions are closures over SharedState, which means state must be a mutable dict (not an immutable dataclass)
- Max node executions must be set explicitly (100) to prevent infinite loops in the per-unit cycle

**Source:** `code/agentcore-runtime/icode-agent/orchestrator.py`

## ADR-002: MCP Protocol for Gateway Communication

**Context:** The agent needs to invoke tools (file operations, future custom tools) hosted on Lambda functions. Two options: direct Lambda invocation via boto3, or MCP protocol via the AgentCore Gateway.

**Decision:** Use the AgentCore Gateway with MCP protocol for all tool invocations.

**Rationale:**
- The Gateway provides semantic search for tool discovery — agents find tools by description, not by hardcoded names
- New tools can be added by registering Lambda targets on the Gateway without modifying agent code
- The Gateway handles OAuth authorization, so tool access is centrally controlled
- MCP is a standard protocol, making the system interoperable with other MCP-compatible clients
- The Gateway provides built-in logging and observability for all tool calls

**Consequences:**
- Adds latency compared to direct Lambda invocation (Gateway routing + OAuth token exchange)
- Tool names are namespaced by target (e.g., `file-operations___read_file`), requiring a translation layer (`tools/gateway.py`)
- The agent depends on Gateway availability — if the Gateway is down, no tools work
- OAuth tokens expire after 1 hour, requiring token management for long sessions

**Source:** `code/agentcore-runtime/icode-agent/tools/gateway.py`, `cdk/stack.ts` (Gateway section)

## ADR-003: Plain Dict for SharedState

**Context:** SharedState flows through all 13 agents and must be serializable, resumable, and extensible. Options: typed dataclass, Pydantic model, or plain dict.

**Decision:** Use a plain Python dictionary for SharedState.

**Rationale:**
- Strands `invocation_state` is typed as `dict` — using a custom class would require conversion at every boundary
- Plain dicts are trivially serializable to markdown (the persistence format)
- New keys can be added without schema migration — important during rapid development
- Validation is handled by `validate_shared_state()` which checks structure without enforcing a class hierarchy
- Private runtime keys (`_mcp_client`, `_session_id`) are easily excluded from serialization by convention

**Consequences:**
- No compile-time type safety — typos in key names cause runtime errors
- No IDE autocompletion for state keys
- Validation is opt-in (only called during state loading, not on every write)
- The `_compat.py` module exists solely to handle the dict-vs-ToolContext ambiguity

**Source:** `code/agentcore-runtime/icode-agent/shared_state.py`

## ADR-004: Markdown for State Persistence

**Context:** SharedState must be persisted to S3 for session resumption. Options: JSON, YAML, pickle, or markdown.

**Decision:** Persist SharedState as a human-readable markdown file (`aidlc-state.md`).

**Rationale:**
- Markdown is human-readable — developers and users can inspect state directly in S3 or the Document Viewer
- The state file doubles as documentation of the session's progress
- Markdown parsing is simple (line-by-line with regex) and doesn't require schema versioning
- The Document Viewer already renders markdown, so the state file is viewable in the frontend
- Checkboxes (`- [x]` / `- [ ]`) provide a visual progress indicator

**Consequences:**
- Parsing is fragile — the `_markdown_to_state` function uses regex and line matching, which can break if the format changes
- Not all SharedState fields are round-trippable (e.g., `audit_buffer` list items, nested `construction` artifacts)
- No schema validation on the markdown format itself — corrupted files fall back to fresh state with a warning
- JSON would be more robust for machine-to-machine serialization but less readable

**Source:** `code/agentcore-runtime/icode-agent/tools/state.py` (`_state_to_markdown`, `_markdown_to_state`)

## ADR-005: S3 for All File Storage

**Context:** The system needs to store SDLC artifacts (markdown documents, code files), system prompts, and session state. Options: S3, EFS, DynamoDB, or local filesystem.

**Decision:** Use a single S3 bucket for all file storage, with session-prefixed keys.

**Rationale:**
- S3 is serverless, highly durable (11 nines), and requires no capacity planning
- The AgentCore Runtime container is ephemeral — local filesystem doesn't persist across sessions
- S3 key prefixes (`{session_id}/aidlc-docs/...`) provide natural session isolation
- Presigned URLs enable direct browser access to artifacts without a proxy Lambda
- The same bucket serves three purposes: file operations, system prompts, and SPA hosting (under `/web`)

**Consequences:**
- No file locking — concurrent writes to the same key overwrite silently
- S3 is eventually consistent for overwrite PUTs (though strongly consistent for new objects since 2020)
- No versioning enabled by default — accidental overwrites are permanent
- Listing files requires prefix-based queries (no directory semantics)
- The Lambda handler must handle S3 `NoSuchKey` errors gracefully

**Source:** `cdk/stack.ts` (S3 Bucket section), `code/agentcore-gateway/lambda-tools/handler.py`

## ADR-006: Auto-Confirm Lambda for Cognito

**Context:** Cognito requires email verification by default. For development and demo environments, this adds friction to the onboarding flow.

**Decision:** Use a pre-signup Lambda trigger that auto-confirms users and auto-verifies email addresses.

**Rationale:**
- Eliminates the email verification step for faster dev/demo onboarding
- The Lambda is simple (5 lines of inline JavaScript) and adds no operational complexity
- Users can sign up and immediately sign in without checking email

**Consequences:**
- Any email address can be used to create an account, including fake or disposable addresses
- No protection against account enumeration or spam registrations
- Not suitable for production without additional controls (CAPTCHA, rate limiting, or removing the trigger)
- The trigger is defined inline in the CDK stack, making it easy to remove for production

**Source:** `cdk/stack.ts`, lines 48–58

## ADR-007: Memory Created Before Gateway (Dependency Ordering)

**Context:** During CDK deployment, if the Gateway creation fails and triggers a rollback, the Memory resource might still be in `CREATING` state, causing the rollback to fail as well.

**Decision:** Add an explicit dependency so Memory is created before Gateway, and Gateway creation waits for Memory to leave the `CREATING` transitional state.

**Rationale:**
- AgentCore resources have transitional states (`CREATING`, `DELETING`) during which they cannot be modified or deleted
- If Gateway creation fails and CloudFormation tries to roll back by deleting Memory, the delete fails if Memory is still `CREATING`
- Creating Memory first ensures it reaches `ACTIVE` state before Gateway creation begins
- This ordering is enforced via `this.gateway.node.addDependency(this.memory)` in the CDK stack

**Consequences:**
- Deployment is slightly slower (Memory must finish creating before Gateway starts)
- The dependency is not obvious from the resource definitions alone — the comment in `stack.ts` (line 207) explains the reasoning

**Source:** `cdk/stack.ts`, line 207

## ADR-008: Agent-Local Tools Alongside Gateway Tools

**Context:** Some operations (state management, approval gates, human input, audit logging) need direct access to SharedState or WebSocket connections. Gateway tools only receive flat input dicts.

**Decision:** Maintain two tool surfaces: Gateway tools (Lambda-backed, for external operations) and agent-local tools (Python `@tool` functions, for internal operations).

**Rationale:**
- Gateway tools are isolated in Lambda and cannot access SharedState or WebSocket connections
- Agent-local tools run in the same process as the agent and have direct access to `invocation_state`
- Approval gates, human input, and state persistence require synchronous access to SharedState and the WebSocket connection
- The `tools/_compat.py` module provides a consistent interface for accessing state from both tool types
- Gateway tools benefit from Lambda isolation (separate IAM role, timeout, memory limits)

**Consequences:**
- Two different patterns for tool development (Lambda handler vs `@tool` decorator)
- Agent-local tools are not discoverable via Gateway semantic search — they must be explicitly registered in agent `TOOLS` lists
- Testing patterns differ: Lambda tools are tested with mock events, agent-local tools with mock ToolContext
- The `tools/file_ops.py` module bridges the gap by providing a Pythonic API that internally calls Gateway tools

**Source:** `code/agentcore-runtime/icode-agent/tools/` (all modules), `docs/guide-creating-new-tools.md`

## ADR-009: Client-Side Project Storage

**Context:** The frontend needs to store project metadata (name, description, type). Options: backend API with DynamoDB, S3 metadata, or browser localStorage.

**Decision:** Store project metadata in browser `localStorage` keyed by Cognito user sub.

**Rationale:**
- Avoids building a backend CRUD API for project management
- Simplifies the initial implementation — no additional infrastructure needed
- Projects are lightweight metadata (name, description, type, creation date)
- The actual project data (SDLC artifacts, code) lives in S3 keyed by project ID

**Consequences:**
- Projects are not synced across devices or browsers
- Clearing browser data deletes all project metadata
- No server-side backup of project lists
- No sharing or collaboration features possible without a backend
- This is a known trade-off for the MVP — a backend API should be added for production use

**Source:** `code/ui-frontend/app/components/landingPage.tsx`, lines 30–40

## ADR-010: OpenTelemetry for Distributed Tracing

**Context:** The system spans multiple services (Runtime container, Gateway, Lambda, S3, Bedrock). End-to-end request tracing is needed for debugging and performance analysis.

**Decision:** Use OpenTelemetry auto-instrumentation via `aws-opentelemetry-distro` with traces sent to X-Ray/CloudWatch.

**Rationale:**
- OpenTelemetry is the industry standard for distributed tracing
- `aws-opentelemetry-distro` provides zero-code instrumentation for boto3, HTTP, and other libraries
- X-Ray Transaction Search enables end-to-end trace visualization across all services
- The Dockerfile CMD (`opentelemetry-instrument python -m main_ws`) requires no code changes
- CloudWatch integration provides a single pane of glass for logs, metrics, and traces

**Consequences:**
- Adds startup latency (OTel agent initialization)
- Trace sampling at 100% (default) generates significant CloudWatch costs at scale
- If OTel initialization fails, the container may crash — fallback CMD without instrumentation is documented in troubleshooting
- Trace context propagation depends on all services supporting W3C Trace Context headers

**Source:** `code/agentcore-runtime/icode-agent/Dockerfile`, `cdk/stack.ts` (observability section)
