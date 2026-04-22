# AI-SDLC Chat UI Tag System — Design Guide

## Overview

The tag system provides structured formatting for agent output in the chat UI.
Agents wrap specific content blocks in `[TAG_NAME]...[/TAG_NAME]` markers.
The frontend detects these tags and renders them with custom styled React
components instead of generic markdown prose.

This gives pixel-perfect, repeatable rendering regardless of LLM variation.

## How It Works

```
Agent (Python)                    Frontend (React)
──────────────                    ────────────────

System prompt instructs           TextMessage.tsx
LLM to wrap content in            parseTaggedContent()
[TAG] markers                     splits text into segments
    │                                  │
    ▼                                  ▼
[PROGRESS_BANNER]                 { type: "progress_banner",
📍 Workflow Progress                title: "...",
✅ Stage A                          stages: [...] }
🔄 Stage B ← You are here              │
[/PROGRESS_BANNER]                      ▼
                                  <ProgressBanner /> component
Some regular text...              renders with custom styling
                                       │
[STAGE_SUMMARY]                        ▼
title: Stage Complete ✅          { type: "stage_summary",
| Prop | Value |                    title: "...",
|---|---|                           tableMarkdown: "..." }
| Name | Foo |                          │
[/STAGE_SUMMARY]                        ▼
                                  <StageSummary /> component
                                  renders styled card + table
```

## Implementation Locations

| What | Where |
|---|---|
| Tag instructions for ALL agents | `orchestrator.py` → `_STAGE_BANNER_ADDENDUM` |
| Tag instructions for ONE agent | `agents/inception/{stage}.py` → `SYSTEM_PROMPT` |
| Tag parser | `TextMessage.tsx` → `parseTaggedContent()` |
| Tag components | `TextMessage.tsx` → `ProgressBanner`, `StageSummary`, etc. |
| Tag CSS/styling | Tailwind classes inside each component |


## Implemented Tags

### [PROGRESS_BANNER]

**Purpose:** Show workflow progress with stage status icons.

**Agent prompt location:** `orchestrator.py` → `_STAGE_BANNER_ADDENDUM` (all agents)

**Agent output format:**
```
[PROGRESS_BANNER]
📍 Workflow Progress
✅ Workspace Detection
🔄 Requirements Analysis ← You are here
▶️ Workflow Planning — REQUIRED
🔜 Application Design
[/PROGRESS_BANNER]
```

**Frontend component:** `ProgressBanner` in `TextMessage.tsx`

**Visual:** Indigo/blue gradient card with large title, colored status lines,
"You are here" badge on current stage, "REQUIRED" label on upcoming stages.

**Status:** ✅ Implemented and working.

---

### [STAGE_SUMMARY]

**Purpose:** Show stage completion results in a styled table card.

**Agent prompt location:** `orchestrator.py` → `_STAGE_BANNER_ADDENDUM` (all agents)
Also in `workspace_detection.py` → `SYSTEM_PROMPT` (stage-specific table rows).

**Agent output format:**
```
[STAGE_SUMMARY]
title: Workspace Detection Complete ✅
| Property | Value |
|---|---|
| **Project Name** | Online Book Store |
| **Project Type** | Greenfield |
| **Source Files** | 0 |
[/STAGE_SUMMARY]
```

**Frontend component:** `StageSummary` in `TextMessage.tsx`

**Visual:** Emerald/teal gradient card with bold title, styled markdown table
with larger headers, bold property names, subtle row borders.

**Status:** ✅ Implemented and working.

---

## Proposed Tags (Not Yet Implemented)

### [NEXT_STEPS]

**Purpose:** Highlight what happens next after a stage completes.

**Proposed agent output format:**
```
[NEXT_STEPS]
The workflow will now proceed to **Requirements Analysis** where we'll:
- Capture your functional requirements through clarifying questions
- Define non-functional requirements (performance, security, etc.)
- Generate a comprehensive requirements document for your approval
[/NEXT_STEPS]
```

**Proposed visual:** Blue info box with a "🚀 Next Steps" header, bullet list
with slightly larger text, subtle left border accent.

**Proposed component:** `NextSteps` in `TextMessage.tsx`

---

### [ANALYSIS_RESULT]

**Purpose:** Show analysis results (request analysis, ambiguity detection, etc.)

**Proposed agent output format:**
```
[ANALYSIS_RESULT]
title: Request Analysis
| Property | Value |
|---|---|
| **Clarity** | Clear |
| **Type** | New Feature |
| **Scope** | System-wide |
| **Complexity** | Complex |
| **Depth Level** | Comprehensive |
[/ANALYSIS_RESULT]
```

**Proposed visual:** Amber/orange gradient card (distinct from STAGE_SUMMARY's
green), with the same table styling. Used for intermediate analysis results
that aren't stage completions.

**Proposed component:** `AnalysisResult` in `TextMessage.tsx`

---

### [APPROVAL_SUMMARY]

**Purpose:** Show the full content being approved (requirements doc summary,
design overview, etc.) before the approval gate buttons.

**Proposed agent output format:**
```
[APPROVAL_SUMMARY]
title: Requirements Analysis — Review
## Functional Requirements (18)
1. User registration and authentication
2. Book catalog browsing and search
3. Shopping cart and checkout
...

## Non-Functional Requirements (7)
1. Performance: <3s page loads
2. Security: HTTPS, PCI DSS
...
[/APPROVAL_SUMMARY]
```

**Proposed visual:** White card with subtle border, scrollable content area,
full markdown rendering inside. Distinct from STAGE_SUMMARY because it
contains rich multi-section content, not just a key-value table.

**Proposed component:** `ApprovalSummary` in `TextMessage.tsx`

---

## How to Add a New Tag

### Step 1: Define the tag format

Choose a tag name (UPPER_SNAKE_CASE) and define:
- What content goes inside the tags
- What the first line means (usually `title: ...`)
- What format the body uses (markdown table, bullet list, free markdown, etc.)

### Step 2: Add agent instructions

**For ALL agents:** Add to `orchestrator.py` → `_STAGE_BANNER_ADDENDUM`

**For ONE agent:** Add to that agent's `SYSTEM_PROMPT` in its `.py` file

Include:
- The exact tag format with an example
- Rules for what goes inside
- When to use it (before approval, after completion, etc.)

### Step 3: Update the frontend parser

In `TextMessage.tsx` → `parseTaggedContent()`:

1. The combined regex already handles any `[TAG_NAME]...[/TAG_NAME]` pattern
2. Add a new `else if (tagType === "YOUR_TAG")` block to parse the content
3. Push a new segment type to the array

### Step 4: Create the React component

In `TextMessage.tsx`:

1. Create a new function component (e.g., `function NextSteps(...)`)
2. Style it with Tailwind classes
3. Use ReactMarkdown for any markdown content inside

### Step 5: Add to segment rendering

In the `TextMessage` component's return JSX, add:
```tsx
if (segment.type === "your_tag") {
  return <YourComponent key={i} ... />;
}
```

### Step 6: Test and deploy

```bash
cd cdk && npm run deploy
```

---

## How to Request Tag Changes

When asking for tag changes, use this format:

> "Implement the `[NEXT_STEPS]` tag from the tag system design guide
> (`#docs/tag-system-design-guide.md`). Follow the proposed format and visual
> described there. Add the agent instruction to the shared addendum in
> `orchestrator.py` and the component to `TextMessage.tsx`."

Or for modifications:

> "Update the `[STAGE_SUMMARY]` tag: change the gradient from emerald/teal
> to blue/indigo. This is a Layer 5 (CSS) change in the `StageSummary`
> component in `TextMessage.tsx`."

Or for new tags:

> "Create a new `[WARNING]` tag for when the agent needs to highlight a
> concern. Format: `[WARNING]` followed by the warning text `[/WARNING]`.
> Visual: red/orange card with ⚠️ icon. Add to the shared addendum so all
> agents can use it."
