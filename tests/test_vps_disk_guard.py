import json
import sys

import pytest

from scripts.maintenance import vps_disk_guard as guard


def capacity():
    return dict(device=3, fsid=9, available=guard.RESERVE + 128 * guard.MIB,
                free_inodes=1100, total_inodes=10_000)


def test_preflight_leaves_both_reserves_at_peak():
    now = capacity()
    assert guard.preflight(now, 128, 100, 32, 50)['growth_bytes'] == 32 * guard.MIB
    for drop in (dict(available=now['available'] - 1), dict(free_inodes=1099)):
        with pytest.raises(ValueError, match='projected peak'):
            guard.preflight(now | drop, 128, 100, 32, 50)


@pytest.mark.parametrize('budgets', [(0, 100, 0, 0), (10, 0, 0, 0), (10, 10, -1, 0),
                                     (10, 10, 1, -1), (10, 10, 11, 1), (10, 10, 1, 11)])
def test_invalid_budgets_are_rejected(budgets):
    with pytest.raises(ValueError):
        guard.preflight(capacity(), *budgets)


def test_postflight_checks_actual_growth_even_with_ample_free_space():
    now = capacity()
    before = guard.preflight(now, 128, 100, 32, 50)
    at_limit = now | dict(available=now['available'] - 32 * guard.MIB, free_inodes=1050)
    assert guard.postflight(at_limit, before)['used_inodes_delta'] == 50
    for drop in (dict(available=at_limit['available'] - 1), dict(free_inodes=1049)):
        with pytest.raises(ValueError, match='growth exceeds budget'):
            guard.postflight(at_limit | drop, before)
    released = guard.postflight(now | dict(available=now['available'] + 100), before)
    assert released['used_bytes_delta'] == -100


def test_postflight_rejects_foreign_or_invalid_baseline():
    now = capacity()
    before = guard.preflight(now, 128, 100, 32, 50)
    for invalid in (None, {}, before | dict(growth_bytes=True), before | dict(growth_inodes=-1)):
        with pytest.raises(ValueError, match='invalid preflight'):
            guard.postflight(now, invalid)
    for key in ('fsid', 'device', 'total_inodes'):
        with pytest.raises(ValueError, match='filesystem changed'):
            guard.postflight(now | {key: 123}, before)


def test_cli_round_trip_and_failure_exit_status(monkeypatch, capsys):
    monkeypatch.setattr(guard, 'snapshot', lambda path: capacity())
    monkeypatch.setattr(sys, 'argv', ['guard', 'before', '--peak-mib', '128', '--peak-inodes', '100',
                                     '--growth-mib', '32', '--growth-inodes', '50'])
    assert guard.main() == 0
    baseline = capsys.readouterr().out.strip()
    monkeypatch.setattr(sys, 'argv', ['guard', 'after', '--baseline', baseline])
    assert guard.main() == 0
    assert json.loads(capsys.readouterr().out)['used_bytes_delta'] == 0
    monkeypatch.setattr(sys, 'argv', ['guard', 'after', '--baseline', 'not JSON'])
    assert guard.main() == 1
    assert 'failed' in capsys.readouterr().err
