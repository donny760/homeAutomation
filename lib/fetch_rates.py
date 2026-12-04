"""
SDG&E EV-TOU-2 / EV-TOU-5 rate fetching + TOU period classification.
Run on startup (auto-refreshes if stale) or manually: py fetch_rates.py
"""
import io
import json
import os
import re
import requests
import pdfplumber
from datetime import datetime, date, timedelta

BASE_DIR      = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RATES_PATH    = os.path.join(BASE_DIR, 'rates.json')
HOLIDAYS_PATH = os.path.join(BASE_DIR, 'holidays.json')

# Rate fields compared to detect a genuine rate change (order matches the
# baseline SELECT in fetch_ev_tou2_rates).
_RATE_KEYS = ('summer_on_peak', 'summer_off_peak', 'summer_super_off_peak',
              'winter_on_peak', 'winter_off_peak', 'winter_super_off_peak',
              'base_services_charge_per_day')

# The historical default setting. 'EV-TOU' is the link-text search term that
# finds the combined "Schedule EV-TOU and EV-TOU-2" PDF, whose EV-TOU-2 section
# is the one this account was on. Any other value names its own schedule.
DEFAULT_SCHEDULE = 'EV-TOU'


def _schedule_section(schedule_name: str) -> str:
    """PDF section heading (after 'SCHEDULE ') for a schedule setting."""
    name = (schedule_name or DEFAULT_SCHEDULE).strip()
    return 'EV-TOU-2' if name.upper() == DEFAULT_SCHEDULE else name


def _panel_key(schedule_name: str) -> str:
    """Accordion panel title on the rates page: 'EV-TOU-5' -> 'EV-TOU5'."""
    return re.sub(r'-(\d+)$', r'\1', _schedule_section(schedule_name))


def _atomic_write_json(path, data):
    """Write JSON via temp + os.replace so a kill mid-write can't truncate
    the destination file. UTF-8 explicit since Windows defaults to cp1252."""
    tmp = path + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, indent=2)
        os.replace(tmp, path)
    except OSError:
        # Don't leave an orphaned .tmp behind (a stale one has blocked the
        # replace with WinError 5 before). Callers still see the exception.
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


# ── SDG&E holiday calendar ────────────────────────────────────────────────────

def _nth_weekday(year, month, weekday, n):
    """Return the nth occurrence of weekday (0=Mon..6=Sun) in month."""
    d = date(year, month, 1)
    days_ahead = weekday - d.weekday()
    if days_ahead < 0:
        days_ahead += 7
    d += timedelta(days=days_ahead)
    d += timedelta(weeks=n - 1)
    return d


def _last_monday(year, month):
    if month == 12:
        next_month = date(year + 1, 1, 1)
    else:
        next_month = date(year, month + 1, 1)
    d = next_month - timedelta(days=1)
    while d.weekday() != 0:
        d -= timedelta(days=1)
    return d


def generate_sdge_holidays(year):
    return sorted([
        date(year, 1, 1),                       # New Year's Day
        _nth_weekday(year, 2, 0, 3),            # Presidents' Day: 3rd Monday Feb
        _last_monday(year, 5),                   # Memorial Day: last Monday May
        date(year, 7, 4),                        # Independence Day
        _nth_weekday(year, 9, 0, 1),            # Labor Day: 1st Monday Sep
        date(year, 11, 11),                      # Veterans Day
        _nth_weekday(year, 11, 3, 4),           # Thanksgiving: 4th Thursday Nov
        date(year, 12, 25),                      # Christmas Day
    ])


def load_or_generate_holidays():
    """Load holidays.json, regenerating if missing, corrupt, or from a
    different year. Tolerates concurrent deletion (deploy, manual edit) and
    truncated/invalid JSON by falling through to regeneration."""
    current_year = date.today().year
    try:
        with open(HOLIDAYS_PATH, encoding='utf-8') as f:
            data = json.load(f)
        if data.get('year') == current_year:
            return {date.fromisoformat(d) for d in data['dates']}
    except (FileNotFoundError, json.JSONDecodeError, KeyError, ValueError):
        pass
    holidays = generate_sdge_holidays(current_year)
    _atomic_write_json(HOLIDAYS_PATH, {
        'year':      current_year,
        'dates':     [d.isoformat() for d in holidays],
        'generated': date.today().isoformat(),
    })
    return set(holidays)


# Loaded once at module level
SDGE_HOLIDAYS = load_or_generate_holidays()


def is_sdge_holiday(d: date) -> bool:
    return d in SDGE_HOLIDAYS


_HOLIDAY_NAMES = {
    (1, 1): "New Year's Day", (7, 4): 'Independence Day',
    (11, 11): "Veterans Day", (12, 25): 'Christmas Day',
}


def holiday_name(d: date) -> str:
    """Return display name for an SDG&E holiday date."""
    key = (d.month, d.day)
    if key in _HOLIDAY_NAMES:
        return _HOLIDAY_NAMES[key]
    if d.month == 2 and d.weekday() == 0 and 15 <= d.day <= 21:
        return "Presidents' Day"
    if d.month == 5 and d.weekday() == 0 and d.day >= 25:
        return 'Memorial Day'
    if d.month == 9 and d.weekday() == 0 and d.day <= 7:
        return 'Labor Day'
    if d.month == 11 and d.weekday() == 3 and 22 <= d.day <= 28:
        return 'Thanksgiving'
    return 'SDG&E Holiday'


# ── TOU period classification ─────────────────────────────────────────────────

_DEFAULT_TOU_PERIODS = {
    'weekday': {
        'on_peak':        [[16, 21]],
        'super_off_peak': [[0, 6], [10, 14]],
    },
    'weekend_holiday': {
        'on_peak':        [[16, 21]],
        'super_off_peak': [[0, 14]],
    },
}


def _hour_in_ranges(h, ranges):
    """Check if hour h falls within any [start, end) range."""
    return any(s <= h < e for s, e in ranges)


def holiday_super_off_peak(hour: int, periods: dict = None) -> bool:
    """True if *hour* falls in the weekend/holiday super off-peak window."""
    p = periods or _DEFAULT_TOU_PERIODS
    ranges = p.get('weekend_holiday', {}).get('super_off_peak', [])
    return _hour_in_ranges(hour, ranges)


def tou_period(dt: datetime, periods: dict = None):
    """Return (season, period) for a local datetime.

    periods: optional TOU period definitions dict (from DB setting).
    Falls back to _DEFAULT_TOU_PERIODS if not provided.
    """
    p = periods or _DEFAULT_TOU_PERIODS
    season     = 'summer' if dt.month in [6, 7, 8, 9, 10] else 'winter'
    h          = dt.hour
    is_weekend = dt.weekday() >= 5
    is_holiday = is_sdge_holiday(dt.date())

    day_type = 'weekend_holiday' if (is_weekend or is_holiday) else 'weekday'
    rules = p.get(day_type, {})

    if _hour_in_ranges(h, rules.get('on_peak', [])):
        return season, 'on_peak'
    if _hour_in_ranges(h, rules.get('super_off_peak', [])):
        return season, 'super_off_peak'
    return season, 'off_peak'


# ── TOU period HTML parsing ───────────────────────────────────────────────────

def _parse_time_str(s: str) -> int:
    """Convert a time string like '4:00 p.m.' or 'Midnight' to a 24-hour hour int."""
    s = s.strip()
    if s.lower() in ('midnight', '12:00 a.m.'):
        return 0
    if s.lower() == 'noon':
        return 12
    m = re.match(r'(\d+)(?::\d+)?\s*(a\.m\.|p\.m\.)', s, re.IGNORECASE)
    if not m:
        raise ValueError(f'Cannot parse time: {s!r}')
    hour = int(m.group(1))
    ampm = m.group(2).lower().replace('.', '')
    if ampm == 'pm' and hour != 12:
        hour += 12
    elif ampm == 'am' and hour == 12:
        hour = 0
    return hour


def _parse_ev_tou2_tou_periods(html: str, schedule_name: str = DEFAULT_SCHEDULE) -> dict | None:
    """Parse a schedule's TOU windows from the SDG&E total-electric-rates page HTML.

    Returns our standard tou_periods dict, or None if the panel can't be found/parsed.
    Never raises — rate fetch must succeed regardless of TOU parse outcome.
    """
    try:
        idx = html.find(_panel_key(schedule_name))
        if idx < 0:
            return None
        panel_start = html.find('panel-collapse', idx)
        if panel_start < 0:
            return None
        # Panel ends at the opening of the next sibling panel
        panel_end = html.find('<div class="panel panel-default', panel_start)
        panel_html = html[panel_start:panel_end if panel_end > 0 else panel_start + 6000]

        tables = re.findall(r'<table[^>]*>(.*?)</table>', panel_html, re.DOTALL)
        if len(tables) < 2:
            return None

        def parse_table(tbl: str) -> dict:
            out = {}
            for row in re.findall(r'<tr[^>]*>(.*?)</tr>', tbl, re.DOTALL):
                cells = re.findall(r'<t[dh][^>]*>(.*?)</t[dh]>', row, re.DOTALL)
                if len(cells) < 2:
                    continue
                name = re.sub(r'<[^>]+>', '', cells[0]).strip().lower()
                if 'peak' not in name:
                    continue
                # Use summer column (cells[1]); summer == winter for EV-TOU-2/-5
                raw = re.sub(r'<br\s*/?>', '\n', cells[1], flags=re.IGNORECASE)
                raw = re.sub(r'<[^>]+>', '', raw)
                raw = re.sub(r'&[a-z]+;', ' ', raw)
                ranges = []
                for part in re.split(r'[\n;,]', raw):
                    part = part.strip()
                    m = re.match(r'(.+?)\s*[-–]\s*(.+)', part) or \
                        re.match(r'(.+?)\s+to\s+(.+)', part, re.IGNORECASE)
                    if not m:
                        continue
                    try:
                        ranges.append([_parse_time_str(m.group(1)), _parse_time_str(m.group(2))])
                    except ValueError:
                        continue
                if ranges:
                    out[name] = ranges
            return out

        wd = parse_table(tables[0])
        wk = parse_table(tables[1])

        def get(data, key):
            for k, v in data.items():
                if key in k:
                    return v
            return []

        result = {
            'weekday':         {'on_peak': get(wd, 'on-peak'), 'super_off_peak': get(wd, 'super')},
            'weekend_holiday': {'on_peak': get(wk, 'on-peak'), 'super_off_peak': get(wk, 'super')},
        }
        # Sanity: both day types must have both period types
        for dt in ('weekday', 'weekend_holiday'):
            if not result[dt]['on_peak'] or not result[dt]['super_off_peak']:
                return None
        return result
    except Exception:
        return None


# ── Rate file helpers ─────────────────────────────────────────────────────────

def load_rates() -> dict:
    if os.path.exists(RATES_PATH):
        with open(RATES_PATH) as f:
            return json.load(f)
    return {}


def rates_are_stale(rates: dict, days: int = 30) -> bool:
    updated = rates.get('updated')
    if not updated:
        return True
    try:
        age = (datetime.now() - datetime.fromisoformat(updated)).days
        return age > days
    except Exception:
        return True


def current_rate(rates: dict) -> float:
    season, period = tou_period(datetime.now())
    return rates.get(f'{season}_{period}', 0.0)


# ── Page scraping + PDF fetch + parse ─────────────────────────────────────────

def _discover_current_pdf(page_url: str, schedule_name: str = 'EV-TOU') -> tuple:
    """Scrape SDG&E rates page to find the current PDF link for a schedule.

    Returns (pdf_url, effective_date_str, label) or raises if not found.
    effective_date_str is 'YYYY-MM-DD'.
    """
    resp = requests.get(page_url, timeout=30)
    resp.raise_for_status()
    html = resp.text

    # Find all <a> tags whose text contains the schedule name
    # Pattern: <a ... href="...pdf"...>DATE_RANGE, Schedule EV-TOU...</a>
    pattern = re.compile(
        r'<a[^>]+href="([^"]+\.pdf)"[^>]*>([^<]*' + re.escape(schedule_name) + r'[^<]*)</a>',
        re.IGNORECASE
    )
    # Keep only labels naming exactly this schedule. A substring match would let
    # 'EV-TOU-5' pick up 'EV-TOU-5 CARE', 'EV-TOU-5 MB' or 'EV-TOU-5-P' — the
    # name must end the label or be followed by 'and'/'&' ('Schedule EV-TOU and
    # EV-TOU-2', which is how the default 'EV-TOU' setting finds its PDF).
    exact = re.compile(
        re.escape(schedule_name) + r'(?![\w-])(?=\s*$|\s+(?:and|&amp;|&)\s)',
        re.IGNORECASE
    )
    matches = [(u, l) for u, l in pattern.findall(html) if exact.search(l.strip())]
    if not matches:
        raise ValueError(f'No PDF links found for schedule "{schedule_name}" at {page_url}')

    # Find the "Current" entry — its label contains "Current"
    current_url = None
    current_label = None
    for url, label in matches:
        if 'current' in label.lower():
            current_url = url
            current_label = label.strip()
            break

    if not current_url:
        # Fallback: use the first match (typically the most recent)
        current_url = matches[0][0]
        current_label = matches[0][1].strip()

    # Ensure absolute URL
    if current_url.startswith('/'):
        from urllib.parse import urlparse
        parsed = urlparse(page_url)
        current_url = f'{parsed.scheme}://{parsed.netloc}{current_url}'

    # Parse effective date from label like "1/1/26 - Current" or "10/1/25 - 12/31/25"
    date_match = re.match(r'(\d{1,2})[/\-](\d{1,2})[/\-](\d{2,4})', current_label)
    if date_match:
        mo, day, yr = date_match.groups()
        yr = int(yr) if len(yr) == 4 else 2000 + int(yr)
        eff_date = f'{yr}-{int(mo):02d}-{int(day):02d}'
    else:
        eff_date = date.today().isoformat()

    return current_url, eff_date, current_label, html


def _parse_ev_tou2_pdf(pdf_content: bytes, schedule_name: str = DEFAULT_SCHEDULE) -> dict:
    """Extract a schedule's rates from its total-rates PDF. Returns rate dict.

    EV-TOU-2 and EV-TOU-5 PDFs share one layout (verified on the 8/1/26
    tables): a 'SCHEDULE <name>' heading, Summer/Winter rows whose last
    number is the total rate, then the Base Services Charge ($/Day) line.
    """
    with pdfplumber.open(io.BytesIO(pdf_content)) as pdf:
        text = pdf.pages[0].extract_text()

    section = _schedule_section(schedule_name)
    # Exact heading: 'SCHEDULE EV-TOU' must not match 'SCHEDULE EV-TOU-2'.
    heading = re.compile(r'^SCHEDULE ' + re.escape(section) + r'(?![\w-])')
    lines = text.split('\n')
    ev_tou2_start = next(
        (i for i, l in enumerate(lines) if heading.match(l.strip())),
        None
    )
    if ev_tou2_start is None:
        raise ValueError(f'Could not find SCHEDULE {section} section in PDF')

    rates = {}
    season = None
    for line in lines[ev_tou2_start:]:
        if line.strip() in ('Summer', 'Winter'):
            season = line.strip().lower()
            continue
        nums = re.findall(r'\d+\.\d+', line)
        if not nums or not season:
            continue
        last = float(nums[-1])
        if 'On-Peak' in line and 'Super' not in line:
            rates[f'{season}_on_peak'] = last
        elif 'Off-Peak' in line and 'Super' not in line:
            rates[f'{season}_off_peak'] = last
        elif 'Super Off-Peak' in line:
            rates[f'{season}_super_off_peak'] = last
        elif 'Base Services Charge' in line and '$/Day' in line:
            rates['base_services_charge_per_day'] = last
            break
    return rates


def fetch_ev_tou2_rates(page_url: str = None, schedule_name: str = None,
                        db_path: str = None, schedule_since: str = None) -> dict:
    """Scrape SDG&E rates page, find the schedule's current PDF, parse, store.

    Args:
        page_url: URL of the SDG&E rates listing page (default from settings or hardcoded)
        schedule_name: Schedule name to search for (default 'EV-TOU' = EV-TOU-2)
        db_path: Path to SQLite database for storing rate_history
        schedule_since: ISO date the account moved onto this schedule
            (`rate_schedule_since` setting). The stored row's effective date is
            the later of this and the PDF's own date, so switching plans never
            reprices days billed under the previous one.
    """
    if page_url is None:
        page_url = 'https://www.sdge.com/total-electric-rates'
    if schedule_name is None:
        schedule_name = DEFAULT_SCHEDULE
    schedule_since = (schedule_since or '').strip()
    if schedule_since:
        try:
            date.fromisoformat(schedule_since)
        except ValueError:
            raise ValueError(f'Schedule start date "{schedule_since}" is not YYYY-MM-DD')
    elif schedule_name.strip().upper() != DEFAULT_SCHEDULE:
        # Without a start date the row would be dated from the PDF label (e.g.
        # 8/1/26), retroactively repricing months billed under the old plan.
        raise ValueError(f'Schedule "{schedule_name}" needs a Schedule start date '
                         '(Settings > SDG&E Rates) before rates can be stored')

    # Step 1: Discover the current PDF URL (also returns the page HTML for TOU parsing)
    pdf_url, eff_date, label, page_html = _discover_current_pdf(page_url, schedule_name)
    print(f'Rates: found "{label}" -> {pdf_url}')
    if schedule_since and schedule_since > eff_date:
        eff_date = schedule_since

    # Step 2: Download and parse the PDF
    r = requests.get(pdf_url, timeout=30)
    r.raise_for_status()
    rates = _parse_ev_tou2_pdf(r.content, schedule_name)

    if len(rates) < 6:
        raise ValueError(f'Incomplete rates parsed from PDF: {rates}')

    rates['updated'] = datetime.now().isoformat()
    rates['source_url'] = pdf_url
    rates['effective_date'] = eff_date
    rates['_changes'] = []

    # Step 3: Store in rate_history FIRST — the DB is the authoritative store for
    # cost calculations, so a rates.json write failure must not discard a rate we
    # successfully parsed (that is what happened on 2026-06-14, WinError 5).
    if db_path:
        import sqlite3
        with sqlite3.connect(db_path) as conn:
            # Read the current tou_periods setting to stamp alongside the new rates
            tou_row = conn.execute(
                "SELECT value FROM settings WHERE key='tou_periods'"
            ).fetchone()
            tou_json = tou_row[0] if tou_row else None

            # The rate row in effect immediately before this one — the baseline
            # for change detection. Reading it from the DB rather than rates.json
            # makes detection immune to a failed/clobbered JSON write.
            prev = conn.execute(
                'SELECT summer_on_peak, summer_off_peak, summer_super_off_peak, '
                '       winter_on_peak, winter_off_peak, winter_super_off_peak, '
                '       COALESCE(base_services_charge_per_day, 0) '
                'FROM rate_history WHERE effective_date <= ? '
                'ORDER BY effective_date DESC LIMIT 1',
                (eff_date,)
            ).fetchone()

            # ON CONFLICT rather than INSERT OR REPLACE: REPLACE deletes the row
            # first, silently wiping columns this statement doesn't name
            # (end_date, the *_export rates).
            conn.execute(
                'INSERT INTO rate_history '
                '(effective_date, summer_on_peak, summer_off_peak, summer_super_off_peak, '
                ' winter_on_peak, winter_off_peak, winter_super_off_peak, '
                ' base_services_charge_per_day, source_url, fetched_at, tou_periods_json) '
                'VALUES (?,?,?,?,?,?,?,?,?,?,?) '
                'ON CONFLICT(effective_date) DO UPDATE SET '
                '  summer_on_peak = excluded.summer_on_peak, '
                '  summer_off_peak = excluded.summer_off_peak, '
                '  summer_super_off_peak = excluded.summer_super_off_peak, '
                '  winter_on_peak = excluded.winter_on_peak, '
                '  winter_off_peak = excluded.winter_off_peak, '
                '  winter_super_off_peak = excluded.winter_super_off_peak, '
                # A parse that found no BSC yields 0 (the .get default below), and
                # the len(rates) < 6 check above passes on the six TOU rates alone.
                # Treat 0 as "not parsed" so it can't wipe a correct scraped or
                # hand-entered value.
                '  base_services_charge_per_day = COALESCE('
                '      NULLIF(excluded.base_services_charge_per_day, 0), '
                '      rate_history.base_services_charge_per_day), '
                '  source_url = excluded.source_url, '
                '  fetched_at = excluded.fetched_at, '
                # Keep an existing historically-correct window rather than
                # restamping it with today's global setting.
                '  tou_periods_json = COALESCE(rate_history.tou_periods_json, '
                '                              excluded.tou_periods_json)',
                (eff_date,
                 rates.get('summer_on_peak', 0), rates.get('summer_off_peak', 0),
                 rates.get('summer_super_off_peak', 0),
                 rates.get('winter_on_peak', 0), rates.get('winter_off_peak', 0),
                 rates.get('winter_super_off_peak', 0),
                 rates.get('base_services_charge_per_day', 0),
                 pdf_url, rates['updated'], tou_json)
            )
            conn.commit()

            if prev:
                for i, k in enumerate(_RATE_KEYS):
                    new_v = rates.get(k)
                    if new_v is not None and prev[i] is not None and prev[i] != new_v:
                        rates['_changes'].append(f'{k}: {prev[i]}→{new_v}')

            # Step 4b: Check TOU periods against what the website currently shows
            parsed_tou = _parse_ev_tou2_tou_periods(page_html, schedule_name)
            if parsed_tou:
                stored_row = conn.execute(
                    "SELECT value FROM settings WHERE key='tou_periods'"
                ).fetchone()
                if stored_row:
                    try:
                        stored_tou = json.loads(stored_row[0])
                        if stored_tou != parsed_tou:
                            detail = (f'Website: {json.dumps(parsed_tou)}  |  '
                                      f'Settings: {stored_row[0]}')
                            conn.execute(
                                "INSERT INTO event_log "
                                "(ts, system, event_type, title, detail, source) "
                                "VALUES (?, 'rates', 'tou_periods_changed', "
                                "'SDG&E TOU periods changed — review and update settings', ?, 'live')",
                                (int(datetime.now().timestamp()), detail)
                            )
                            conn.commit()
                            print('WARNING: TOU periods on SDG&E website differ from stored settings!')
                            print(f'  Website: {json.dumps(parsed_tou)}')
                            print(f'  Stored:  {stored_row[0]}')
                        else:
                            print('TOU periods: confirmed match with SDG&E website')
                    except (json.JSONDecodeError, TypeError):
                        pass
            else:
                print('TOU periods: could not parse from website (panel not found)')

        print(f'Rates: stored in rate_history (effective {eff_date})')

    # Step 4: rates.json for the current-rate tile / rate card. Best-effort —
    # rate_history is already committed above, so a failure here is cosmetic
    # and must not lose the fetched rate.
    try:
        _atomic_write_json(RATES_PATH, {k: v for k, v in rates.items()
                                        if not k.startswith('_')})
    except OSError as exc:
        # ASCII only: this runs on a failure path and stdout may be a cp1252
        # pipe (the Windows service redirects it) — a UnicodeEncodeError here
        # would mask the original error.
        print(f'Rates: rates.json write failed ({exc}) - '
              'rate_history is authoritative, continuing')

    print(f'Rates updated from {pdf_url}')
    return rates


if __name__ == '__main__':
    import sys
    db = sys.argv[1] if len(sys.argv) > 1 else None
    print('Fetching SDG&E EV-TOU-2 rates...')
    r = fetch_ev_tou2_rates(db_path=db)
    print(json.dumps(r, indent=2))
