"""bm, the owner's CLI over the tools: collection status, domains, predictions, the decision log, insights, tabs."""

# Profile aliases come from BROWSER_MANAGE_ALIASES ("work=edge-54f24d93,personal=edge-59a2f80d"), never from the code
# (D8): a name without an alias goes to the tools as given (popup names like `work` resolve there anyway)
import json
import os
import re
import sys
from collections.abc import Callable, Mapping
from typing import Any
from urllib.parse import urlparse

from browser_manage.analysis.classifier import COLD_START_DECISIONS, HIGH_CONFIDENCE_DECISIONS
# app wires every tool module (tools/catalog.py): the registry is full before a command runs one
from browser_manage.app import make_context, server_version
from browser_manage.core.numbers import MS_PER_S
from browser_manage.core.results import Failed, text_of
from browser_manage.shared.contract import DECISION_LOG_CAP, RULES
from browser_manage.tools.context import ToolContext
from browser_manage.tools.pipeline import run_tool

ALIASES_ENV = "BROWSER_MANAGE_ALIASES"
DEFAULT_PROFILE = "work"
# Decision-log features compared between closed and kept tabs in `bm insights`
PROFILE_FEATURES = ['ageMinutes', 'idleMinutes', 'activationCount', 'totalFocusMs', 'sessionCount', 'avgGapMinutes']
MS_PER_MINUTE = 60000
MINUTES_PER_DAY = 1440
INSIGHTS_MIN = 10
DISPOSABLE_MIN_CLOSES = 3
STICKY_MIN_OPENED = 50
STICKY_MAX_CLOSED = 2
ONESHOT_MAX_ACTIVATIONS = 1.5
ONESHOT_SHOWN = 10
DOMAINS_MIN_OPENED = 10
LIKELY, MAYBE = 0.7, 0.4
LOG_ENTRIES = 20
TABLE_RULE = 95
WIDE_RULE = 105
LOG_RULE = 100
TABS_RULE = 97
TITLE_CHARS = 45
TAB_TITLE_CHARS = 38
TAB_DOMAIN_CHARS = 33
PERCENT = 100
# The browser's own pages and the web stores (the contract's rule, as the extension's core/urls.js isBrowserPage
# applies it), and extension pages: never seeded as kept
BROWSER_PAGE_RE = re.compile(RULES['browserPage']['pattern'])
EXTENSION_PARTS = ('chrome-extension://', 'extension://')


def aliases(environ: Mapping[str, str] = os.environ) -> dict[str, str]:
    """name -> profile key pairs from BROWSER_MANAGE_ALIASES ('name=key', separated by commas or spaces)."""
    pairs = (p.partition("=") for p in environ.get(ALIASES_ENV, "").replace(",", " ").split())
    return {name.strip(): key.strip() for name, eq, key in pairs if eq and name.strip() and key.strip()}


def resolve_profile(name: str | None, table: Mapping[str, str]) -> str:
    """A profile argument: its alias's key, else the name itself (DEFAULT_PROFILE when none is given)."""
    name = name or DEFAULT_PROFILE
    return table.get(name, name)


def call(ctx: ToolContext, tool: str, args: dict[str, Any] | None = None) -> Any:
    """Run a tool and return its JSON (a {data} answer unwrapped); exit with its message when the tool fails."""
    result = run_tool(tool, args or {}, ctx)
    if isinstance(result, Failed):
        sys.exit(f'{tool}: {text_of(result)}')
    data = json.loads(text_of(result))
    if isinstance(data, dict) and 'data' in data:
        return data['data']
    return data


def _readiness(closed: int, kept: int) -> str:
    """The classifier's tier for this many closed and kept decisions (analysis.classifier's rule)."""
    readiness = closed + kept
    if readiness < COLD_START_DECISIONS:
        return f'COLD START ({COLD_START_DECISIONS - readiness} more decisions needed)'
    if not closed or not kept:
        return 'COLD START (needs both closed and kept decisions)'
    if readiness < HIGH_CONFIDENCE_DECISIONS:
        return f'LOW CONFIDENCE ({HIGH_CONFIDENCE_DECISIONS - readiness} more decisions to high)'
    return 'HIGH CONFIDENCE'


def cmd_status(ctx: ToolContext, profile: str) -> None:
    """Show data collection status."""
    log = call(ctx, 'browser_get_decision_log', {'profile': profile})
    stats = call(ctx, 'browser_get_domain_stats', {'profile': profile})
    closed = [d for d in log if d.get('outcome') == 'closed']
    kept = [d for d in log if d.get('outcome') == 'kept']
    manual = [d for d in closed if d.get('source') == 'manual']
    ext = [d for d in closed if d.get('source') == 'extension']
    print(f'Decisions: {len(log)}/{DECISION_LOG_CAP} (closed={len(closed)} kept={len(kept)})')
    print(f'Sources:   manual={len(manual)} extension={len(ext)} cleanup={len(kept)}')
    print(f'Domains:   {len(stats)} tracked')
    print(f'\nPredictions: {_readiness(len(closed), len(kept))}')
    if not kept:
        print('\nWARNING: 0 "kept" decisions: no predictions until some tabs are recorded as kept.')
        print('Run: bm seed-kept <profile> to record kept tabs from current session.')


def _lifespan(minutes: float) -> str:
    """Minutes as '42m' under a day, else days ('1.5d')."""
    return f'{minutes:.0f}m' if minutes < MINUTES_PER_DAY else f'{minutes / MINUTES_PER_DAY:.1f}d'


def cmd_domains(ctx: ToolContext, profile: str) -> None:
    """Show per-domain behavior report."""
    stats = call(ctx, 'browser_get_domain_stats', {'profile': profile})
    if not stats:
        print('No domain stats yet.')
        return
    print(f'{"Domain":<50} {"Close":>5} {"Keep":>5} {"Alive":>5} {"CloseRate":>9} {"AvgLife":>8} {"AvgAct":>7}')
    print('-' * TABLE_RULE)
    for dom, s in sorted(stats.items(), key=lambda x: -(x[1].get('totalClosed', 0) + x[1].get('totalKept', 0))):
        total = s.get('totalClosed', 0) + s.get('totalKept', 0)
        if total == 0 and s.get('totalOpened', 0) < DOMAINS_MIN_OPENED:
            continue
        close_rate = s.get('totalClosed', 0) / total * PERCENT if total > 0 else 0
        life_str = _lifespan(s.get('avgLifespanMinutes', 0))
        print(f'{dom:<50} {s.get("totalClosed", 0):>5} {s.get("totalKept", 0):>5} {s.get("totalOpened", 0):>5} '
              f'{close_rate:>8.0f}% {life_str:>8} {s.get("avgActivations", 0):>6.1f}')


def cmd_predictions(ctx: ToolContext, profile: str) -> None:
    """Show dispose predictions for current tabs."""
    preds = call(ctx, 'browser_get_predictions', {'profile': profile})
    if not preds:
        print('No predictions available.')
        return
    if not any(p.get('dispose_probability') is not None for p in preds):
        first = preds[0]
        print(f'Predictions not ready: {first.get("confidence", "")} '
              f'(total_decisions={first.get("total_decisions", 0)})')
        print(f'Need {COLD_START_DECISIONS} closed + kept decisions, some of each, before predicting.')
        return
    print(f'{"Prob":>5} {"Confidence":>10} {"Domain":<40} {"Title":<45}')
    print('-' * WIDE_RULE)
    for p in preds:
        prob = p.get('dispose_probability')
        if prob is None:
            continue
        marker = 'X' if prob > LIKELY else '~' if prob > MAYBE else '.'
        print(f'{prob:>4.0%} {marker} {p.get("confidence", "?"):>10} {p.get("domain", ""):<40} '
              f'{p.get("title", "")[:TITLE_CHARS]}')


def _domain(url: str) -> str:
    """Host of a URL without a leading www."""
    return (urlparse(url).hostname or '').removeprefix('www.')


def internal_page(url: str) -> bool:
    """Whether a URL is a browser page (rules.browserPage but its except list, e.g. about:blank) or an extension's."""
    browser_page = url not in RULES['browserPage']['except'] and bool(BROWSER_PAGE_RE.search(url))
    return browser_page or any(p in url for p in EXTENSION_PARTS)


def cmd_seed_kept(ctx: ToolContext, profile: str) -> None:
    """Record current open tabs as 'kept' to seed the classifier."""
    tabs = call(ctx, 'browser_get_tabs_ext', {'profile': profile})
    # Internal pages are skipped
    kept_items = [{'tabId': t['id'], 'domain': _domain(t.get('url', ''))} for t in tabs
                  if not internal_page(t.get('url', ''))]
    result = call(ctx, 'browser_record_cleanup', {'profile': profile, 'kept': kept_items, 'closed': []})
    print(f'Recorded {len(kept_items)} tabs as "kept"')
    print(json.dumps(result, indent=2))


def cmd_log(ctx: ToolContext, profile: str, n: int = LOG_ENTRIES) -> None:
    """Show recent decision log entries."""
    log = call(ctx, 'browser_get_decision_log', {'profile': profile})
    print(f'{"Time":>8} {"Outcome":>8} {"Source":>10} {"Domain":<40} {"Age":>6} {"Idle":>6} {"Act":>4} {"Focus":>8}')
    print('-' * LOG_RULE)
    now = ctx.clock.time() * MS_PER_S
    for d in reversed(log[-n:]):
        ago_str = _lifespan((now - d.get('timestamp', 0)) / MS_PER_MINUTE)
        f = d.get('features', {})
        focus_ms = f.get('totalFocusMs', 0)
        focus_str = f'{focus_ms / MS_PER_S:.0f}s' if focus_ms < MS_PER_MINUTE else f'{focus_ms / MS_PER_MINUTE:.1f}m'
        print(f'{ago_str:>8} {d.get("outcome", ""):>8} {d.get("source", ""):>10} {d.get("domain", ""):<40} '
              f'{f.get("ageMinutes", 0):>5.0f}m {f.get("idleMinutes", 0):>5.0f}m {f.get("activationCount", 0):>4} '
              f'{focus_str:>8}')


def _print_profile(title: str, decisions: list[dict[str, Any]]) -> None:
    """Avg/min/max of each PROFILE_FEATURES value over some decisions."""
    print(title)
    for feat in PROFILE_FEATURES:
        vals = [d.get('features', {}).get(feat, 0) for d in decisions]
        avg = sum(vals) / len(vals)
        mn, mx = min(vals), max(vals)
        unit = 'ms' if 'Ms' in feat else 'm' if 'Minutes' in feat else ''
        print(f'  {feat:<25} avg={avg:>10.1f}{unit}  min={mn:>10.1f}  max={mx:>10.1f}')


def _print_domains(stats: dict[str, Any]) -> None:
    """The disposable, sticky and one-shot domains of the domain stats."""
    print(f'\n=== DISPOSABLE DOMAINS (close-only, {DISPOSABLE_MIN_CLOSES}+ closes) ===')
    for dom, s in sorted(stats.items(), key=lambda x: -x[1].get('totalClosed', 0)):
        if s.get('totalClosed', 0) >= DISPOSABLE_MIN_CLOSES and s.get('totalKept', 0) == 0:
            print(f'  {dom:<50} closed={s["totalClosed"]:>3}  avgLife={s.get("avgLifespanMinutes", 0):>6.0f}m')
    print('\n=== STICKY DOMAINS (high survived, low close) ===')
    for dom, s in sorted(stats.items(), key=lambda x: -x[1].get('totalOpened', 0)):
        opened, closed_n = s.get('totalOpened', 0), s.get('totalClosed', 0)
        if opened >= STICKY_MIN_OPENED and closed_n <= STICKY_MAX_CLOSED:
            print(f'  {dom:<50} survived={opened:>4}  closed={closed_n:>2}')
    oneshots = [d for d, s in stats.items() if s.get('totalClosed', 0) == 1 and s.get('totalKept', 0) == 0
                and s.get('avgActivations', 0) <= ONESHOT_MAX_ACTIVATIONS]
    if oneshots:
        print(f'\n=== ONE-SHOT DOMAINS ({len(oneshots)} domains, opened once then closed) ===')
        for dom in oneshots[:ONESHOT_SHOWN]:
            print(f'  {dom}')


def cmd_insights(ctx: ToolContext, profile: str) -> None:
    """Show behavioral insights from collected data."""
    log = call(ctx, 'browser_get_decision_log', {'profile': profile})
    stats = call(ctx, 'browser_get_domain_stats', {'profile': profile})
    if len(log) < INSIGHTS_MIN:
        print(f'Not enough data ({len(log)} decisions). Need at least {INSIGHTS_MIN}.')
        return
    closed = [d for d in log if d.get('outcome') == 'closed']
    kept = [d for d in log if d.get('outcome') == 'kept']
    # Avg features of closed tabs, then of kept tabs
    if closed:
        _print_profile('=== CLOSED TAB PROFILE ===', closed)
    if kept:
        _print_profile('\n=== KEPT TAB PROFILE ===', kept)
    _print_domains(stats)


def cmd_tabs(ctx: ToolContext, profile: str) -> None:
    """Show current tabs with their group and domain."""
    tabs = call(ctx, 'browser_get_tabs_ext', {'profile': profile})
    print(f'{"Group":<12} {"Temp":>6} {"Title":<40} {"Domain":<35}')
    print('-' * TABS_RULE)
    for t in tabs:
        gid = t.get('groupId', -1)
        group = f'grp-{gid}' if gid != -1 else 'ungrouped'
        # Per-tab tracking isn't in this listing: the domain only
        print(f'{group:<12} {"":>6} {t.get("title", "")[:TAB_TITLE_CHARS]:<40} '
              f'{_domain(t.get("url", ""))[:TAB_DOMAIN_CHARS]:<35}')


COMMANDS: dict[str, tuple[str, Callable[[ToolContext, str], None]]] = {
    'status': ('Show data collection status', cmd_status),
    'domains': ('Per-domain behavior report', cmd_domains),
    'predictions': ('Dispose predictions for current tabs', cmd_predictions),
    'seed-kept': ('Record current open tabs as kept', cmd_seed_kept),
    'log': ('Recent decision log entries', cmd_log),
    'insights': ('Behavioral insights from data', cmd_insights),
    'tabs': ('Current tabs overview', cmd_tabs),
}


def usage(table: Mapping[str, str]) -> None:
    """Print the commands and the profile aliases."""
    print('Usage: bm <command> [profile]')
    known = ", ".join(f"{k}={v}" for k, v in table.items())
    print(f'Profiles: {known or f"(no aliases: set {ALIASES_ENV}=name=key,...)"}')
    print('\nCommands:')
    for name, (desc, _) in COMMANDS.items():
        print(f'  {name:<15} {desc}')


def main(argv: list[str] | None = None, ctx: ToolContext | None = None,
         environ: Mapping[str, str] = os.environ) -> None:
    """bm <command> [profile]: run one command (ctx: the tools' context, the real one by default)."""
    args = sys.argv[1:] if argv is None else argv
    table = aliases(environ)
    if not args or args[0] in ('-h', '--help', 'help'):
        usage(table)
        return
    if args[0] not in COMMANDS:
        print(f'Unknown command: {args[0]}')
        print(f'Available: {", ".join(COMMANDS)}')
        sys.exit(1)
    _, fn = COMMANDS[args[0]]
    fn(ctx or make_context(server_version()), resolve_profile(args[1] if len(args) > 1 else None, table))


if __name__ == '__main__':
    main()
