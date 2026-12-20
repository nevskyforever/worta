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
