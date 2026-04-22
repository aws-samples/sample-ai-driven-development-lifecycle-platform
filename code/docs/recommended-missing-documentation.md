# Recommended Missing Documentation

Based on a full review of the codebase, these are documentation gaps that would help developers work safely and extend the project. Ordered by impact — highest first.

## 1. API Reference — WebSocket Message Protocol

**Purpose:** The WebSocket message protocol between the frontend and the agent runtime is the core integration contract, but it is only implicitly defined across multiple files. A single reference would prevent frontend/backend drift.

**Who benefits:** Frontend developers, third-party client integrators, QA engineers.

**Suggested contents:**
- Complete list of all WebSocket message types (inbound and outbound) with JSON schemas
- Message flow diagrams for key interactions (init handshake, text streaming, approval gates, human input, artifact updates)
- Session ID format and lifecycle (creation, resumption, timeout, explicit stop)
- Error codes and close codes with meanings
- Rate limits and frame size constraints (32KB)
- Authentication protocol details (base64url bearer token via Sec-WebSocket-Protocol)
- Example message sequences for common flows

**Source files to reference:** `code/ui-frontend/app/types/ws-messages.ts`, `code/agentcore-runtime/icode-agent/tools/stream_adapter.py`, `code/agentcore-runtime/icode-agent/main_ws.py`

## 2. Environment Variable Reference

**Purpose:** The project uses ~15 environment variables across the Runtime container, Lambda functions, and frontend. They are scattered across `cdk/stack.ts`, `cdk/config.ts`, `.env` files, and agent code. A single reference would eliminate guesswork during local development and debugging.

**Who benefits:** All developers, especially during local development setup.

**Suggested contents:**
- Table of all environment variables: name, where set, where consumed, required/optional, default value
- Runtime container variables (10 vars set by CDK)
- Lambda function variables (`BUCKET_NAME`)
- Frontend variables (`VITE_*` for local dev, `config.json` for production)
- SSM Parameter Store values and their corresponding env vars
- Secrets Manager entries and how to retrieve them
- Instructions for populating `.env` files from deployed stack outputs

**Source files to reference:** `cdk/stack.ts` (lines 430–445), `code/ui-frontend/.env.example`, `code/agentcore-runtime/icode-agent/config/model.py`, `code/agentcore-runtime/icode-agent/tools/oauth_provider.py`

## 3. Data Model / SharedState Schema Documentation

**Purpose:** SharedState is the central data structure flowing through all 13 agents. Its schema is defined in code (`shared_state.py`) but not documented as a reference. Understanding it is essential for adding new agents or modifying existing ones.

**Who benefits:** Agent developers, anyone extending the SDLC workflow.

**Suggested contents:**
- Complete SharedState schema with all nested keys, types, and descriptions
- Which agents read and write which keys
- State lifecycle: initialization → stage transitions → persistence → resumption
- Markdown serialization format (`aidlc-state.md`) and parsing rules
- Validation rules (`validate_shared_state` function)
- Private keys (`_mcp_client`, `_session_id`, `_session_manager`) and their lifecycle
- Artifact path conventions (`aidlc-docs/inception/...`, `aidlc-docs/construction/...`)

**Source files to reference:** `code/agentcore-runtime/icode-agent/shared_state.py`, `code/agentcore-runtime/icode-agent/tools/state.py`

## 4. Testing Strategy and How to Run Tests

**Purpose:** The project has three test suites (CDK/TypeScript, Python agent, frontend) using different frameworks. There is no unified guide explaining what is tested, how to run tests, or how to add new tests.

**Who benefits:** All developers, CI/CD pipeline authors.

**Suggested contents:**
- Overview of test suites: CDK stack tests (`cdk/stack.test.ts`), Python agent tests (`tests/python/`), TypeScript config tests (`tests/typescript/`), frontend tests (`code/ui-frontend/__tests__/`)
- How to run each suite (commands, prerequisites, environment setup)
- Test frameworks used: Jest (CDK + TypeScript), pytest + hypothesis (Python), vitest (frontend)
- What is covered: CDK resource assertions, handler edge cases, file roundtrip, config defaults, network mode, etc.
- How to add new tests for each suite
- Property-based testing patterns (hypothesis usage in Python tests)
- Mocking patterns (MCP client mocks, Lambda context mocks)

**Source files to reference:** `cdk/stack.test.ts`, `cdk/jest.config.js`, `tests/python/conftest.py`, `tests/python/requirements-test.txt`, `tests/typescript/jest.config.ts`, `code/ui-frontend/vite.config.ts`

## 5. Security Model and Access Control

**Purpose:** The project has multiple authentication flows (client credentials, PKCE, Cognito groups) and IAM roles. A security overview would help developers understand the trust boundaries and avoid introducing vulnerabilities.

**Who benefits:** Security reviewers, DevOps engineers, developers adding new tools or endpoints.

**Suggested contents:**
- Authentication flows: client credentials (Runtime → Gateway), PKCE (browser → Runtime), auto-confirm trigger implications
- Authorization model: Cognito groups (6 SDLC roles), OAuth scopes (`agentcore/gateway`)
- IAM roles: Runtime role permissions, Lambda execution role, Bedrock logging role
- Secrets management: what is stored in Secrets Manager, rotation policy (none currently)
- Network security: public vs VPC mode, S3 block-all-public-access, CloudFront HTTPS redirect
- Data at rest: S3 encryption (default), no explicit KMS configuration observed
- Known security considerations: auto-confirm Lambda skips email verification, CORS set to `*` on S3 bucket, client secret in Secrets Manager without rotation

**Source files to reference:** `cdk/stack.ts` (Cognito, IAM, S3 sections), `code/agentcore-runtime/icode-agent/tools/oauth_provider.py`

## 6. Error Handling and Logging Guide

**Purpose:** Error handling patterns vary across the codebase (Gateway errors, tool errors, WebSocket disconnects, state persistence failures). A guide would standardize error handling for new contributions.

**Who benefits:** Agent developers, tool authors, frontend developers.

**Suggested contents:**
- Gateway error format (`{"isError": true, "content": [{"text": "..."}]}`) and how to detect/handle it
- Python error patterns: `_raise_on_error`, `_is_not_found`, `FileNotFoundError` mapping
- WebSocket error handling: connection drops, timeout, reconnection strategy
- Agent-level error handling: retry with session resumption, state persistence on failure
- Logging conventions: Python `logging` module usage, log levels, CloudWatch log group structure
- Audit logging: mandatory `log_audit_entry` calls, audit buffer in SharedState
- Frontend error handling: ErrorBoundary, WebSocket error messages in chat

**Source files to reference:** `code/agentcore-runtime/icode-agent/tools/file_ops.py`, `code/agentcore-runtime/icode-agent/tools/state.py`, `code/agentcore-runtime/icode-agent/main_ws.py`, `code/ui-frontend/app/components/ErrorBoundary.tsx`

## 7. Monitoring and Alerting Guide

**Purpose:** The stack provisions extensive observability infrastructure (5 log groups, Transaction Search, Bedrock invocation logging) but there is no guide on how to use it operationally.

**Who benefits:** DevOps engineers, on-call responders.

**Suggested contents:**
- CloudWatch log group inventory and what each captures
- How to search Runtime, Gateway, Memory, and Lambda logs
- Transaction Search usage: tracing a request end-to-end (Runtime → Gateway → Lambda → S3)
- Bedrock model invocation logs: where they go, how to query them
- Key CloudWatch metrics to monitor (Lambda errors, Bedrock latency, throttling)
- How to set up alarms (example from `docs/troubleshooting.md`)
- Dashboard recommendations
- Cost implications of observability settings (`observability.samplingPercentage`)

**Source files to reference:** `cdk/stack.ts` (observability section), `scripts/enable-transaction-search.sh`, `docs/troubleshooting.md`

## 8. Contributing Guide / Coding Standards

**Purpose:** The project has implicit coding standards (pinned versions, dispatch pattern for Lambda handlers, `@tool(context=True)` pattern for agent tools) but no contributing guide.

**Who benefits:** New contributors, code reviewers.

**Suggested contents:**
- Repository structure overview
- Branch and commit conventions
- Code style: Python (type hints, docstrings, `tools/_compat.py` pattern), TypeScript (CDK construct patterns), React (component patterns, Tailwind usage)
- Dependency management: pinned versions, how to upgrade
- PR checklist: tests pass, no new lint warnings, documentation updated
- How to add a new SDLC stage agent
- How to add a new frontend page or component

## 9. Architecture Decision Records (ADRs)

**Purpose:** Several non-obvious architectural decisions are embedded in code comments but not formally documented. ADRs would preserve the reasoning for future maintainers.

**Who benefits:** Future maintainers, architects evaluating changes.

**Suggested ADR topics:**
- Why Strands GraphBuilder over other orchestration patterns (LangGraph, custom state machine)
- Why MCP protocol for Gateway communication (vs direct Lambda invocation)
- Why SharedState as a plain dict (vs a typed dataclass or Pydantic model)
- Why markdown for state persistence (vs JSON or database)
- Why S3 for file storage (vs EFS or DynamoDB)
- Why auto-confirm Lambda for Cognito (trade-off: convenience vs security)
- Why Memory is created before Gateway (rollback ordering, `cdk/stack.ts` line 207 comment)
- Why agent-local tools exist alongside Gateway tools (performance, state access)

## 10. Disaster Recovery / Backup Procedures

**Purpose:** The project stores all SDLC artifacts and state in S3. There are no documented backup or recovery procedures.

**Who benefits:** Operations teams, project managers.

**Suggested contents:**
- What data exists and where (S3 artifacts, Cognito users, SSM parameters, Secrets Manager)
- S3 versioning status (not enabled by default — potential data loss risk)
- Removal policy implications (`DESTROY` in dev vs `RETAIN` in prod)
- How to recover from accidental S3 deletion
- How to migrate state between environments
- Cognito user pool backup considerations
- Stack recreation procedure (CDK is declarative, but stateful resources need care)
