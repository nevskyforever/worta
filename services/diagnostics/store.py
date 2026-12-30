"""Only daily counters and issue state survive a request."""
from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

FIELDS = ('platform', 'subsystem', 'operation', 'location', 'error')
VERSION = re.compile(r'(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}')
MAX_ISSUES = 2000
MAX_BUCKETS = 30000
DAYS = 30
MAX_DB_BYTES = 16 * 1024**2


class Rejected(Exception):
    def __init__(self, status: int = 400) -> None:
        self.status = status
        super().__init__(status)


def _unique(pairs: list[tuple[str, object]]) -> dict:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise Rejected()
    return obj


def parse_json(raw: bytes) -> dict:
    try:
        data = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique)
    except (ValueError, RecursionError) as exc:
        raise Rejected() from exc
    if not isinstance(data, dict):
        raise Rejected()
    return data


def check_capacity(directory: Path) -> None:
    space = os.statvfs(directory)
    # Reserve room for the database and its transient rollback journal even
    # when a full rotation coincides with a deployment on the same volume.
    if (space.f_bavail * space.f_frsize < 2 * 1024**3 + 40 * 1024**2
            or space.f_favail * 10 < space.f_files + 100):
        raise Rejected(503)


def _catalog(raw: bytes) -> dict[str, frozenset[str]]:
    values = parse_json(raw)
    if set(values) != set(FIELDS):
        raise ValueError('Invalid diagnostics catalog')
    for items in values.values():
        if (not isinstance(items, list) or not items
                or not all(isinstance(v, str) and re.fullmatch(r'[a-zA-Z0-9_.-]{1,96}', v)
                           for v in items) or len(items) != len(set(items))):
            raise ValueError('Invalid diagnostics catalog entry')
    return {field: frozenset(items) for field, items in values.items()}


def _version_key(version: str) -> tuple[int, ...]:
    return tuple(map(int, version.split('.')))


class Store:
    def __init__(self, path: Path, catalog: bytes, versions: list[str]) -> None:
        self.directory = path.parent
        self.catalog = _catalog(catalog)
        if not versions or any(not VERSION.fullmatch(v) for v in versions):
            raise ValueError('Invalid allowed release versions')
        self.versions = frozenset(versions)
        check_capacity(self.directory)
        self.db = sqlite3.connect(path, timeout=0.1)
        self._day: date | None = None
        try:
            self.db.execute('PRAGMA page_size=4096')
            pages = MAX_DB_BYTES // self.db.execute('PRAGMA page_size').fetchone()[0]
            if self.db.execute(f'PRAGMA max_page_count={pages}').fetchone()[0] != pages:
                raise Rejected(503)
            self.db.executescript("""
                PRAGMA foreign_keys=ON;
                PRAGMA trusted_schema=OFF;
                PRAGMA temp_store=MEMORY;
                PRAGMA journal_mode=DELETE;
                PRAGMA secure_delete=ON;
                PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS issue (
                    key INTEGER PRIMARY KEY,
                    id TEXT NOT NULL UNIQUE,
                    platform TEXT NOT NULL, subsystem TEXT NOT NULL, operation TEXT NOT NULL,
                    location TEXT NOT NULL, error TEXT NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 1,
                    status TEXT NOT NULL DEFAULT 'new', fixed_version TEXT,
                    UNIQUE(platform, subsystem, operation, location, error)
                );
                CREATE TABLE IF NOT EXISTS daily (
                    issue INTEGER NOT NULL REFERENCES issue(key),
                    day TEXT NOT NULL, version TEXT NOT NULL, total INTEGER NOT NULL,
                    PRIMARY KEY(issue, day, version)
                ) WITHOUT ROWID;
            """)
        except Exception:
            self.db.close()
            raise

    def close(self) -> None:
        self.db.close()

    def rotate(self) -> date:
        day = datetime.now(timezone.utc).date()
        if self._day != day:
            check_capacity(self.directory)
            with self.db:
                self.db.execute('DELETE FROM daily WHERE day < ?', ((day - timedelta(days=DAYS - 1)).isoformat(),))
                self.db.execute('DELETE FROM issue WHERE NOT EXISTS '
                                '(SELECT 1 FROM daily WHERE daily.issue = issue.key)')
            self._day = day
        return day

    def report(self, data: dict) -> None:
        if set(data) != {*FIELDS, 'version'} or not all(isinstance(v, str) for v in data.values()):
            raise Rejected()
        version = data['version']
        if version not in self.versions or any(data[k] not in self.catalog[k] for k in FIELDS):
            raise Rejected()
        fields = tuple(data[k] for k in FIELDS)
        day = self.rotate().isoformat()
        check_capacity(self.directory)
        with self.db:
            row = self.db.execute(
                'SELECT key, fixed_version FROM issue WHERE '
                '(platform, subsystem, operation, location, error) = (?, ?, ?, ?, ?)', fields
            ).fetchone()
            if row is None:
                if self.db.execute('SELECT count(*) FROM issue').fetchone()[0] >= MAX_ISSUES:
                    raise Rejected(503)
                key = self.db.execute(
                    'INSERT INTO issue(id, platform, subsystem, operation, location, error) '
                    'VALUES (?, ?, ?, ?, ?, ?)', (uuid4().hex, *fields)
                ).lastrowid
            else:
                key, fixed = row
                if fixed and _version_key(version) >= _version_key(fixed):
                    self.db.execute("UPDATE issue SET status='reopened', fixed_version=NULL, "
                                    'revision=revision+1 WHERE key=?', (key,))
            bucket = (key, day, version)
            if not self.db.execute('UPDATE daily SET total = total + 1 '
                                   'WHERE issue=? AND day=? AND version=?', bucket).rowcount:
                if self.db.execute('SELECT count(*) FROM daily').fetchone()[0] >= MAX_BUCKETS:
                    raise Rejected(503)
                self.db.execute('INSERT INTO daily VALUES (?, ?, ?, 1)', bucket)

    def summary(self) -> dict:
        today = self.rotate()
        issues = {}
        for key, ident, *fields, revision, status, fixed in self.db.execute(
                'SELECT key, id, platform, subsystem, operation, location, error, '
                'revision, status, fixed_version FROM issue ORDER BY key'):
            issues[key] = dict(zip(FIELDS, fields), id=ident, revision=revision, status=status,
                               fixed_version=fixed, daily=[])
        for key, day, version, total in self.db.execute('SELECT issue, day, version, total FROM daily'):
            issues[key]['daily'].append({'date': day, 'version': version, 'count': total})
        return {'schema': 1, 'from': (today - timedelta(days=DAYS - 1)).isoformat(),
                'to': today.isoformat(), 'issues': list(issues.values())}

    def statuses(self, data: dict) -> dict:
        updates = data.get('updates')
        if (set(data) != {'schema', 'updates'} or type(data['schema']) is not int
                or data['schema'] != 1 or not isinstance(updates, list)
                or not 1 <= len(updates) <= MAX_ISSUES):
            raise Rejected()
        seen = set()
        for item in updates:
            if not isinstance(item, dict) or set(item) != {'id', 'revision', 'status', 'fixed_version'}:
                raise Rejected()
            ident, status, fixed = item['id'], item['status'], item['fixed_version']
            if (not isinstance(ident, str) or not re.fullmatch('[a-f0-9]{32}', ident) or ident in seen
                    or type(item['revision']) is not int or not 1 <= item['revision'] < 2**53
                    or status not in ('new', 'in_progress', 'fixed', 'reopened')
                    or (status == 'fixed' and (not isinstance(fixed, str) or not VERSION.fullmatch(fixed)))
                    or (status != 'fixed' and fixed is not None)):
                raise Rejected()
            seen.add(ident)
        self.rotate()
        check_capacity(self.directory)
        with self.db:
            for item in updates:
                result = self.db.execute(
                    'UPDATE issue SET status=:status, fixed_version=:fixed_version, revision=revision+1 '
                    'WHERE id=:id AND revision=:revision', item)
                if result.rowcount != 1:
                    raise Rejected(409)
        return {'updated': len(updates)}
