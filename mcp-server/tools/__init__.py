"""The tools package facade: re-exports the registry, argument checks, dispatch and shared helpers from their submodules."""

# server.py, bm.py and the tests import from here; tool modules import from the submodules (results, shapes, schemas, files,
# registry, args, handles, dispatch), which never import this facade's names, so there is no import cycle through it

from tools.results import Args, Content, Failed, as_json, ext_call, ext_error, ext_result, ext_send, fail, tab_id_error, text, text_of, unwrap
from tools.shapes import Tab, as_list, tab_list, tab_row
from tools.schemas import (OBSERVE_PROPS, OBSERVE_TIMEOUT_MS, OBSERVE_TIMEOUT_RANGE_MS, PROFILE_PROP, REF_PROP, TAB_ID, TAB_IDS,
                           observe_payload, schema)
# The file path policy lives in tools/files.py; re-exported so `from tools import write_out` keeps working
from tools.files import guarded_dirs, new_tmp_file, out_path_error, path_policy_error, write_out
from tools.registry import REGISTRY, Entry, Handler, listed, tool
from tools.args import ARG_HINTS, ARG_SYNONYMS, NUMBER_RE, TOOL_SYNONYMS, coerce, prepare, unknown_tool_error
from tools.handles import HANDLE_RE, resolve_handles
from tools.dispatch import dispatch

__all__ = [
    # results
    "Args", "Content", "Failed", "text", "text_of", "as_json", "fail", "ext_error", "ext_result", "ext_call", "ext_send", "unwrap", "tab_id_error",
    # shapes
    "Tab", "as_list", "tab_list", "tab_row",
    # schemas
    "PROFILE_PROP", "schema", "TAB_ID", "TAB_IDS", "REF_PROP", "OBSERVE_PROPS", "OBSERVE_TIMEOUT_MS", "OBSERVE_TIMEOUT_RANGE_MS",
    "observe_payload",
    # files
    "guarded_dirs", "new_tmp_file", "out_path_error", "path_policy_error", "write_out",
    # registry
    "Handler", "Entry", "REGISTRY", "tool", "listed",
    # args
    "ARG_SYNONYMS", "ARG_HINTS", "TOOL_SYNONYMS", "NUMBER_RE", "unknown_tool_error", "coerce", "prepare",
    # handles
    "HANDLE_RE", "resolve_handles",
    # dispatch
    "dispatch",
]
