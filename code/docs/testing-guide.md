# Testing Strategy and How to Run Tests

This project has four test suites spanning CDK infrastructure, Python agent logic, TypeScript configuration, and frontend components.

## Test Suite Overview

| Suite | Location | Framework | Language | What It Tests |
|-------|----------|-----------|----------|---------------|
| CDK Stack | `cdk/stack.test.ts` | Jest + ts-jest | TypeScript | Infrastructure resource assertions |
| Python Agent | `tests/python/` | pytest + hypothesis | Python | Lambda handler, tool logic, file operations |
| TypeScript Config | `tests/typescript/` | Jest + ts-jest | TypeScript | CDK config defaults, env overrides, runtime vars |
| Frontend | `code/ui-frontend/__tests__/` | vitest + testing-library | TypeScript/React | UI components, context providers |

## Running Tests

### CDK Stack Tests

```bash
cd cdk
npm test
```

Config: `cdk/jest.config.js`
Requires: `npm install` in `cdk/`

Tests CDK stack synthesis and resource assertions — verifies that the correct AWS resources are created with expected properties.

### Python Agent Tests

```bash
# Create and activate virtual environment
python -m venv .venv
source .venv/bin/activate

# Install agent dependencies + test dependencies
pip install -e code/agentcore-runtime/icode-agent
pip install -r tests/python/requirements-test.txt

# Run tests
pytest tests/python/
```

Config: `code/agentcore-runtime/icode-agent/pyproject.toml` (`[tool.pytest.ini_options]`)
Requires: Python 3.13+, dependencies from `pyproject.toml` and `tests/python/requirements-test.txt`

Test files:
- `test_handler_edge_cases.py` — Lambda handler dispatch, error responses, unknown tools
- `test_file_roundtrip.py` — S3 file write/read roundtrip via mocked Gateway
- `test_list_files.py` — File listing with prefix filtering
- `test_unknown_tool.py` — Unknown tool name handling
- `conftest.py` — Shared fixtures (mock MCP client, mock state)

### TypeScript Config Tests

```bash
cd tests/typescript
npm install
npm test
```

Config: `tests/typescript/jest.config.ts`
Requires: `npm install` in `tests/typescript/`

Test files:
- `config-defaults.test.ts` — Default config values
- `env-specific-config.test.ts` — Environment override merging (dev, staging, prod)
- `runtime-env-vars.test.ts` — Runtime environment variable injection
- `cfn-outputs.test.ts` — CloudFormation output assertions
- `cognito-discovery-url.test.ts` — Cognito token endpoint URL format
- `network-mode.test.ts` — VPC vs public network configuration
- `path-prefix.test.ts` — SSM parameter store prefix
- `system-prompt-prefix.test.ts` — System prompt S3 prefix
- `version-pinning.test.ts` — Dependency version pinning verification

### Frontend Tests

```bash
cd code/ui-frontend
npm install
npx vitest --run
```

Config: `code/ui-frontend/vite.config.ts` (`test` section)
Requires: `npm install` in `code/ui-frontend/`
Setup file: `code/ui-frontend/__tests__/setup.ts`
Environment: jsdom

## Test Patterns

### Property-Based Testing (Python)

The Python test suite uses [Hypothesis](https://hypothesis.readthedocs.io/) for property-based testing. Hypothesis generates random inputs to find edge cases.

Example from `tests/python/test_handler_edge_cases.py`:

```python
from hypothesis import given, strategies as st

@given(tool_name=st.text(min_size=1))
def test_unknown_tool_returns_error(tool_name):
    """Any tool name not in the dispatch table should return isError."""
    if tool_name in KNOWN_TOOLS:
        return  # skip known tools
    result = handler({"toolName": tool_name, "toolInput": {}}, mock_context)
    assert result["isError"] is True
```

The `.hypothesis/` directory at the project root stores example databases for reproducible failures.

### MCP Client Mocking (Python)

The `conftest.py` fixture provides a mock MCP client that simulates Gateway responses without network calls:

```python
@pytest.fixture
def mock_mcp_client():
    """Mock MCPClient that stores files in memory."""
    storage = {}

    class MockClient:
        def call_tool(self, name, args):
            if name == "write_file":
                storage[args["path"]] = args["content"]
                return {"content": [{"text": f"Written: {args['path']}"}]}
            # ... other tools
    
    return MockClient()
```

### CDK Assertion Pattern (TypeScript)

CDK tests use `aws-cdk-lib/assertions` to verify synthesized CloudFormation templates:

```typescript
import { Template } from "aws-cdk-lib/assertions";

test("creates S3 bucket with correct properties", () => {
  const template = Template.fromStack(stack);
  template.hasResourceProperties("AWS::S3::Bucket", {
    BucketName: Match.stringLikeRegexp("agentcore-files-.*"),
  });
});
```

### Frontend Testing Pattern

Frontend tests use vitest with React Testing Library:

```typescript
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

test("renders sign in button", () => {
  render(<SignInPage />);
  expect(screen.getByRole("button", { name: /sign in/i })).toBeInTheDocument();
});
```

## Adding New Tests

### Adding a Python Agent Test

1. Create a file in `tests/python/` named `test_*.py`
2. Import fixtures from `conftest.py` (e.g., `mock_mcp_client`, `mock_state`)
3. Use `@tool` function's `.__wrapped__` to call the unwrapped function directly in tests
4. For property-based tests, use `@given` with Hypothesis strategies

### Adding a CDK Stack Test

1. Add test cases to `cdk/stack.test.ts`
2. Use `Template.fromStack(stack)` to get the synthesized template
3. Assert with `hasResourceProperties`, `resourceCountIs`, `hasOutput`

### Adding a TypeScript Config Test

1. Create a file in `tests/typescript/` named `*.test.ts`
2. Import `getConfig` from the CDK config module
3. Assert config values for default and environment-specific overrides

### Adding a Frontend Test

1. Create a file in `code/ui-frontend/__tests__/` named `*.test.tsx`
2. Import components and render with Testing Library
3. Use `screen` queries and `userEvent` for interactions
4. Mock context providers (AuthContext, WebSocketContext) as needed

## Test Dependencies

### Python (`tests/python/requirements-test.txt`)

```
pytest
hypothesis
moto
```

### CDK (`cdk/package.json` devDependencies)

```
@types/jest, jest, ts-jest, fast-check
```

### TypeScript Config (`tests/typescript/package.json`)

```
@types/jest, jest, ts-jest, typescript
```

### Frontend (`code/ui-frontend/package.json` devDependencies)

```
vitest, @testing-library/react, @testing-library/jest-dom, @testing-library/user-event, jsdom, fast-check
```
