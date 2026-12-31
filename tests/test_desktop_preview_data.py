"""Exercise Desktop preview snapshots using only temporary SQLite profiles and files."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from nfprogress.core.sqlite.schema import apply_migrations
from scripts.maintenance.desktop_preview_data import prepare_data


@pytest.fixture
def profile(tmp_path: Path) -> tuple[Path, Path]:
    source = tmp_path / 'Профиль #1' / 'nfprogress.db'
    source.parent.mkdir()
    run = tmp_path / 'preview'
    run.mkdir()
    with closing(sqlite3.connect(source)) as db:
        apply_migrations(db)
        db.executescript("""
            INSERT INTO projects(id,name,infinite,unit,status,payload_json)
                VALUES('P','Роман',1,'symbols','active','{}');
            INSERT INTO project_order VALUES('P',0);
            INSERT INTO stages(id,project_id,name,infinite,unit,status,payload_json)
                VALUES('S','P','Глава',1,'symbols','active','{}');
            INSERT INTO stage_order VALUES('S','P',0);
            INSERT INTO documents(id,scope_key,project_id,title,content_json,content_format,extensions_json)
                VALUES('D','P','P','Текст','{}','plain','{}');
        """)
    return source, run


def _bind(db: sqlite3.Connection, path: Path, kind: str = 'word') -> None:
    db.execute(
        'INSERT INTO document_bindings(id,document_id,binding_type,external_path,payload_json) '
        "VALUES('B','D',?,?,?)",
        (kind, str(path), json.dumps({'type': kind, 'path': str(path)})),
    )


def _scrivener(tmp_path: Path) -> Path:
    root = tmp_path / 'Роман.scriv'
    chapter = root / 'Files' / 'Data' / 'CHAPTER'
    chapter.mkdir(parents=True)
    (root / 'Роман.scrivx').write_text('<ScrivenerProject/>', encoding='utf-8')
    (chapter / 'content.rtf').write_bytes(b'{\\rtf1 Original}')
    return root


def test_snapshot_includes_committed_wal_but_not_open_transaction(profile: tuple[Path, Path]) -> None:
    source, run = profile
    with closing(sqlite3.connect(source)) as writer:
        assert writer.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
        writer.execute('PRAGMA wal_autocheckpoint=0')
        writer.execute("INSERT INTO settings VALUES('version','1')")
        writer.commit()
        writer.execute("UPDATE settings SET value_json='2' WHERE key='version'")
        wal = source.with_suffix('.db-wal')
        original = source.read_bytes(), wal.read_bytes()
        assert original[1]

        prepare_data(source, run)

        assert (source.read_bytes(), wal.read_bytes()) == original
        assert writer.in_transaction
        assert writer.execute("SELECT value_json FROM settings WHERE key='version'").fetchone() == ('2',)
        with closing(sqlite3.connect(run / 'data' / source.name)) as copy:
            assert copy.execute('PRAGMA integrity_check').fetchone() == ('ok',)
            assert copy.execute("SELECT value_json FROM settings WHERE key='version'").fetchone() == ('1',)
            copy.execute("UPDATE settings SET value_json='3' WHERE key='version'")
            copy.commit()
        writer.rollback()
        assert writer.execute("SELECT value_json FROM settings WHERE key='version'").fetchone() == ('1',)
    assert (run / 'documents').is_dir()


def test_all_binding_paths_point_to_independent_deduplicated_copies(
    profile: tuple[Path, Path], tmp_path: Path,
) -> None:
    source, run = profile
    word = tmp_path / 'Глава 1.docx'
    word.write_bytes(b'First draft')
    alias = tmp_path / 'alias.docx'
    alias.symlink_to(word)
    other = source.parent / word.name
    other.write_bytes(b'Another draft')
    book = _scrivener(tmp_path)
    with closing(sqlite3.connect(source)) as db:
        db.create_function('note_sync_remote_apply_authorized', 1, lambda _: 0)
        _bind(db, alias)
        db.execute(
            'INSERT INTO project_bindings(id,project_id,stage_id,binding_type,external_path,source_id,payload_json) '
            "VALUES('external-progress:S','P','S','scrivener',?,'CHAPTER',?)",
            (str(book), json.dumps({
                'external_path': str(book),
                'progress_reattach_v1': {'binding_path': str(word)},
                'progress_pending_v1': {'path': str(book), 'item_id': 'CHAPTER'},
            })),
        )
        db.execute('UPDATE projects SET payload_json=?', (json.dumps({
            'synch': {'path': str(book)}, 'docx_path': str(word), 'cover': {'path': 'cover.jpg'},
        }),))
        db.execute('UPDATE stages SET payload_json=?', (json.dumps({
            'synch': str(word), 'links': [{'sync_path': str(other)}, {'synch': False}],
        }),))
        db.commit()
    original = source.read_bytes()

    prepare_data(source, run)

    documents = (run / 'documents').resolve(strict=True)
    with closing(sqlite3.connect(run / 'data' / source.name)) as copy:
        word_path, payload = copy.execute('SELECT external_path,payload_json FROM document_bindings').fetchone()
        assert json.loads(payload) == {'type': 'word', 'path': word_path}
        book_path, item, payload = copy.execute(
            'SELECT external_path,source_id,payload_json FROM project_bindings',
        ).fetchone()
        assert item == 'CHAPTER'
        assert json.loads(payload) == {
            'external_path': book_path,
            'progress_reattach_v1': {'binding_path': word_path},
            'progress_pending_v1': {'path': book_path, 'item_id': 'CHAPTER'},
        }
        assert json.loads(copy.execute('SELECT payload_json FROM projects').fetchone()[0]) == {
            'synch': {'path': book_path}, 'docx_path': word_path, 'cover': {'path': 'cover.jpg'},
        }
        stage = json.loads(copy.execute('SELECT payload_json FROM stages').fetchone()[0])
        assert stage['synch'] == word_path and stage['links'][1]['synch'] is False
        assert copy.execute('PRAGMA foreign_key_check').fetchall() == []
    first, second, bundle = map(Path, (word_path, stage['links'][0]['sync_path'], book_path))
    for path in (first, second, bundle):
        assert path.resolve(strict=True).is_relative_to(documents)
    assert not any(path.is_symlink() for path in documents.rglob('*'))
    assert first.read_bytes() == word.read_bytes()
    assert second.read_bytes() == other.read_bytes()
    assert (bundle / 'Роман.scrivx').read_bytes() == (book / 'Роман.scrivx').read_bytes()
    chapter = Path('Files/Data/CHAPTER/content.rtf')
    assert (bundle / chapter).read_bytes() == (book / chapter).read_bytes()
    assert len(list(documents.rglob('*.docx'))) == 2
    assert len(list(documents.rglob('*.scrivx'))) == 1
    first.write_bytes(b'Edited copy')
    (bundle / chapter).write_bytes(b'Edited chapter')
    assert word.read_bytes() == b'First draft'
    assert (book / chapter).read_bytes() == b'{\\rtf1 Original}'
    assert source.read_bytes() == original


@pytest.mark.parametrize('unsafe', ['missing', 'broken-link', 'nested-link', 'overlap'])
def test_unavailable_or_unsafe_bindings_abort_without_writing_to_sources(
    profile: tuple[Path, Path], tmp_path: Path, unsafe: str,
) -> None:
    source, run = profile
    private = tmp_path / 'private.docx'
    private.write_bytes(b'Private')
    target = tmp_path / 'missing.docx'
    kind = 'word'
    if unsafe == 'broken-link':
        target.symlink_to(tmp_path / 'absent.docx')
    elif unsafe in ('nested-link', 'overlap'):
        target = _scrivener(tmp_path)
        kind = 'scrivener'
        if unsafe == 'nested-link':
            (target / 'Files' / 'link').symlink_to(private)
        else:
            run = target / 'preview'
            run.mkdir()
    with closing(sqlite3.connect(source)) as db:
        _bind(db, target, kind)
        db.commit()
    original = source.read_bytes()
    with pytest.raises(RuntimeError) as error:
        prepare_data(source, run)
    assert str(tmp_path) not in str(error.value)
    assert source.read_bytes() == original
    assert private.read_bytes() == b'Private'
    assert not list(run.rglob('link'))


def test_missing_source_is_not_silently_created(tmp_path: Path) -> None:
    source = tmp_path / 'missing.db'
    run = tmp_path / 'preview'
    run.mkdir()
    with pytest.raises(RuntimeError) as error:
        prepare_data(source, run)
    assert str(source) not in str(error.value)
    assert not source.exists()


@pytest.mark.parametrize('directory', ['data', 'documents'])
def test_refuses_a_destination_link_back_to_the_source(profile: tuple[Path, Path], directory: str) -> None:
    source, run = profile
    (run / directory).symlink_to(source.parent, target_is_directory=True)
    original = source.read_bytes()
    with pytest.raises(RuntimeError):
        prepare_data(source, run)
    assert list(source.parent.iterdir()) == [source]
    assert source.read_bytes() == original


@pytest.mark.parametrize('failure', ['write-denied', 'lost-binding'])
def test_failed_write_rolls_back_all_binding_updates(
    profile: tuple[Path, Path], tmp_path: Path, failure: str,
) -> None:
    source, run = profile
    word = tmp_path / 'draft.docx'
    word.write_bytes(b'Original')
    stage_word = tmp_path / 'chapter.docx'
    stage_word.write_bytes(b'Chapter')
    with closing(sqlite3.connect(source)) as db:
        db.create_function('note_sync_remote_apply_authorized', 1, lambda _: 0)
        _bind(db, word)
        db.execute('UPDATE stages SET payload_json=?', (json.dumps({'sync_path': str(stage_word)}),))
        # Fail after the normalized binding and its JSON have been rewritten.
        if failure == 'write-denied':
            db.execute("""
                CREATE TRIGGER reject_last_update BEFORE UPDATE OF payload_json ON stages
                BEGIN SELECT RAISE(ABORT, 'fixture write denied'); END
            """)
        else:
            db.execute("""
                CREATE TRIGGER lose_last_binding AFTER UPDATE OF payload_json ON stages
                WHEN NEW.payload_json <> '{}'
                BEGIN UPDATE stages SET payload_json='{}' WHERE id=NEW.id; END
            """)
        db.commit()
    original = source.read_bytes()
    with pytest.raises(RuntimeError) as error:
        prepare_data(source, run)
    assert 'fixture write denied' not in str(error.value)
    assert source.read_bytes() == original
    assert word.read_bytes() == b'Original'
    database = run / 'data' / source.name
    if database.exists():
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as copy:
            path, raw = copy.execute('SELECT external_path,payload_json FROM document_bindings').fetchone()
            assert path == json.loads(raw)['path'] == str(word)
            assert json.loads(copy.execute('SELECT payload_json FROM stages').fetchone()[0]) == {
                'sync_path': str(stage_word),
            }
