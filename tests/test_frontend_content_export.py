from scripts.export_frontend_content import build_payloads, export
from scripts.generate_translations import source_strings, translation_preserves_structure
from translations_catalog import AGREEMENT_SOURCE, TRANSLATIONS


def test_frontend_content_export_has_all_languages_and_stable_help_keys():
    payloads = build_payloads()
    manifest = payloads['manifest.json']

    assert manifest['languages'] == ['ru', 'en', 'es', 'de', 'fr', 'pt_BR']
    assert manifest['translation_key_count'] > 1000
    assert set(payloads['locales/ru.json']) == set(TRANSLATIONS['ru'])
    current_sources, _ = source_strings()
    for language in manifest['languages']:
        locale = payloads[f'locales/{language}.json']
        help_sections = payloads[f'help/{language}.json']
        assert len(locale) == manifest['translation_key_count']
        assert help_sections[0]['key'] == 'quick_start'
        assert help_sections[0]['content'].startswith('<html>')
        if language != 'ru':
            malformed = [
                source for source in current_sources
                if source != AGREEMENT_SOURCE
                and not translation_preserves_structure(source, locale[source])
            ]
            assert not malformed, f'{language}: malformed {malformed[:5]!r}'


def test_frontend_content_export_is_deterministic(tmp_path):
    changed = export(tmp_path)

    assert changed
    assert export(tmp_path, check=True) == []


def test_project_cover_help_uses_the_localized_controls_and_distinct_preset_names():
    payloads = build_payloads()
    presets = (
        'Тёмно-синяя обложка', 'Терракотовая обложка', 'Изумрудная обложка', 'Голубая обложка',
        'Фиолетовая обложка', 'Бордовая обложка', 'Оливковая обложка', 'Графитовая обложка',
    )
    for language in payloads['manifest.json']['languages']:
        locale = payloads[f'locales/{language}.json']
        projects = next(s for s in payloads[f'help/{language}.json'] if s['key'] == 'projects')
        guide = next(s for s in projects['children'] if s['key'] == 'project_cover')
        assert guide['title'] == locale['Обложка проекта']
        for control in ('Готовые обложки', 'Выбрать изображение', 'Заменить изображение',
                        'Кадрировать и переместить', 'Готово', 'Удалить'):
            assert locale[control] in guide['content']
        labels = {locale[source] for source in presets}
        assert len(labels) == len(presets)
        if language != 'ru':
            assert labels.isdisjoint(presets)


def test_cloud_recovery_progress_matches_the_guide_in_every_language():
    payloads = build_payloads()
    history = 'История изменений'
    counter = 'Подтверждено {confirmed} из {total}'
    statuses = (
        'Проверяем связь с облачными проектами.',
        'Применяем изменения.',
        'Синхронизация продолжится автоматически.',
        'Нет связи с сервером. Повторим попытку автоматически.',
        'Первоначальное подключение удалённого проекта выполняется на другом устройстве.',
    )
    for language in payloads['manifest.json']['languages']:
        locale = payloads[f'locales/{language}.json']
        guide = next(s for s in payloads[f'help/{language}.json'] if s['key'] == 'cloud_project_metadata')
        assert locale[history] in guide['content']
        rendered = locale[counter].format(confirmed='40', total='128')
        assert '40' in rendered and '128' in rendered
        if language != 'ru':
            for key in (history, counter, *statuses):
                assert locale[key] and locale[key] != key


def test_updated_documents_guide_uses_the_localized_dialog_and_buttons():
    payloads = build_payloads()
    for language in payloads['manifest.json']['languages']:
        locale = payloads[f'locales/{language}.json']
        guide = next(s for s in payloads[f'help/{language}.json'] if s['key'] == 'registration_admin')
        for key in ('Обновлённые документы', 'Подтвердить выбор', 'Открыть документы'):
            assert locale[key] in guide['content']


def test_project_guides_use_the_localized_notes_maps_and_stage_actions():
    payloads = build_payloads()
    for language in payloads['manifest.json']['languages']:
        locale = payloads[f'locales/{language}.json']
        guide = {s['key']: s for s in payloads[f'help/{language}.json']}
        projects = {s['key']: s['content'] for s in guide['projects']['children']}
        for key in ('Заметки', 'Карты', 'Вернуться к этапу'):
            assert locale[key] in projects['stages']
            assert locale[key] in projects['project_notes']
        assert locale['Карты'] in projects['mind_maps']
        assert locale['Карты'] in guide['web_map_reading']['content']
        assert locale['Заметки'] in guide['web_document_reading']['content']


def test_store_and_inventory_search_is_localized_for_desktop_and_web():
    payloads = build_payloads()
    for language in payloads['manifest.json']['languages']:
        locale = payloads[f'locales/{language}.json']
        guide = {s['key']: s for s in payloads[f'help/{language}.json']}
        shop = next(s for s in guide['game_mode']['children'] if s['key'] == 'shop_inventory')
        assert locale['Все'] in shop['content']
        assert locale['Все'] in guide['web_game_shop']['content']
        assert locale['Поиск по магазину'] != locale['Поиск по инвентарю']
        for key in ('Поиск по магазину', 'Поиск по инвентарю', 'Очистить поиск', 'Ничего не найдено'):
            assert locale[key]
            if language != 'ru':
                assert locale[key] != key
