#!/usr/bin/env python3
"""Native messaging host for the Tab Manager extension: the rewrite's (bm_host), host.py's replacement at the swap."""

# The browser starts this file through its shebang, often under the macOS system Python (3.9): bm_host and bm_shared
# stay 3.9-safe, and both import from this file's dir (sys.path[0])
from bm_host.host import main

if __name__ == "__main__":
    main()
