/** Support diagnostics accept scalars from explicit allowlists, never application payloads. */
export const subsystems = ['application', 'sync', 'encryption', 'projects', 'stages', 'documents', 'migrations', 'game', 'developer',
  'notes', 'maps', 'settings'] as const
export type Subsystem = typeof subsystems[number]
export const operations = ['sync_phase', 'runtime_start', 'sync_cycle', 'retry', 'metadata_migration', 'stage_migration', 'note_migration', 'progress_migration','progress_writer','progress_apply','progress_resolution','progress_rebase','progress_projection_rebuild','map_migration', 'document_migration', 'document_writer', 'document_apply', 'document_resolution','map_writer','map_apply','map_resolution', 'catalog_migration', 'conflict_resolution', 'project_connect', 'project_import', 'unlock', 'create', 'update', 'reorder', 'load', 'save', 'documents_sync', 'restore_streak', 'create_streak', 'copy', 'export', 'clear',
  'remove'] as const
export type Operation = typeof operations[number]
export const eventCodes = ['phase_end', 'requested', 'started', 'succeeded', 'failed', 'cancelled', 'sync_result', 'blocker', 'native_validation', 'native_attempt', 'native_succeeded', 'native_failed', 'pull_result', 'upload_result', 'apply_result', 'ack_result',
  'retrying', 'recovered'] as const
export type EventCode = typeof eventCodes[number]
export const safeCodes = ['v3_scan_outbox', 'v3_scan_inbox', 'v3_preflight', 'v3_compatibility', 'v3_register_device', 'v3_declare_note_readers', 'v3_declare_progress_readers', 'v3_declare_game_readers', 'v3_declare_document_readers', 'v3_declare_map_readers', 'v3_seal_notes', 'v3_seal_metadata', 'v3_seal_structure', 'v3_seal_catalog', 'v3_seal_content_notes', 'v3_seal_progress', 'v3_seal_game', 'v3_seal_documents', 'v3_seal_maps', 'v3_upload_notes', 'v3_upload_resolutions', 'v3_upload_metadata', 'v3_upload_structure', 'v3_upload_catalog', 'v3_upload_content_notes', 'v3_upload_progress', 'v3_upload_game', 'v3_upload_documents', 'v3_upload_maps', 'v3_pull_v3', 'v3_apply_notes', 'v3_apply_metadata', 'v3_apply_structure', 'v3_apply_content_notes', 'v3_apply_account', 'v3_apply_maps', 'v3_apply_documents', 'v3_apply_progress', 'v3_apply_game', 'v3_ack_v3', 'v3_finish_replay', 'phase_prepare', 'phase_preferences', 'phase_transport', 'phase_metadata', 'phase_structure', 'phase_cover', 'phase_progress', 'phase_documents', 'phase_maps', 'phase_notes', 'phase_catalog', 'phase_game', 'phase_confirm', 'phase_notifications', 'compression_unsupported','compression_invalid_stream','compression_input_limit','compression_output_limit','compression_resource_limit','compression_length_mismatch','progress_readers_not_ready','progress_reader_required','progress_resource_limit','progress_codec_unsupported','invalid_progress_payload','progress_scope_mismatch','progress_base_inconsistent','progress_precision_unsupported','progress_unsupported_extension','progress_histories_diverged','progress_descendant_rebase_required','progress_resolution_stale','progress_expected_head_stale','progress_projection_rebuild_required','progress_publication_pending','progress_local_only_project','progress_parent_unknown','progress_rebase_invalid','progress_rebase_order_invalid','progress_correction_invalid','document_readers_not_ready','document_reader_required','document_unsupported_extension','document_unsupported_structure','document_resource_limit','document_codec_unsupported','invalid_document_payload','document_migration_orphan','document_legacy_migration_incomplete','document_scope_occupied','document_cross_project_move_blocked','document_conflict','document_resolution_stale','document_stale_heads','document_migration_blocked','document_scope_mismatch','document_project_not_connected','document_parent_unknown','document_parent_invalid','document_causal_proof_limit','map_readers_not_ready','map_reader_required','map_scope_mismatch','map_parent_unknown','map_conflict_requires_resolution','map_combined_stale_heads','map_resolution_stale','map_import_stale','map_note_identity_collision','map_note_link_invalid','map_unsupported_extension','map_resource_limit','invalid_map_payload','map_storage_unavailable','self_echo_pending','captured','waiting','content_note_parent_pending','unresolved_note_conflict','content_note_local_candidate','note_resolution_missing_proof','note_resolution_invalid','stale_note_resolution','content_note_readers_not_ready','content_note_reader_required','content_note_candidate_blocked','stale_content_note_frame','content_note_codec_unsupported','content_note_map_owned','content_note_unsupported_source','content_note_scope_mismatch','content_note_resource_limit','applied','folder','folder_order','folder_membership','project_order','invalid_catalog_frame','catalog_dependency_missing','catalog_parent_unknown','catalog_membership_changed','catalog_project_unproven','catalog_folder_has_members','catalog_resource_limit','catalog_dependency_conflict','catalog_conflict','stale_catalog_resolution','unsupported_catalog_source','catalog_disconnect_requires_reconciliation','account_entity_codec_not_activated', 'account_scope_rejected', 'decrypt_failed', 'unsupported_history_family', 'history_incomplete', 'invalid_encrypted_history', 'history_gap_or_duplicate', 'invalid_server_registry', 'history_limit', 'server_changed', 'notification_history_changed', 'metadata_missing', 'connection_failed', 'unknown_error', 'Validation', 'NotFound', 'Database', 'PrerequisiteMissing', 'InvalidState', 'ApiError', 'TypeError', 'Error', 'KeyNotProvisionedError', 'StaleAuthContextError', 'ApiResponseTooLargeError', 'streak_restore_no_history', 'diagnostic_storage_unavailable', 'metadata_import_resource_limit', 'metadata_import_remaining_work', 'invalid_stage_frame', 'structural_authentication_failed', 'structural_apply_failed', 'structural_parent_unknown', 'structural_parent_revision_invalid', 'project_metadata_dependency_missing', 'project_metadata_head_unknown', 'stage_scope_collision', 'game_noncommutative_conflict', 'game_unsupported_local_mutation', 'game_stage_authority_unresolved', 'game_dependency_progress_missing', 'game_dependency_project_action_missing', 'game_parent_unknown', 'structural_scope_mismatch', 'stage_dependency_missing', 'stage_membership_head_changed', 'stage_order_membership_mismatch', 'stage_order_foreign_stage', 'stage_tombstone_child_manifest_incomplete', 'stale_structural_resolution', 'project_metadata_authority_unresolved', 'unresolved_structural_conflict', 'stage_dependency_proof_limit', 'structural_local_lineage_limit', 'metadata_scope_mismatch', 'unsupported_stage_source', 'blocked', 'orphan', 'conflict_preserved', 'active', 'conflict', 'publication_pending', 'published_self_echo_pending', 'candidate_captured', 'structural_local', 'resolution_pending', 'ready', 'completed', 'remaining_work', 'retryable_error', 'logged_out', 'key_locked', 'global', 'project', 'stage', 'no_progress', 'advanced', 'already_acknowledged', 'already_advanced', 'stale', 'CloudProjectBootstrapBlockedError', 'AccountCryptoAlreadyProvisionedError', 'AccountCryptoProvisioningConflictError', 'RecoveryKeyConfirmationRequiredError', 'AccountCryptoProvisioningDisposedError', 'metadata_import_continuation_required', 'dependency_not_synced', 'unsupported_content_format', 'invalid_note_payload', 'missing_created_at', 'invalid_created_at', 'missing_updated_at', 'invalid_updated_at', 'remote_project_not_active', 'bootstrap_operation_in_progress', 'local_project_lineage_not_found', 'missing_local_binding', 'local_binding_unproven', 'missing_remote_registration', 'lineage_conflict', 'local_device_conflict', 'binding_not_ready', 'initializing', 'legacy', 'paused',
  'RangeError', 'ReferenceError', 'SyntaxError', 'http_5xx',
  'request_timeout', 'network_error', 'storage_failed', 'quota_exceeded',
  'unsupported_history', 'sync_unresolved_conflict', 'sync_unresolved_error', 'external_proposal',
  'external_source_missing', 'metadata_conflict', 'structural_conflict', 'sync_failed'] as const
export type SafeCode = typeof safeCodes[number]
export interface DiagnosticEvent {
  schema_version: 1; timestamp: string; severity: 'debug' | 'info' | 'warning' | 'error'
  subsystem: Subsystem; operation: Operation; code: EventCode; correlation_id: string
  context: Record<string, number | boolean | SafeCode>
}
const numeric = new Set(['project_index', 'step', 'cycle', 'count', 'applied', 'conflicts', 'orphans', 'pending', 'archived', 'duration_ms', 'http_status'])
const codes = new Set<string>(safeCodes)
const flags = ['retry', 'supported']
const labels = ['status', 'error_code', 'error_class', 'target_type']
const contextKeys = [...numeric, ...flags, ...labels]
export function sanitizeContext(value: unknown): DiagnosticEvent['context'] {
  const result: DiagnosticEvent['context'] = {}
  if (!value || typeof value !== 'object') return result
  try {
    if (Array.isArray(value)) return result
    for (const key of contextKeys) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue
      const item = (value as Record<string, unknown>)[key]
      if (numeric.has(key) && typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 && item <= 1_000_000_000) result[key] = item
      if (flags.includes(key) && typeof item === 'boolean') result[key] = item
      if (labels.includes(key) && typeof item === 'string' && codes.has(item)) result[key] = item as SafeCode
    }
  } catch { return {} }
  return result
}
export function safeError(error: unknown): DiagnosticEvent['context'] {
  // Native commands can reject with a bare machine code. Match whole values only.
  try {
    const value = error && typeof error === 'object' ? error as { code?: unknown } : {}
    const reason = error instanceof Error ? error.message : error
    const code = typeof value.code === 'string' && codes.has(value.code) ? value.code
      : typeof reason === 'string' && codes.has(reason) ? reason : 'unknown_error'
    return sanitizeContext({ error_code: code,
      error_class: error instanceof Error && codes.has(error.name) ? error.name : 'Error' })
  } catch { return { error_code: 'unknown_error', error_class: 'Error' } }
}
export function correlationId(): string {
  try { return crypto.randomUUID() }
  catch { return '' }
}
