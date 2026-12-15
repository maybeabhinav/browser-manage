"""The learning loop's feedback: browser_record_cleanup logs the tabs a cleanup kept (the reports read the log)."""

from browser_manage.core.results import Args, Content, Failed, as_json
from browser_manage.gen.contract_types import RecordCleanupResultPayload

from .context import ToolContext, ask_raw, checked
from .registry import tool
from .schemas import schema


@tool("browser_record_cleanup", "Record cleanup results for learning: call AFTER closing tabs. The kept tabs are "
      "logged as 'kept' decisions (closed tabs are already logged when they close, so `closed` is only counted).",
      schema({
          "kept": {"type": "array", "description": "Tabs that survived: [{tabId, domain}]",
                   "items": {"type": "object"}},
          "closed": {"type": "array", "description": "Tabs that were closed: [{tabId, domain}] (counted only)",
                     "items": {"type": "object"}},
      }), hidden=True)
def record_cleanup(args: Args, ctx: ToolContext) -> Content:
    payload: RecordCleanupResultPayload = {"kept": args.get("kept", []), "closed": args.get("closed", [])}
    result = checked(ask_raw(ctx, "recordCleanupResult", payload, args), object)
    return result if isinstance(result, Failed) else as_json(result)
