import json
import re
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

import game_data


ROOT = Path(__file__).parents[1]
GAME_RS = ROOT / 'frontend' / 'src-tauri' / 'src' / 'game.rs'
TAURI_RS = ROOT / 'frontend' / 'src-tauri' / 'src' / 'lib.rs'
GAME_TS = ROOT / 'frontend' / 'src' / 'api' / 'game.ts'
PERFUMES = ROOT / 'frontend' / 'src' / 'cloud' / 'perfumes.json'


def test_desktop_game_uses_explicit_typed_native_commands():
    source = GAME_TS.read_text()
    tauri_source = TAURI_RS.read_text()

    assert "currentPlatform() === 'tauri'" in source
    assert "game_command" not in source
    for command in (
        'game_state', 'game_buy_item', 'game_use_item',
        'game_process_bank_events', 'game_start_writing_session',
    ):
        assert command in source
        assert f'fn {command}' in tauri_source
    assert 'game_run_lottery' in tauri_source


def test_native_game_boundary_is_sqlite_only_and_strict():
    source = GAME_RS.read_text()

    assert 'open_projects_database' in source
    assert 'process_pending_events' in source
    assert 'deny_unknown_fields' in source
    assert 'GameRng' in source
    assert 'pickle' not in source.lower()
    assert 'gamer.pkl' not in source
    assert 'data.pkl' not in source


def test_rust_catalog_matches_legacy_buyable_game_catalog():
    source = GAME_RS.read_text()
    catalog_source = source.split('const CATALOG:', 1)[1].split('fn game_object', 1)[0]
    rust_keys = re.findall(r'key: "([^"]+)"', catalog_source)
    assert 'include_str!("../../src/cloud/perfumes.json")' in source
    rust_keys.extend(row['key'] for row in json.loads(PERFUMES.read_text(encoding='utf-8')))
    legacy_keys = sorted(
        key
        for category in ('Зелья', 'Предметы', 'Парфюм')
        for key, item in game_data.ITEM_REGISTRY[category].items()
        if getattr(item, 'Buy', True)
    )
    assert sorted(rust_keys) == legacy_keys


def test_writing_perfumes_match_desktop_and_web(monkeypatch):
    rows = json.loads(PERFUMES.read_text(encoding='utf-8'))
    assert len({row['key'] for row in rows}) == len(rows) == 26
    gamer = game_data.game.Gamer()
    monkeypatch.setattr(game_data.game, 'load_game', lambda: gamer)
    for row in rows:
        item = game_data.ITEM_REGISTRY['Парфюм'][row['key']]
        assert isinstance(item, game_data.WritingPerfume)
        assert item.name == row['key']
        assert re.fullmatch(r"[A-Za-z ’'-]+", item.name)
        assert item.tier == row['tier']
        assert item.description == row['description']
        assert item.pyramid == row['pyramid']
        assert item.effect == row['effect']
        assert item.target == row['target']
        assert item.bonus == row['bonus']
        assert item.level == row['level']
        assert item.maximum_quantity_in_stock == 1
        assert not item.usable and item.sellable
        gamer.level = 1
        assert item.price == row['price']
        gamer.level = item.level
        purchase = Decimal(row['price']) * (1 + (item.level - 1) * Decimal('0.15'))
        assert item.price == float(purchase.quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))
        resale = Decimal(row['price']) * Decimal('0.75')
        assert item.sell_price == float(resale.quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))

    expected = sorted(rows, key=lambda row: (row['price'], row['level']))
    assert list(game_data.ITEM_REGISTRY['Парфюм']) == [
        'First Cherry', 'My Dance', 'Marocco&Bejuin', *(row['key'] for row in expected),
    ]


def test_perfume_cards_use_the_current_profile_without_reloading_each_bottle(monkeypatch):
    from nfprogress.core.services.game import _registry_item_payload

    gamer = game_data.game.Gamer(level=3, coins=10000)

    def unexpected_load():
        raise AssertionError('The current profile is already available')

    monkeypatch.setattr(game_data.game, 'load_game', unexpected_load)
    for perfume in game_data.WRITING_PERFUMES:
        card = _registry_item_payload(gamer, 'Парфюм', perfume.name, perfume, include_count=True)
        assert card['price'] == perfume.price_for(gamer)
        assert card['effect'] == perfume.effect
        assert card['can_buy'] == (perfume.level <= gamer.level and card['price'] <= gamer.coins)
