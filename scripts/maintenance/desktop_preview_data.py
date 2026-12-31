"""Prepare an isolated Desktop database and its linked Word and Scrivener files."""

import hashlib
import json
import shutil
import sqlite3
from collections.abc import Iterator
from contextlib import closing
from pathlib import Path


_BINDINGS = ('document_bindings', 'project_bindings')
_PAYLOADS = (*_BINDINGS, 'projects', 'stages')
_PATH_KEYS = ('external_path', 'binding_path', 'sync_path', 'docx_path', 'synch')
_EXTENSIONS = ('.docx', '.scriv')


class _PreparationError(RuntimeError):
    """Only messages safe to display without exposing the source paths."""


def _references(value: object, *, binding: bool = False) -> Iterator[tuple[dict, str]]:
    if isinstance(value, dict):
        for key, child in value.items():
            if isinstance(child, str) and child:
                # Generic path fields can also point to unrelated project assets.
                if key in _PATH_KEYS or (
                    key == 'path' and (binding or Path(child).suffix.lower() in _EXTENSIONS)
                ):
                    yield value, key
            elif isinstance(child, (list, dict)):
                yield from _references(child, binding=key == 'synch')
    elif isinstance(value, list):
        for child in value:
            yield from _references(child)


def _payloads(db: sqlite3.Connection, table: str) -> Iterator[tuple[str, object, list[tuple[dict, str]]]]:
    for row_id, raw in db.execute(f'SELECT id, payload_json FROM {table} WHERE payload_json IS NOT NULL'):
        if raw:
            payload = json.loads(raw)
            fields = list(_references(payload, binding=table in _BINDINGS))
            if fields:
                yield row_id, payload, fields


def _paths(db: sqlite3.Connection) -> Iterator[str]:
    for table in _BINDINGS:
        for path, in db.execute(f'SELECT external_path FROM {table} WHERE external_path IS NOT NULL'):
            if path:
                yield path
    for table in _PAYLOADS:
        for _, _, fields in _payloads(db, table):
            for owner, key in fields:
                yield owner[key]


def _manifest(root: Path) -> dict[Path, bytes]:
    files = {}
    for path in root.rglob('*') if root.is_dir() else [root]:
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise _PreparationError('Обнаружена ссылка или специальный файл внутри документа.')
        if path.is_file():
            with path.open('rb') as stream:
                files[path.relative_to(root)] = hashlib.file_digest(stream, 'sha256').digest()
    return files


def _copy_documents(db: sqlite3.Connection, source_db: Path, run: Path) -> dict[str, str]:
    copies = run / 'documents'
    by_source: dict[Path, Path] = {}
    mapping = {}
    for raw in sorted(set(_paths(db))):
        path = Path(raw)
        if not path.is_absolute():
            raise _PreparationError('Путь к связанному документу должен быть абсолютным.')
        original = path.resolve(strict=True)
        if (
            original.is_relative_to(run) or run.is_relative_to(original)
            or source_db.is_relative_to(original) or original.samefile(source_db)
        ):
            raise _PreparationError('Связанный документ пересекается с базой или каталогом запуска.')
        if original not in by_source:
            suffix = original.suffix.lower()
            if not (suffix == '.docx' and original.is_file() or suffix == '.scriv' and original.is_dir()):
                raise _PreparationError('Неподдерживаемый формат связанного документа.')
            dest = copies / f'{len(by_source) + 1:02d}' / original.name
            dest.parent.mkdir(mode=0o700)
            before = _manifest(original)
            if original.is_dir():
                shutil.copytree(original, dest, symlinks=True)
            else:
                shutil.copy2(original, dest)
            if dest.samefile(original) or dest.resolve(strict=True) != dest or _manifest(dest) != before:
                raise _PreparationError('Не удалось проверить копию связанного документа.')
            by_source[original] = dest
        mapping[raw] = str(by_source[original])
    return mapping


def _check(db: sqlite3.Connection) -> None:
    if db.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise _PreparationError('Ошибка проверки тестовой базы данных.')


def _rebind(db: sqlite3.Connection, mapping: dict[str, str]) -> None:
    for table in _BINDINGS:
        db.executemany(
            f'UPDATE {table} SET external_path=? WHERE external_path=?',
            ((new, old) for old, new in mapping.items()),
        )
    for table in _PAYLOADS:
        updates = []
        for row_id, payload, fields in _payloads(db, table):
            for owner, key in fields:
                owner[key] = mapping[owner[key]]
            updates.append((json.dumps(payload, ensure_ascii=False, separators=(',', ':')), row_id))
        db.executemany(f'UPDATE {table} SET payload_json=? WHERE id=?', updates)


def prepare_data(source_db: Path, run_dir: Path) -> None:
    """Populate a fresh private run directory. Its owner handles cleanup on failure."""
    try:
        run = run_dir.resolve(strict=True)
        source = source_db.resolve(strict=True)
        if not source.is_file() or not run.is_dir() or source.is_relative_to(run):
            raise _PreparationError('Нужны исходная база и отдельный каталог тестового запуска.')
        data, copies = run / 'data', run / 'documents'
        data.mkdir(mode=0o700)
        copies.mkdir(mode=0o700)
        database = data / 'nfprogress.db'
        database.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(database)) as db:
            with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True, timeout=10)) as origin:
                origin.execute('PRAGMA query_only=ON')
                origin.backup(db)
            db.create_function('note_sync_remote_apply_authorized', 1, lambda _capability: 0)
            db.execute('PRAGMA foreign_keys=ON')
            _check(db)
            mapping = _copy_documents(db, source, run)
            with db:
                _rebind(db, mapping)
                actual = set(_paths(db))
                if actual != set(mapping.values()) or any(
                    not Path(path).resolve(strict=True).is_relative_to(copies) for path in actual
                ):
                    raise _PreparationError('Не удалось проверить привязки тестовых документов.')
                _check(db)
    except _PreparationError:
        raise
    except (OSError, sqlite3.Error, ValueError, TypeError, RuntimeError, KeyError):
        raise RuntimeError('Не удалось подготовить копию базы и связанных документов.') from None
