"""Run several browser tools in one call: sequential, stops at the first error by default."""

from typing import Any

from browser_manage.core.results import Args, Content, Failed, fail, text

from .args import unknown_tool_error
from .context import ToolContext
from .pipeline import STEP_INVALID, run_tool
from .registry import REGISTRY, tool
from .schemas import schema

MAX_STEPS = 50


def _step(step: Any, profile: Any, ctx: ToolContext) -> tuple[Any, Content]:
    """(the step's tool name, its result): checked and run like a direct call, a top-level profile filled in."""
    name = (step or {}).get("tool") if isinstance(step, dict) else None
    step_args = dict((step or {}).get("args") or {}) if isinstance(step, dict) else {}
    if name == "browser_batch":
        return name, fail("Error: browser_batch cannot be nested")
    if name not in REGISTRY:
        return name, fail(unknown_tool_error(str(name)))
    if profile and "profile" not in step_args and "profile" in REGISTRY[name].tool.input_schema.get("properties", {}):
        step_args["profile"] = profile
    # A bad argument or an exception becomes an 'Error: ...' result for the step, not a lost batch
    return name, run_tool(name, step_args, ctx, invalid=STEP_INVALID)


@tool("browser_batch", f"Run up to {MAX_STEPS} browser tools in one round trip, in order: "
      f"each action is {{tool, args}} with the same args you'd pass that tool directly. "
      "Outputs (screenshots included) come back labelled by step. Stops at the first failing step unless "
      "stop_on_error=false. A top-level profile applies to every step that doesn't set its own.", schema({
          "actions": {"type": "array", "description": "Steps to run, e.g. [{\"tool\": \"browser_action\", \"args\": "
                      "{\"tab_id\": 1, \"action\": \"click\", \"selector\": \"#go\"}}]",
                      "items": {"type": "object",
                                "properties": {"tool": {"type": "string"}, "args": {"type": "object"}},
                                "required": ["tool"]}},
          "stop_on_error": {"type": "boolean", "default": True},
      }, ["actions"]), hidden=True)
def browser_batch(args: Args, ctx: ToolContext) -> Content:
    steps = args.get("actions")
    if not isinstance(steps, list) or not steps:
        return fail("Error: actions must be a non-empty list of {tool, args}")
    if len(steps) > MAX_STEPS:
        return fail(f"Error: at most {MAX_STEPS} steps per batch, got {len(steps)}")
    profile, stop = args.get("profile"), args.get("stop_on_error", True)
    out: Content = []
    failed: list[str] = []
    for i, step in enumerate(steps):
        if ctx.cancelled.is_set():
            # The call was cancelled (its client went away, or the session ended): the steps left never run
            return Failed([text(f"Error: cancelled; {len(steps) - i} of {len(steps)} step(s) not run"), *out])
        name, result = _step(step, profile, ctx)
        # The step's own verdict (a Failed result), not its text: a failed auto-screenshot after a successful action
        # isn't a failed step, a failed screenshot step is
        bad = isinstance(result, Failed)
        out.append(text(f"[{i}] {name}{' FAILED' if bad else ''}"))
        out.extend(result)
        if bad:
            failed.append(f"[{i}] {name}")
            if stop:
                out.append(text(f"Stopped at step {i}; {len(steps) - i - 1} step(s) not run (stop_on_error=true)"))
                break
    if failed:
        return Failed([text(f"Error: {len(failed)} of {len(steps)} step(s) failed: {', '.join(failed)}"), *out])
    return out
