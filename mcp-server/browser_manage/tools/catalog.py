"""Every tool module, imported in the order tools/list shows their tools (BASE's order): REGISTRY is full after."""

# Registration order is import order, and no tool module imports another, so these lines set the listing order. Each
# import is re-exported (`as`), and MODULES is read off them, so the list is written once. app.py takes the full
# REGISTRY from here
from types import ModuleType

from . import tabs as tabs
from . import profiles as profiles
from . import learning as learning
from . import reports as reports
from . import script as script
from . import page as page
from . import download as download
from . import capture as capture
from . import actions as actions
from . import debug as debug
from . import batch as batch
from . import record as record
from . import sheets as sheets
from .registry import REGISTRY as REGISTRY

# The tool modules, in listing order: this module's imports
MODULES = tuple(m for m in dict(globals()).values() if isinstance(m, ModuleType))
