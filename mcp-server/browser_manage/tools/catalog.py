"""Every tool module, imported in the order tools/list shows their tools (BASE's order): REGISTRY is full after."""

# Registration order is import order, and no tool module imports another, so these lines set the listing order
from . import tabs
from . import profiles
from . import learning
from . import reports
from . import script
from . import page
from . import download
from . import capture
from . import actions
from . import debug
from . import batch
from . import record
from . import sheets

MODULES = (tabs, profiles, learning, reports, script, page, download, capture, actions, debug, batch, record, sheets)
