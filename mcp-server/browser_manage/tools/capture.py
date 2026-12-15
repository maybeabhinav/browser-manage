"""Tab screenshots (background tabs too) returned as images plus a saved file; viewport emulation."""

import json
from typing import Literal

from browser_manage.core.results import Args, Content, Failed, fail, text
from browser_manage.gen.contract_types import SetViewportPayload

from .context import ToolContext, ask
from .registry import tool
from .schemas import REF_PROP, TAB_ID, schema
from .shots import ShotRequest, screenshot

VIEWPORT_KEYS: tuple[Literal["width", "height", "dpr", "mobile", "reset"], ...] = (
    "width", "height", "dpr", "mobile", "reset")


@tool("browser_screenshot", "Screenshot a tab (background too): image + saved path. Crop with selector, ref or clip; "
      "full_page up to 8000px, tile=true for all of it as several images.", schema({
          **TAB_ID,
          "full_page": {"type": "boolean", "default": False},
          "tile": {"type": "boolean", "default": False},
          "selector": {"type": "string", "description": "Crop to this element"},
          **REF_PROP,
          "clip": {"type": "object", "description": "CSS px, viewport-relative",
                   "properties": {"x": {"type": "number"}, "y": {"type": "number"}, "width": {"type": "number"},
                                  "height": {"type": "number"}},
                   "required": ["width", "height"]},
          "format": {"type": "string", "enum": ["jpeg", "png"], "default": "jpeg"},
          "path": {"type": "string", "description": "Absolute; default: the run dir, pruned after a day"},
          "overwrite": {"type": "boolean", "default": False},
      }, ["tab_id"]))
def browser_screenshot(args: Args, ctx: ToolContext) -> Content:
    clip = args.get("clip")
    if clip is not None and not (isinstance(clip, dict) and clip.get("width") and clip.get("height")):
        return fail("Error: clip needs width and height (CSS px, viewport-relative)")
    path, overwrite = args.get("path"), bool(args.get("overwrite"))
    # Tiles (<path>_1, _2…) are checked again as each is written
    if path and (err := ctx.files.out_path_error(path, overwrite)):
        return fail(err)
    return screenshot(ctx, ShotRequest(args["tab_id"], args.get("profile"), args.get("full_page", False),
                                       args.get("format", "jpeg"), path, selector=args.get("selector"),
                                       ref=args.get("ref"), clip=clip, tile=args.get("tile", False),
                                       overwrite=overwrite))


@tool("browser_set_viewport", "Emulate a viewport (width x height CSS px, dpr, mobile) on a tab until reset=true "
      "(the infobar shows meanwhile). No size and no reset: report the current one.", schema({
          **TAB_ID,
          "width": {"type": "integer"},
          "height": {"type": "integer"},
          "dpr": {"type": "number", "default": 1},
          "mobile": {"type": "boolean", "default": False},
          "reset": {"type": "boolean", "default": False},
      }, ["tab_id"]))
def browser_set_viewport(args: Args, ctx: ToolContext) -> Content:
    if not args.get("reset") and (args.get("width") is None) != (args.get("height") is None):
        return fail("Error: give both width and height")
    payload: SetViewportPayload = {"tabId": args["tab_id"]}
    for k in VIEWPORT_KEYS:
        if k in args:
            payload[k] = args[k]
    r = ask(ctx, "setViewport", payload, args, expect=object)
    if isinstance(r, Failed):
        return r
    return [text(json.dumps(r))]
