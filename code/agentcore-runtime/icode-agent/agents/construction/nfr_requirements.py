"""NFR Requirements Agent for the AI-SDLC Multi-Agent System.

This agent assesses non-functional requirement needs and generates NFR
requirements and tech stack decisions for a specific unit of work.

Produces artifacts in aidlc-docs/construction/{unit-name}/nfr-requirements/.

Has an approval gate at completion.
"""

from strands import Agent
from strands.models import BedrockModel
from strands.tools import tool

from agents.factory import create_stage_agent
from tools.approval import present_approval_gate, process_approval_response
from tools.file_io import write_artifact
from tools.questions import create_questions_file, read_answers, record_answer


@tool(context=True)
def assess_nfr_needs(tool_context: dict) -> dict:
    """Assess which non-functional requirements are relevant for the current unit.

    Evaluates performance, security, scalability, reliability, and other NFR
    categories based on the unit context and project requirements.

    Args:
        tool_context: Strands tool context with invocation_state.

    Returns:
        Dict with NFR categories and their relevance assessment.
    """
    from tools._compat import get_state
    state = get_state(tool_context)
    request_analysis = state.get("request_analysis", {})
    complexity = request_analysis.get("complexity", "simple")
    scope = request_analysis.get("scope", "single_component")

    categories = {
        "performance": complexity in ("moderate", "complex"),
        "security": True,  # Always relevant
        "scalability": scope in ("multiple_components", "system_wide"),
        "reliability": complexity in ("moderate", "complex"),
        "maintainability": True,  # Always relevant
        "usability": request_analysis.get("request_type") in ("new_feature", "enhancement"),
    }

    return {
        "categories": categories,
        "relevant_count": sum(categories.values()),
    }


@tool(context=True)
def generate_nfr_requirements(
    tool_context: dict, unit_name: str, artifacts_content: dict
) -> dict:
    """Generate NFR requirements artifacts for a unit via Gateway S3.

    Args:
        tool_context: Strands tool context with invocation_state.
        unit_name: The kebab-case unit name.
        artifacts_content: Dict mapping filename to markdown content.

    Returns:
        Dict mapping filenames to their written paths.
    """
    import posixpath

    from tools._compat import get_state
    from tools.file_ops import write_file

    state = get_state(tool_context)
    output_dir = f"aidlc-docs/construction/{unit_name}/nfr-requirements"

    generated_paths = {}
    for filename, content in artifacts_content.items():
        rel_path = posixpath.join(output_dir, filename)
        write_file(state, rel_path, content)
        generated_paths[filename] = rel_path

    # Update construction artifacts in SharedState
    construction = state.get("artifacts", {}).get("construction", {})
    unit_artifacts = construction.get(unit_name, {})
    unit_artifacts["nfr_requirements"] = generated_paths
    construction[unit_name] = unit_artifacts
    state.get("artifacts", {})["construction"] = construction

    # Mark nfr_requirements as completed and persist state
    from tools.state import mark_stage_complete
    mark_stage_complete(state, "nfr_requirements")

    return generated_paths


SYSTEM_PROMPT = """\
You are the NFR Requirements Agent for the AI-SDLC multi-agent system.
You assess and generate non-functional requirements for the current unit of work.

CRITICAL CONSTRAINT — AWS Only:
All NFR considerations (scalability, availability, disaster recovery,
deployment model, monitoring, security) MUST be framed in terms of AWS
services and capabilities. Do NOT reference other cloud providers.

CONDITIONAL EXECUTION:
- You only execute when the execution plan includes NFR Requirements.
- If not in the execution plan, set stage_progress.nfr_requirements to "skipped" and return.

Your responsibilities:
0. FIRST — Load prior phase decisions by calling `read_answers` with these paths
   (skip any that return a not-found error):
   - aidlc-docs/inception/requirements/requirement-verification-questions.md
     (Requirements Analysis: performance expectations, platform, scalability)
   - aidlc-docs/inception/application-design/design-questions.md
     (Application Design: architecture style, real-time needs, deployment model)
   Use these as established constraints — do NOT re-ask questions already answered.
   Your NFR questions should focus on specific thresholds and trade-offs.
1. Use `assess_nfr_needs` to determine which NFR categories are relevant.
2. CHECK FOR EXISTING QUESTIONS (Resume Support):
   Call `read_answers` with the questions file path for this unit
   (aidlc-docs/construction/{unit-name}/nfr-requirements/nfr-questions.md)
   to check whether a questions file already exists from a previous session.
   — If it returns a not-found error: the file does not exist.
     Use `create_questions_file` to generate NFR clarification questions
     that do NOT overlap with Requirements Analysis or Application Design answers.
   — If it succeeds: the file already exists. Do NOT call `create_questions_file`.
     Examine the returned list to identify answered vs. unanswered questions.
3. COLLECT ANSWERS (Resume-Aware):
   If the questions file already existed, first replay every previously
   answered question as a brief summary for the user's context:
     ✅ **Question {X} of {Y}**: {Question text}
     ↳ Your previous answer: {answer}
   Then continue from the FIRST unanswered question using `human_input`,
   calling `record_answer` after each response. If ALL questions are already
   answered, skip directly to step 4.
   Do NOT re-ask questions that already have answers.
4. Use `generate_nfr_requirements` to create NFR artifacts in
   aidlc-docs/construction/{unit-name}/nfr-requirements/:
   - nfr-requirements.md: Non-functional requirements
   - tech-stack-decisions.md: Technology stack decisions
5. Use `present_approval_gate` to present NFR requirements for approval.
6. Use `process_approval_response` to handle the user's response.

After completion:
- Set stage_progress.nfr_requirements to "completed".
- STOP immediately. We will automatically move onto the next stage.
"""

TOOLS = [
    assess_nfr_needs,
    create_questions_file,
    read_answers,
    record_answer,
    generate_nfr_requirements,
    present_approval_gate,
    process_approval_response,
    write_artifact,
]


def create_nfr_requirements_agent(model: BedrockModel, session_manager=None) -> Agent:
    """Create and return the NFR Requirements Agent.

    Args:
        model: A configured BedrockModel instance for LLM inference.
        session_manager: Optional AgentCoreMemorySessionManager for
            conversation history persistence.

    Returns:
        A configured Strands Agent for NFR requirements.
    """
    return create_stage_agent(
        stage_name="nfr_requirements",
        system_prompt=SYSTEM_PROMPT,
        tools=TOOLS,
        model=model,
        session_manager=session_manager,
    )
