# Atlassian Integration: Migration to New Config Flow

## Overview

The new config flow is implemented in `integration_config_api.py` (ConfigLambda), but the agents and documentation still reference the old implementation. This guide shows what needs to be updated.

---

## ✅ What's Already Correct (New Implementation)

### 1. ConfigLambda API (`integration_config_api.py`)

**Endpoint**: `PUT /projects/{projectId}/integrations/atlassian`

**Request body**:
```json
{
  "enabled": true,
  "credentials": {
    "email": "user@example.com",
    "api_token": "ATATT...",
    "cloud_id": "abc123"  // optional
  }
}
```

**What it does**:
1. Writes credentials to Secrets Manager: `aidlc/projects/{projectId}/atlassian`
2. Writes config to S3: `{projectId}/integrations/config.json`
   ```json
   {
     "integrations": {
       "atlassian": {
         "enabled": true
       }
     }
   }
   ```
3. Returns `{configured: true}`

**For disable**:
```json
{
  "enabled": false
}
```
- Only updates S3 config to `enabled: false`
- Leaves credentials in Secrets Manager (doesn't delete)

---

## ❌ What Needs to Be Updated

### 1. Agent System Prompts (All 8 Atlassian Agents)

**Files to update**:
- `agents/integrations/atlassian/requirements.py`
- `agents/integrations/atlassian/user_stories.py`
- `agents/integrations/atlassian/workflow_planning.py`
- `agents/integrations/atlassian/application_design.py`
- `agents/integrations/atlassian/units.py`
- `agents/integrations/atlassian/functional_design.py`
- `agents/integrations/atlassian/code_generation.py`
- `agents/integrations/atlassian/build_and_test.py`

**Add this as STEP -1 to ALL agent prompts**:

```python
SYSTEM_PROMPT = """\
You are the Atlassian {Stage} Integration Agent for the AI-SDLC multi-agent system.

━━━ STEP -1: Check Integration Configuration (MANDATORY) ━━━
BEFORE doing ANY work, check if Atlassian integration is enabled:

1. Read: integration_config = state["integrations"]["config"].get("atlassian", {})
2. Check: enabled = integration_config.get("enabled", False)
3. If enabled is False or missing:
   a. Output: "⏭️ Atlassian integration is not enabled for this project. Skipping Atlassian sync."
   b. Set: state["stage_progress"]["atlassian_{stage}"] = "skipped"
   c. Call: log_audit_entry with entry_type="stage_transition" and content="Atlassian integration skipped (not enabled)"
   d. STOP immediately — do NOT proceed to any other steps
4. If enabled is True, proceed to STEP 0.

IMPORTANT: Do NOT attempt to connect to Atlassian if enabled=False. The
credentials may not exist, and the user intentionally disabled this integration.

━━━ STEP 0: Ensure Atlassian Projects Exist ━━━
Read the project name from SharedState: state["project"]["selected_project"].
...
(rest of the original prompt)
"""
```

**Why this is needed**: Currently, agents ALWAYS run even if integration is disabled, leading to errors when credentials don't exist.

---

### 2. Config Sample File

**File**: `code/agentcore-runtime/icode-agent/integrations/config.sample.json`

**Current (OUTDATED)**:
```json
{
  "atlassian": {
    "enabled": true,
    "confluence_space_key": "PROJ",
    "jira_project_key": "PROJ",
    "confluence_parent_page_id": "123456"
  }
}
```

**New (CORRECT)**:
```json
{
  "_comment": "Integration configuration for the iCode AI-SDLC platform. This file is automatically managed by the ConfigLambda API.",
  
  "integrations": {
    "atlassian": {
      "_comment": "Atlassian integration (Confluence + Jira). Configure via UI or PUT /projects/{id}/integrations/atlassian",
      "enabled": true
    }
  }
}
```

**What to remove**:
- `confluence_space_key` (auto-generated from project name)
- `jira_project_key` (auto-generated from project name)
- `confluence_parent_page_id` (optional feature, not in MVP)

**Why**: These fields are never used by agents. Keys are auto-generated in `atlassian_mcp_proxy.py:_project_key_from_name()`.

---

### 3. Config Validation

**File**: `code/agentcore-runtime/icode-agent/tools/integrations.py`

**Current validation** (lines 159-168):
```python
if atlassian.get("enabled"):
    for required_field in ("confluence_space_key", "jira_project_key"):
        value = atlassian.get(required_field)
        if not isinstance(value, str) or not value:
            return {
                "valid": False,
                "error": f"'atlassian.{required_field}' is required ..."
            }
```

**New validation**:
```python
def validate_integration_config(config: dict) -> dict:
    """Validate an Integration_Config dict against the defined schema.
    
    Currently validates the 'integrations.atlassian' block.
    """
    if not isinstance(config, dict):
        return {"valid": False, "error": "config must be a JSON object"}
    
    integrations = config.get("integrations")
    if integrations is None:
        return {"valid": True}  # No integrations configured is valid
    
    if not isinstance(integrations, dict):
        return {"valid": False, "error": "'integrations' must be an object"}
    
    atlassian = integrations.get("atlassian")
    if atlassian is not None:
        if not isinstance(atlassian, dict):
            return {"valid": False, "error": "'integrations.atlassian' must be an object"}
        
        enabled = atlassian.get("enabled")
        if enabled is not None and not isinstance(enabled, bool):
            return {"valid": False, "error": "'integrations.atlassian.enabled' must be a boolean"}
        
        # Note: When enabled=true, credentials are in Secrets Manager (not in this config)
        # No additional fields are required in the config itself
    
    return {"valid": True}
```

**Why**: The old validation required fields that don't exist in the new config structure.

---

### 4. Integration README

**File**: `code/agentcore-runtime/icode-agent/integrations/README.md`

**Update the "How to enable" section**:

```markdown
## How to enable Atlassian integration

### Option 1: Via UI (Recommended)

1. Open the iCode web app
2. Click the gear icon (⚙️) on the project card
3. Toggle "Atlassian Integration" ON
4. Enter your Atlassian credentials:
   - **Email**: Your Atlassian account email
   - **API Token**: Generate at https://id.atlassian.com/manage-profile/security/api-tokens
   - **Cloud ID** (optional): Your Atlassian cloud instance ID
5. Click "Save"

The UI will:
- Store credentials in AWS Secrets Manager (encrypted)
- Write config to S3 at `{projectId}/integrations/config.json`
- Validate that credentials work

### Option 2: Via API

```bash
curl -X PUT \
  'https://YOUR_API_GATEWAY/projects/my-project-123/integrations/atlassian' \
  -H 'Authorization: Bearer YOUR_COGNITO_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "enabled": true,
    "credentials": {
      "email": "you@example.com",
      "api_token": "ATATT3xFfGF0...",
      "cloud_id": "abc-123-def"
    }
  }'
```

### Option 3: Via AWS CLI (for testing)

```bash
# 1. Store credentials in Secrets Manager
aws secretsmanager create-secret \
  --name "aidlc/projects/my-project-123/atlassian" \
  --secret-string '{
    "email": "you@example.com",
    "api_token": "ATATT3xFfGF0...",
    "cloud_id": "abc-123-def"
  }' \
  --region us-west-2

# 2. Upload config to S3
echo '{"integrations":{"atlassian":{"enabled":true}}}' > /tmp/config.json
aws s3 cp /tmp/config.json \
  s3://YOUR_PROJECT_BUCKET/my-project-123/integrations/config.json
```

## How to disable Atlassian integration

### Via UI
1. Open project settings
2. Toggle "Atlassian Integration" OFF
3. Click "Save"

This sets `enabled: false` in the config. Credentials remain in Secrets Manager
but are not used.

### Via API
```bash
curl -X PUT \
  'https://YOUR_API_GATEWAY/projects/my-project-123/integrations/atlassian' \
  -H 'Authorization: Bearer YOUR_COGNITO_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{"enabled": false}'
```

## What happens when enabled vs disabled?

| Setting | Agent behavior | Credentials |
|---------|---------------|-------------|
| `enabled: true` | Agents sync artifacts to Confluence/Jira after each stage | Must exist in Secrets Manager |
| `enabled: false` | Agents skip immediately with "⏭️ Skipping Atlassian sync" message | Ignored (even if they exist) |
| Config missing | Same as `enabled: false` | Ignored |

## Config structure

After enabling via UI or API, the config file at `{projectId}/integrations/config.json` will contain:

```json
{
  "integrations": {
    "atlassian": {
      "enabled": true
    }
  }
}
```

That's it! No space keys, no project keys. Those are auto-generated from your project name.

## Credentials structure

Credentials are stored separately in AWS Secrets Manager at:
`aidlc/projects/{projectId}/atlassian`

```json
{
  "email": "you@example.com",
  "api_token": "YOUR_ATLASSIAN_API_TOKEN",
  "cloud_id": "abc-123-def-456"
}
```

- **email**: Your Atlassian account email
- **api_token**: API token from https://id.atlassian.com/manage-profile/security/api-tokens
- **cloud_id**: (Optional) Your cloud instance ID. If omitted, it's auto-discovered via the Atlassian API on first use.

## Troubleshooting

### "Atlassian credentials not configured for project X"

**Cause**: Credentials don't exist in Secrets Manager for this project.

**Fix**: Enable integration via UI (it will create the secret) or manually create the secret via AWS CLI.

### "Atlassian integration is not enabled for this project. Skipping."

**Cause**: Config has `enabled: false` or the config file doesn't exist.

**Fix**: Enable via UI or API, or check that `{projectId}/integrations/config.json` exists in S3.

### Agents fail with "Invalid secret format"

**Cause**: Secret exists but doesn't have `email` and `api_token` fields.

**Fix**: Update the secret with the correct JSON structure shown above.
```

---

### 5. Remove Obsolete Config References

**Files to check and update**:

1. `ARCHITECTURE.md` (line 131-139)
   - Update Atlassian section to mention new flow
   - Remove references to space_key/project_key in config

2. UI `IntegrationConfigPanel.tsx`
   - Verify it sends `credentials` object with email, api_token
   - Verify it only shows enabled toggle + credential fields
   - Should NOT show space_key/project_key input fields

---

## Summary: What Changed

| Aspect | Old Implementation | New Implementation |
|--------|-------------------|-------------------|
| **Credentials** | Unclear / manual | Via UI → ConfigLambda → Secrets Manager |
| **Config fields** | `enabled`, `confluence_space_key`, `jira_project_key` | Only `enabled` |
| **Space/Project keys** | Required in config | Auto-generated from project name |
| **Agent behavior** | Always run (no check) | Check `enabled` flag, skip if false |
| **Config location** | `{projectId}/integrations/config.json` | Same (correct) |
| **Credential location** | Unclear | `aidlc/projects/{projectId}/atlassian` |

---

## Implementation Checklist

- [ ] Update all 8 Atlassian agent system prompts with STEP -1 check
- [ ] Update `config.sample.json` to remove unused fields
- [ ] Update `validate_integration_config()` to not require space/project keys
- [ ] Update `integrations/README.md` with new setup instructions
- [ ] Update `ARCHITECTURE.md` to reflect new flow
- [ ] Verify `IntegrationConfigPanel.tsx` matches new flow
- [ ] Test enable flow: UI → API → Secrets Manager → S3 → Agents skip/run
- [ ] Test disable flow: Set enabled=false → Agents skip
- [ ] Remove references to old config fields from documentation
