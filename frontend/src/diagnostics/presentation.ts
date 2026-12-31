import type { CloudSessionStatus, CloudProjectUiStatus } from '@/stores/cloudSession'
import type { MetadataAuthorityView } from '@/infrastructure/sqlite/projectMetadataMigrationRepository'
import type { StructuralView } from '@/infrastructure/sqlite/stageStructuralRepository'
export interface UserFacingStatus { title: string; description: string; action: string; severity: 'info' | 'warning' | 'error'; technicalCode: string }
const automaticSync = 'После проверки worta автоматически объединит совместимые изменения. Остальные версии останутся в истории.'
const messages = {
  gameReaders: ['Синхронизация игрового прогресса приостановлена', 'Обмен продолжится, когда все подключённые устройства смогут читать игровую историю.', ''],
  gameLegacy: ['Игровая история пока не синхронизирована', 'Эта версия worta не поддерживает часть игровых данных. Они остались на устройстве.', ''],
  gameDeveloper: ['Тестовое игровое состояние сохранено локально', 'Изменения режима разработчика не входят в общую игровую историю.', ''],
  gameConflict: ['Игровой прогресс ожидает синхронизации', automaticSync, ''],
  gameLocal: ['Часть игрового прогресса пока хранится только на устройстве', 'Не удалось подтвердить отправку в облако. При синхронизации worta снова проверит изменения.', ''],
  progressReaders: ['Синхронизация прогресса приостановлена', 'Обмен продолжится, когда все подключённые устройства смогут читать историю прогресса.', ''],
  progressMigration: ['Синхронизация прогресса приостановлена', 'Итоги не совпадают с записями прогресса. Исходная история сохранена.', ''],
  progressConflict: ['Синхронизация истории прогресса', automaticSync, ''],
  mapConflict: ['Синхронизация карт', automaticSync, ''],
  documentConflict: ['Синхронизация документов', automaticSync, ''],
  progressDescendants: ['Запись прогресса пока не изменена', 'Следующие записи зависят от неё. История сохранена.', ''],
  documentReaders: ['Синхронизация документов приостановлена', 'Обмен продолжится, когда все подключённые устройства смогут читать документы.', ''],
  documentExtension: ['Документ пока нельзя безопасно синхронизировать', 'Эта версия worta не поддерживает часть данных документа. Исходный документ остался на устройстве.', ''],
  documentMigration: ['Синхронизация документов приостановлена', 'Не удалось определить, к каким проектам относятся некоторые документы. Они остались на устройстве.', ''],
  documentCollision: ['В выбранной области уже есть документ', 'Перенос не выполнен. Оба документа сохранены.', ''],
  progressSource: ['Синхронизация прогресса приостановлена', 'Часть записей не удалось проверить. Исходная история сохранена.', ''],
  mapReaders: ['Синхронизация карт приостановлена', 'Обмен продолжится, когда все подключённые устройства смогут читать карты.', ''],
  noteReaders: ['Синхронизация заметок приостановлена', 'Обмен продолжится, когда все подключённые устройства смогут читать заметки.', ''],
  local: ['Хранится на этом устройстве', 'Отправка в облако начнётся только после вашего подтверждения.', 'Подключите проект, когда будете готовы.'],
  waiting: ['Ожидает связанных данных', 'Некоторые данные проекта ещё не получены. Синхронизация продолжится после их получения.', ''],
  pending: ['Изменения ожидают подтверждения', 'Отправка и проверка изменений ещё не завершены.', ''],
  active: ['Данные согласованы', 'На этом устройстве используется проверенная версия данных.', ''],
  different: ['Локальные изменения ещё не подтверждены', 'Синхронизация приостановлена. Копия на этом устройстве сохранена отдельно.', ''],
  conflict: ['Изменения ожидают подтверждения', automaticSync, ''],
  stale: ['Получены новые изменения', 'Перед отправкой worta снова проверит версии.', ''],
  blocked: ['Синхронизация приостановлена', 'Не удалось подтвердить изменения. При синхронизации worta снова проверит данные.', ''],
  format: ['Эти данные пока не поддерживаются', 'Эта версия worta не может безопасно обработать данные. Синхронизация этой части приостановлена.', ''],
  limit: ['Не удалось обработать всю историю', 'Обработка приостановлена. Остальные изменения ещё не подтверждены.', ''],
  deletion: ['Удаление приостановлено', 'Не удалось проверить все связанные данные. Пока они сохранятся вместе с исходной записью.', ''],
  locked: ['Введите пароль шифрования', 'Он нужен для доступа к зашифрованным данным на этом устройстве.', 'Разблокировать'],
  loggedOut: ['Войдите в аккаунт', 'После входа можно настроить облачную синхронизацию.', 'Войти'],
  legal: ['Подтвердите каждый обязательный документ.', 'После входа можно настроить облачную синхронизацию.', ''],
  encryption: ['Настройте защиту данных', 'Создайте пароль шифрования и сохраните ключ восстановления.', 'Настроить шифрование'],
  ready: ['Готово к синхронизации', 'Можно подключить проект или продолжить обмен изменениями.', 'Синхронизировать'],
  syncing: ['Синхронизация выполняется', 'Приложение отправляет и получает изменения.', ''],
  complete: ['Обмен изменениями завершён', 'Поддерживаемые данные обработаны. Полная синхронизация всех типов данных ещё разрабатывается.', ''],
  remaining: ['Есть ещё данные для обработки', 'При синхронизации worta продолжит обмен оставшимися изменениями.', ''],
  paused: ['Синхронизация приостановлена', 'Обмен изменениями для этого проекта остановлен.', 'Возобновить'],
  unavailable: ['Доступно в настольном приложении', 'Откройте worta на компьютере для этой операции.', ''],
  restore: ['Не удалось восстановить серию', 'Восстановление серии пока не подтверждено.', ''],
  noHistory: ['Нет сохранённой длины серии', 'Восстановление требует сведений о предыдущей серии.', ''],
  unknown: ['Не удалось завершить действие', 'Приложение не получило подтверждения результата.', ''],
} as const
type Message = keyof typeof messages
const session = { unavailable: 'unavailable', logged_out: 'loggedOut', legal_required: 'legal', provisioning: 'encryption', key_locked: 'locked', ready: 'ready', syncing: 'syncing', completed: 'complete', retryable_error: 'unknown', blocked: 'blocked', remaining_work: 'remaining' } satisfies Record<CloudSessionStatus, Message>
const project = { local_only: 'local', unsupported: 'format', import_available: 'ready', registering: 'pending', preparing_initial_notes: 'pending', uploading_initial_notes: 'pending', completing_registration: 'pending', pulling_remote_notes: 'waiting', remaining_work: 'remaining', initial_sync_completed: 'complete', paused: 'paused', blocked: 'blocked' } satisfies Record<CloudProjectUiStatus, Message>
const metadata = { local_legacy_only: 'local', local_candidate_ready: 'local', local_matches_authenticated: 'active', local_differs_from_authenticated: 'different', genesis_conflict: 'conflict', metadata_conflict: 'conflict', resolution_pending: 'pending', active: 'active', blocked: 'blocked' } satisfies Record<MetadataAuthorityView['state'], Message>
const structure = { structural_local: 'local', candidate_captured: 'pending', publication_pending: 'pending', published_self_echo_pending: 'pending', active: 'active', conflict: 'conflict', blocked: 'blocked' } satisfies Record<StructuralView['state'], Message>
const errors: Record<string, Message> = { game_readers_not_ready:'gameReaders',game_legacy_extension_unsupported:'gameLegacy',game_unsupported_local_mutation:'gameLocal',game_developer_state_restricted:'gameDeveloper',game_noncommutative_conflict:'gameConflict',game_legacy_local_conflict:'gameLocal',game_dependency_progress_missing:'waiting',game_dependency_project_action_missing:'waiting',game_project_authority_unresolved:'waiting',game_stage_authority_unresolved:'waiting',game_parent_unknown:'waiting',game_resource_limit:'limit',game_codec_not_activated:'format',invalid_game_payload:'format',game_reward_duplicate_mismatch:'blocked',game_exact_replay_mismatch:'blocked',game_invalid_rule:'blocked',game_scope_mismatch:'blocked',game_storage_error:'unknown', progress_order_incomplete:"progressSource",progress_source_columns_inconsistent:"progressSource",progress_project_stage_history_ambiguous:"progressSource",progress_migration_incomplete:"pending",progress_duplicate_entry:"blocked",progress_readers_not_ready:'progressReaders',progress_reader_required:'progressReaders',progress_resource_limit:'limit',progress_codec_unsupported:'format',invalid_progress_payload:'format',progress_scope_mismatch:'blocked',progress_base_inconsistent:'progressMigration',progress_precision_unsupported:'blocked',progress_unsupported_extension:'blocked',progress_conflict:'progressConflict',progress_histories_diverged:'progressConflict',progress_descendant_rebase_required:'progressDescendants',progress_resolution_stale:'progressConflict',progress_expected_head_stale:'stale',progress_projection_rebuild_required:'blocked',progress_publication_pending:'pending',progress_local_only_project:'local',progress_parent_unknown:'waiting',progress_rebase_invalid:'blocked',progress_rebase_order_invalid:'blocked',progress_correction_invalid:'blocked',document_readers_not_ready:'documentReaders',document_reader_required:'documentReaders',document_unsupported_extension:'documentExtension',document_unsupported_structure:'format',document_resource_limit:'limit',document_codec_unsupported:'format',invalid_document_payload:'format',document_migration_orphan:'documentMigration',document_legacy_migration_incomplete:'documentMigration',document_scope_occupied:'documentCollision',document_cross_project_move_blocked:'blocked',document_conflict:'documentConflict',document_resolution_stale:'documentConflict',document_stale_heads:'stale',document_migration_blocked:'blocked',document_scope_mismatch:'blocked',document_project_not_connected:'local',document_parent_unknown:'waiting',document_parent_invalid:'blocked',document_causal_proof_limit:'limit',map_readers_not_ready:"mapReaders",map_reader_required:"mapReaders",map_conflict:'mapConflict',map_conflict_requires_resolution:'mapConflict',map_combined_stale_heads:"stale",map_resolution_stale:'mapConflict',map_import_stale:"stale",map_note_identity_collision:"blocked",map_note_link_invalid:"blocked",map_unsupported_extension:"format",map_resource_limit:"limit",invalid_map_payload:"format",content_note_parent_pending:'waiting',unresolved_note_conflict:'conflict',content_note_local_candidate:'conflict',note_resolution_missing_proof:'waiting',note_resolution_invalid:'format',content_note_readers_not_ready:'noteReaders',content_note_reader_required:'noteReaders',content_note_candidate_blocked:'format',stale_note_resolution:'stale',stale_content_note_frame:'stale', content_note_codec_unsupported:'format',content_note_map_owned:'format',content_note_unsupported_source:'format',content_note_scope_mismatch:'blocked',content_note_resource_limit:'limit', catalog_conflict:'conflict',stale_catalog_resolution:'stale',catalog_folder_has_members:'deletion',catalog_project_unproven:'waiting',catalog_membership_changed:'waiting',catalog_disconnect_requires_reconciliation:'blocked', account_entity_codec_not_activated: 'format', account_scope_rejected: 'blocked', decrypt_failed: 'blocked', orphan: 'waiting', conflict_preserved: 'conflict', stale_structural_resolution: 'stale', unresolved_structural_conflict: 'conflict', project_metadata_authority_unresolved: 'different', stage_dependency_missing: 'waiting', stage_membership_head_changed: 'waiting', stage_order_membership_mismatch: 'waiting', stage_order_foreign_stage: 'blocked', stage_tombstone_child_manifest_incomplete: 'deletion', unsupported_stage_source: 'format', invalid_stage_frame: 'format', metadata_import_resource_limit: 'limit', stage_dependency_proof_limit: 'limit', structural_local_lineage_limit: 'limit', metadata_import_remaining_work: 'remaining', structural_scope_mismatch: 'blocked', structural_authentication_failed: 'blocked', structural_apply_failed: 'blocked', structural_parent_revision_invalid: 'blocked', stage_scope_collision: 'blocked', streak_restore_failed: 'restore', streak_restore_no_history: 'noHistory', diagnostic_storage_unavailable: 'unknown', dependency_not_synced: 'format', unsupported_content_format: 'format', invalid_note_payload: 'format', missing_created_at: 'format', invalid_created_at: 'format', missing_updated_at: 'format', invalid_updated_at: 'format', remote_project_not_active: 'waiting', bootstrap_operation_in_progress: 'pending', local_project_lineage_not_found: 'blocked', missing_local_binding: 'waiting', missing_remote_registration: 'blocked', lineage_conflict: 'different', local_device_conflict: 'blocked', binding_not_ready: 'waiting', initializing: 'pending', legacy: 'format', paused: 'paused', blocked: 'blocked',
  local_binding_unproven:'blocked', sync_unresolved_conflict:'conflict', sync_unresolved_error:'blocked',
  structural_conflict:'conflict', metadata_conflict:'conflict', genesis_conflict:'conflict', local_differs_from_authenticated:'different',
}
export function technicalCode(code: string): string {
  // Strip entity IDs/source suffixes and free-form text. Unknown stable codes
  // remain available here, never as primary titles or arbitrary JSON.
  const prefix = code.split(':', 1)[0] ?? ''
  return /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(prefix) ? prefix : 'unknown_error'
}
export function presentStatus(domain: 'session' | 'project' | 'metadata' | 'structure' | 'catalog' | 'error', code: string): UserFacingStatus {
  const tables: Record<string, Record<string, Message>> = { session, project, metadata, structure, catalog:{local:"local",catalog_local:"local",captured:"pending",publication_pending:"pending",self_echo_pending:"pending",waiting:"waiting",active:"active",conflict:"conflict",blocked:"blocked"}, error: errors }
  const safe = technicalCode(code)
  const lookup = (table: Record<string, Message>) => Object.prototype.hasOwnProperty.call(table, safe) ? table[safe] : undefined
  const key = lookup(tables[domain]!) ?? lookup(errors) ?? (/unsupported|invalid.*(frame|codec|format)/.test(safe) ? 'format' : /limit/.test(safe) ? 'limit' : /dependency|parent_unknown|head_unknown/.test(safe) ? 'waiting' : 'unknown')
  const [title, description, action] = messages[key]
  return { title, description, action, severity: ['unknown', 'restore', 'blocked'].includes(key) ? 'error' : ['gameLocal', 'conflict', 'stale', 'waiting', 'limit', 'deletion', 'format', 'different'].includes(key) ? 'warning' : 'info', technicalCode: safe }
}
