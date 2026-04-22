# Atlassian Integration Configuration Issues

## Current State Analysis

After reviewing the codebase, I found that the Atlassian integration configuration system has several issues that make it an "old implementation":

### 1. **Config Fields Are Ignored** ❌

The `config.sample.json` requires these fields:
```json
{
  "atlassian": {
    "enabled": true,
    "confluence_space_key": "PROJ",
    "jira_project_key": "PROJ"
  }
}
```

**Problem**: These keys are **never used** by the agents!

- Agents call `atlassian_ensure_confluence_space(space_name=project_name)` without passing a key
- Agents call `atlassian_ensure_jira_project(project_name=project_name)` without passing a key
- The proxy **auto-generates** keys from the project name using `_project_key_from_name()`
- User-specified keys in the config are completely ignored

**Evidence**:
- `requirements.py:36-38`: Reads project name from SharedState, calls `ensure_confluence_space` with project_name only
- `atlassian_mcp_proxy.py:142-143`: Auto-generates key if not provided: `if not project_key: project_key = _project_key_from_name(project_name)`

---

### 2. **No Enable/Disable Check** ❌

**Problem**: Atlassian agents do NOT check if the integration is enabled before running.

- All 8 Atlassian agents are **always added to the graph** (orchestrator.py:603-610)
- Agents have NO check like: `if not state["integrations"]["config"]["atlassian"]["enabled"]: skip`
- The only skip mechanism is the generic "skip-if-completed" check injected into all agents

**Expected behavior**:
```python
# What agents SHOULD do at STEP 0:
atlassian_config = state.get("integrations", {}).get("config", {}).get("atlassian", {})
if not atlassian_config.get("enabled"):
    print("Atlassian integration is disabled. Skipping.")
    state["stage_progress"]["atlassian_requirements"] = "skipped"
    return
```

**Current behavior**: Agents always execute and always try to connect to Atlassian, even if disabled.

---

### 3. **Credential Configuration is Unclear** ⚠️

**Problem**: The config sample doesn't explain WHERE or HOW to provide Atlassian credentials.

Current docs say:
> "OAuth2 authentication is managed by the AgentCore Gateway — the runtime never handles Atlassian tokens directly."

But the actual implementation:
- Credentials are stored in **Secrets Manager** at `aidlc/projects/{project_uuid}/atlassian`
- Secret must contain: `{"email": "...", "api_token": "...", "cloud_id": "..."}`
- The `cloud_id` is auto-discovered if not provided
- Credentials are per-project, not global

**What's missing**:
1. How does a user set up credentials for their project?
2. Is there a UI for this? (Yes, `IntegrationConfigPanel.tsx`, but it's not documented in the config README)
3. What happens if credentials are missing? (Agent fails with error)

---

### 4. **Config Validation Requires Unused Fields** ⚠️

`tools/integrations.py:159-168`:
```python
if atlassian.get("enabled"):
    for required_field in ("confluence_space_key", "jira_project_key"):
        value = atlassian.get(required_field)
        if not isinstance(value, str) or not value:
            return {"valid": False, "error": "..."}
```

**Problem**: Validation requires fields that are never used by the agents!

---

### 5. **No Runtime Feedback for Disabled Integration** ⚠️

When Atlassian is disabled (or credentials are missing), the agents:
- Still run
- Make API calls
- Fail with cryptic errors
- Block the workflow

**Expected behavior**: If disabled, agents should:
1. Check the config at the start
2. Log "Atlassian integration disabled, skipping"
3. Mark stage as "skipped"
4. Immediately pass control to the next stage

---

## Recommended Fixes

### Fix 1: Add Enable/Disable Check to All Atlassian Agents

Add this to the beginning of every Atlassian agent's SYSTEM_PROMPT:

```python
SYSTEM_PROMPT = """\
You are the Atlassian {Stage} Integration Agent...

━━━ STEP -1: Check If Integration Is Enabled ━━━
FIRST, check if Atlassian integration is enabled for this project:
  atlassian_config = state["integrations"]["config"].get("atlassian", {})
  
If atlassian_config.get("enabled") is False or missing:
  1. Output: "Atlassian integration is disabled for this project. Skipping."
  2. Set stage_progress["atlassian_{stage}"] = "skipped"
  3. STOP immediately — do NOT proceed to any other steps

If atlassian_config.get("enabled") is True, proceed to STEP 0.

━━━ STEP 0: Ensure Projects Exist ━━━
...
"""
```

### Fix 2: Remove Unused Config Fields or Use Them

**Option A**: Remove `confluence_space_key` and `jira_project_key` from config since they're auto-generated

**Option B**: Actually use them:
```python
# In the agent system prompt:
space_key = atlassian_config.get("confluence_space_key", "")
if not space_key:
    # Auto-generate from project name
    space_key = derive from project name
```

### Fix 3: Document Credential Setup

Add to `integrations/README.md`:

```markdown
## Setting up Atlassian credentials

Credentials are stored per-project in AWS Secrets Manager at:
`aidlc/projects/{project_uuid}/atlassian`

The secret must be a JSON object with:
```json
{
  "email": "your-email@example.com",
  "api_token": "your-atlassian-api-token",
  "cloud_id": "your-cloud-id"  // optional, auto-discovered if omitted
}
```

You can configure credentials via:
1. The iCode UI (gear icon → Integrations → Atlassian)
2. AWS CLI: `aws secretsmanager create-secret ...`
3. The Integration Config API: `PUT /projects/{projectId}/integrations/atlassian`
```

### Fix 4: Graceful Degradation for Missing Credentials

In `atlassian_mcp_proxy.py:_get_credentials()`, when credentials are not found:
- Return a clear error message
- Agents should catch this and skip gracefully instead of crashing

### Fix 5: Use `session_overrides` Properly

The `disable_integration_for_session` tool exists but is manual. Instead:
- On first error (missing credentials), automatically set session override
- All subsequent Atlassian agents skip automatically

---

## Summary

The current implementation is a **half-built system** where:
- Config exists but isn't used
- Agents always run regardless of config
- Credentials are required but not documented
- Keys are auto-generated but config requires them

This needs a refactor to either:
1. **Fully config-driven**: Agents check config, use specified keys, skip if disabled
2. **Fully automatic**: Remove config entirely, auto-create everything, credentials-only setup

The current state is neither, making it confusing and error-prone.
