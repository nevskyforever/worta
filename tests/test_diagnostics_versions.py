"""Use local files and a simulated collector for all registration checks."""
from pathlib import Path

import pytest

from scripts.maintenance import diagnostics_versions as dv


class Collector:
    def __init__(self) -> None:
        self.pid = 100
        self.started_ns = 1
        self.restarts = 0

    def ready(self) -> tuple[int, int]:
        return self.pid, self.started_ns

    def restart(self) -> None:
        self.restarts += 1
        self.pid += 1
        self.started_ns = 2**62 + self.restarts


@pytest.fixture(autouse=True)
def collector(monkeypatch: pytest.MonkeyPatch) -> Collector:
    service = Collector()
    monkeypatch.setattr(dv, '_ready', service.ready)
    monkeypatch.setattr(dv, '_restart', service.restart)
    return service


@pytest.fixture
def versions(tmp_path: Path) -> Path:
    path = tmp_path / 'versions'
    path.write_bytes(b'6.0.12\n6.0.15\n')
    path.chmod(0o644)
    return path


@pytest.mark.parametrize('separator', [b'', b'\n'])
def test_add_exact_version_once(versions: Path, collector: Collector, separator: bytes) -> None:
    old = b'6.0.12  6.0.15\n\t6.1.10'
    versions.write_bytes(old + separator)
    assert dv.register(versions, '6.1.1') == 'added'
    assert versions.read_bytes() == old + b'\n6.1.1\n'
    assert versions.stat().st_mode & 0o777 == 0o644
    after = versions.stat()
    assert dv.register(versions, '6.1.1') == 'unchanged'
    assert versions.read_bytes() == old + b'\n6.1.1\n'
    assert versions.stat().st_ino == after.st_ino
    assert versions.stat().st_ctime_ns == after.st_ctime_ns
    assert collector.restarts == 1


def test_resume_after_replacement_before_restart(versions: Path, collector: Collector) -> None:
    original = versions.read_bytes()
    assert dv.register(versions, '6.0.12') == 'reloaded'
    assert dv.register(versions, '6.0.12') == 'unchanged'
    assert collector.restarts == 1
    assert versions.read_bytes() == original


@pytest.mark.parametrize('version', [
    '', '6.1', 'v6.1.1', '6.1.01', '6.1.1-beta', '6.1.10000', '6.1.１', '6.1.1\n', '6.1.1 6.1.2',
])
def test_reject_invalid_release(versions: Path, collector: Collector, version: str) -> None:
    original = versions.read_bytes()
    with pytest.raises(ValueError):
        dv.register(versions, version)
    assert versions.read_bytes() == original
    assert collector.restarts == 0


@pytest.mark.parametrize('original', [
    b'', b' \n\t', b'6.0.15\nbroken\n', b'6.0.15\n6.1.01\n', b'6.0.15\n\xff',
])
def test_reject_invalid_existing_list(versions: Path, collector: Collector, original: bytes) -> None:
    versions.write_bytes(original)
    with pytest.raises(ValueError):
        dv.register(versions, '6.1.1')
    assert versions.read_bytes() == original
    assert collector.restarts == 0


def test_refuse_symlink(versions: Path, collector: Collector) -> None:
    original = versions.read_bytes()
    link = versions.with_name('linked-versions')
    link.symlink_to(versions)
    with pytest.raises(ValueError):
        dv.register(link, '6.1.1')
    assert link.is_symlink()
    assert versions.read_bytes() == original
    assert collector.restarts == 0


@pytest.mark.parametrize('failure', ['unavailable', 'old_pid'])
def test_rollback_failed_activation(versions: Path, collector: Collector, monkeypatch: pytest.MonkeyPatch,
                                    failure: str) -> None:
    original = b'6.0.12 \t6.0.15'
    versions.write_bytes(original)
    initial_pid = collector.pid
    observed = []

    def restart() -> None:
        observed.append(versions.read_bytes())
        collector.restart()

    def ready() -> tuple[int, int]:
        if collector.restarts == 1:
            if failure == 'unavailable':
                raise RuntimeError('No verified summary')
            return initial_pid, collector.started_ns
        return collector.ready()

    monkeypatch.setattr(dv, '_restart', restart)
    monkeypatch.setattr(dv, '_ready', ready)
    with pytest.raises(RuntimeError):
        dv.register(versions, '6.1.1')
    assert observed == [original + b'\n6.1.1\n', original]
    assert versions.read_bytes() == original
