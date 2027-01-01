import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { routeLocationKey, routerKey } from 'vue-router'
import { ApiError } from '@/api/client'
import { useLocaleStore } from '@/stores/locale'
import { useMotionStore } from '@/stores/motion'
import { useNotificationsStore } from '@/stores/notifications'
import ProgressWorkspace from '@/components/projects/ProgressWorkspace.vue'
import { phoneLayout } from '@/composables/useLayoutQuery'
import { noteFixture } from '@/test/noteFixtures'
import { createPinia, setActivePinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import { BrowserReplayError, UnconfirmedNoteEcho } from '@/platform/web/replayRecords'
import { webSettingsKey } from '@/platform/web/webSettingsAdapter'
import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import BrowserCloudProjectRead from './BrowserCloudProjectRead.vue'
import games from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameEvent } from '@/cloud/gameCodec'

it('reclaims a missing note receipt automatically once and stops on a repeated refusal', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const pending = { html: false, unchanged: true, edit: { projectId: 'p', eventId: 'event', stageId: null,
    cursor: 9, checklist: [], title: 'Draft', content: 'unsent', tags: [] } }
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockResolvedValue(null),
    readRecoveryProject: vi.fn().mockRejectedValue(new UnconfirmedNoteEcho('p', 'event', 9)),
    readPendingNote: vi.fn().mockResolvedValue(pending),
    materialCapabilities: vi.fn().mockResolvedValue({ note: true }),
    resolvePendingNote: vi.fn().mockRejectedValueOnce(new Error('refused')).mockRejectedValue(new ApiError(0, 'network_error', 'offline')),
    diagnostics: { record: vi.fn(), failure: vi.fn() },
  }
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true,
      autoOpenRecovery: true, projectId: 'p', section: 'notes' }, global: { plugins: [pinia] },
  })
  await flushPromises()
  expect(session.resolvePendingNote).toHaveBeenCalledExactlyOnceWith(pending, 'retry', expect.any(AbortSignal))
  expect(session.readRecoveryProject).toHaveBeenCalledTimes(2)
  expect(session.diagnostics.failure).toHaveBeenCalledOnce()
  expect(wrapper.get('[data-testid=pending-note]').text()).toContain('unsent')
  window.dispatchEvent(new Event('online'))
  await flushPromises()
  expect(session.resolvePendingNote).toHaveBeenCalledOnce()
  await wrapper.get('[data-testid=pending-note] button').trigger('click')
  await flushPromises()
  expect(session.resolvePendingNote).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('online'))
  await flushPromises()
  expect(session.resolvePendingNote).toHaveBeenCalledTimes(3)
  expect(session.resolvePendingNote).toHaveBeenLastCalledWith(pending, 'retry', expect.any(AbortSignal))
  wrapper.unmount()
  window.dispatchEvent(new Event('online'))
  expect(session.resolvePendingNote).toHaveBeenCalledTimes(3)
})

it('keeps an unsaved document and its event ID in the tab when another read withholds documents', async () => {
  const unavailable = ref<string[]>([])
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    get blockedGroups() { return unavailable.value },
    readCloudProject: async () => ({
      cursor: 9, projectId: 'p', planHead: { header: {} }, metadata: { name: 'Novel', work_method: 'app' },
      materials: { notes: [], maps: [], documents: [], heads: [] },
    }),
    materialCapabilities: async () => ({ document: true }),
    saveWebMaterial: vi.fn(),
  }
  const editor = defineComponent({ props: { initial: Object, busy: Boolean, persist: Function }, emits: ['dirty'],
    template: '<div />' })
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true, projectId: 'p',
      section: 'texts', autoOpenRecovery: true },
    global: { plugins: [createPinia()], stubs: { BrowserDocumentEditor: editor } },
  })
  try {
    await flushPromises()
    const active = wrapper.getComponent(editor)
    const edit = active.props('initial')!
    active.vm.$emit('dirty', true)
    unavailable.value = ['document']
    await flushPromises()
    expect(wrapper.getComponent(editor).vm).toBe(active.vm)
    expect(active.props('busy')).toBe(true)
    await expect(active.props('persist')!(edit)).resolves.toBe(false)
    expect(session.saveWebMaterial).not.toHaveBeenCalled()
    unavailable.value = []
    await flushPromises()
    expect(active.props('busy')).toBe(false)
    expect(active.props('initial')!.eventId).toBe(edit.eventId)
  } finally { wrapper.unmount() }
})

function resolvedNotes({ completedStage = false, verified = true } = {}) {
  const unavailable = ref<string[]>([])
  const stage_id = completedStage ? 'draft' : null
  const note = noteFixture({ project_id: 'p', stage_id, content_format: 'plain', revision: 3 })
  const resolution = { entity_id: 'original', entity_type: 'note', event_id: 'resolution', operation: 'resolution', revision: 3 }
  const notes = [{ ...note, id: 'original', content: 'Selected' }, { ...note, id: 'copy', content: 'Retained', sort_order: 1 }]
  const read = {
    cursor: 9, projectId: 'p', planHead: { header: {} }, metadata: { name: 'Novel' },
    structure: { stages: completedStage ? [{ header: { entity_id: stage_id }, stage: { name: 'Draft', status: 'завершен' } }] : [] },
    materials: { notes, maps: [], documents: [], heads: [resolution],
      retainedNoteParents: verified ? [{ noteId: 'copy', resolution }] : undefined },
  }
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    get blockedGroups() { return unavailable.value },
    readCloudProject: async () => read,
    materialCapabilities: async () => ({ note: true }),
    saveWebMaterial: vi.fn(),
  }
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true, projectId: 'p',
      section: 'notes', autoOpenRecovery: true },
    global: { plugins: [createPinia()], provide: { [routeLocationKey]: {}, [routerKey]: {} },
      stubs: { IonIcon: true, NoteEditorDialog: true } },
  })
  return { wrapper, read, save: session.saveWebMaterial, unavailable }
}

it.each(['original', 'copy'])('edits the %s immediately after keep_both and confirms the same edit on retry', async id => {
  const { wrapper, read, save } = resolvedNotes()
  try {
    await flushPromises()
    const buttons = wrapper.findAll('.note-card__header button')
    expect(buttons.map(b => b.attributes('disabled'))).toEqual([undefined, undefined])
    await buttons[id === 'original' ? 0 : 1]!.trigger('click')
    const editor = wrapper.getComponent({ name: 'NoteEditorDialog' })
    expect(editor.props('note')).toMatchObject({ id, revision: 3, read_only: false })
    const patch = { content: 'Edited in Web' }
    save.mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    editor.vm.$emit('submit', id, patch)
    await flushPromises()
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      noteId: id, projectId: 'p', cursor: 9, create: false, ...patch,
    }), expect.any(AbortSignal), [], read)
    expect(editor.props('open')).toBe(true)
    expect(editor.props('apiError')).toBeTruthy()
    const notes = read.materials.notes.map(note => note.id === id ? { ...note, ...patch, revision: 4 } : note)
    const head = { ...read.materials.heads[0]!, entity_id: id, event_id: save.mock.calls[0]![0].eventId, operation: 'event', revision: 4 }
    save.mockResolvedValueOnce({ ...read, cursor: 10, materials: { ...read.materials, notes,
      heads: [...read.materials.heads.filter(h => h.entity_id !== id), head],
      retainedNoteParents: id === 'copy' ? [] : read.materials.retainedNoteParents } })
    editor.vm.$emit('submit', id, patch)
    await flushPromises()
    expect(save.mock.calls[1]![0].eventId).toBe(head.event_id)
    expect(editor.props('open')).toBe(false)
    editor.vm.$emit('dismissed')
    await flushPromises()
    expect(wrapper.findAll('.note-card__preview').map(p => p.text())).toEqual(notes.map(n => n.content))
    expect(wrapper.findAll('.note-card__header button:enabled')).toHaveLength(2)
  } finally { wrapper.unmount() }
})

it('allows reordering both keep_both notes together without a separate edit of the copy', async () => {
  const { wrapper, read, save } = resolvedNotes()
  try {
    await flushPromises()
    save.mockRejectedValueOnce(new ApiError(409, 'workspace_parent_changed', 'changed'))
    await wrapper.findAll('.note-card')[1]!.get('[aria-label="Переместить заметку выше"]').trigger('click')
    await flushPromises()
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ noteId: 'copy', sortOrder: 0 }),
      expect.any(AbortSignal), [expect.objectContaining({ noteId: 'original', sortOrder: 1 })], read)
    expect(wrapper.findAll('.note-card__preview').map(p => p.text())).toEqual(['Selected', 'Retained'])
  } finally { wrapper.unmount() }
})

it('keeps both keep_both notes read-only in a completed stage', async () => {
  const { wrapper, save } = resolvedNotes({ completedStage: true })
  try {
    await flushPromises()
    expect(wrapper.findAll('.note-card__header button:disabled')).toHaveLength(2)
    expect(save).not.toHaveBeenCalled()
  } finally { wrapper.unmount() }
})

it('keeps a note read-only without a verified resolution or an independent write head', async () => {
  const { wrapper } = resolvedNotes({ verified: false })
  try {
    await flushPromises()
    const cards = wrapper.findAllComponents({ name: 'NoteCard' })
    expect(cards.map(card => card.props('note'))).toMatchObject([
      { id: 'original', content: 'Selected', read_only: false }, { id: 'copy', content: 'Retained', read_only: true },
    ])
  } finally { wrapper.unmount() }
})

it.each(['note', 'map'])('keeps the unsaved copy open but blocks writes when %s becomes unavailable', async group => {
  const { wrapper, unavailable, save } = resolvedNotes()
  try {
    await flushPromises()
    await wrapper.findAll('.note-card__header button')[1]!.trigger('click')
    await flushPromises()
    const dialog = wrapper.getComponent({ name: 'NoteEditorDialog' })
    unavailable.value = [group]
    await flushPromises()
    expect(wrapper.getComponent({ name: 'NoteEditorDialog' }).vm).toBe(dialog.vm)
    expect(dialog.props('open')).toBe(true)
    expect(wrapper.findAll('.note-card__header button:disabled')).toHaveLength(2)
    dialog.vm.$emit('submit', 'copy', { content: 'Unsaved change' })
    await flushPromises()
    expect(save).not.toHaveBeenCalled()
    expect(dialog.props('open')).toBe(true)
    dialog.vm.$emit('close')
    await flushPromises()
    if (group === 'note') expect(wrapper.findComponent({ name: 'NoteEditorDialog' }).exists()).toBe(false)
    else expect(dialog.props('open')).toBe(false)
  } finally { wrapper.unmount() }
})

it('preserves an unsaved first map when an update withholds a required group', async () => {
  const unavailable = ref<string[]>([])
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    get blockedGroups() { return unavailable.value },
    readCloudProject: async () => ({
      cursor: 9, projectId: 'p', planHead: { header: {} }, metadata: { name: 'Novel' },
      materials: { notes: [], maps: [], documents: [], heads: [] },
    }),
    materialCapabilities: async () => ({ map: true, note: true }),
  }
  const map = defineComponent({ props: { map: Object, persist: Function }, emits: ['changed'], template: '<div />' })
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true, projectId: 'p',
      section: 'maps', autoOpenRecovery: true },
    global: { plugins: [createPinia()], stubs: { MindMapEditor: map, NoteEditorDialog: true } },
  })
  try {
    await flushPromises()
    const active = wrapper.getComponent(map)
    active.vm.$emit('changed', true)
    unavailable.value = ['map']
    await flushPromises()
    expect(wrapper.getComponent(map).vm).toBe(active.vm)
    expect(active.props('map')?.read_only).toBe(true)
    await expect(active.props('persist')!({})).rejects.toThrow('read_only')
    unavailable.value = []
    await flushPromises()
    expect(active.props('map')?.read_only).toBe(false)
  } finally { wrapper.unmount() }
})

it('offers explicit streak setup only after opting in and never restarts an existing profile', async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const snapshot = ref({ values: { game_mode: false, global_streak: true, streak_mode: 'goal' } })
  const blocked = ref<string[]>([])
  const read = { projectId: 'p', cursor: 9, planHead: { header: {} }, games: [],
    metadata: { name: 'Novel', streak_enabled: true, status: 'активен', unit: 'symbols', work_method: 'manual' },
    materials: { notes: [], maps: [], documents: [], heads: [] } }
  const first = games.examples.find(row => row.name === 'account-genesis')!.event as AccountGameEvent
  if (first.action.kind !== 'genesis') throw Error('fixture')
  const session = { status: 'unlocked', onRevoked: () => () => {},
    get blockedGroups() { return blocked.value },
    readCloudProject: async () => read, materialCapabilities: async () => ({}),
    progressWriteReady: async () => true, gameWriteReady: async () => true,
    startStreakTracking: vi.fn().mockResolvedValue({ ...read, cursor: 10, game: {head: first.header, state: first.action.base} }),
  }
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true, projectId: 'p',
      section: 'project', autoOpenRecovery: true },
    global: { plugins: [pinia], provide: { [webSettingsKey]: {snapshot, planningDay: ref('2026-10-05')} } },
  })
  try {
    await flushPromises()
    const start = '[data-testid=start-streaks]'
    expect(wrapper.find(start).exists()).toBe(false)
    blocked.value = ['activity']
    snapshot.value.values.streak_mode = 'activity'
    await flushPromises()
    expect(wrapper.find(start).exists()).toBe(false)
    blocked.value = []
    await flushPromises()
    expect(session.startStreakTracking).not.toHaveBeenCalled()
    await wrapper.get(start).trigger('click')
    await flushPromises()
    expect(session.startStreakTracking).toHaveBeenCalledExactlyOnceWith(read, expect.any(AbortSignal))
    expect(wrapper.find(start).exists()).toBe(false)
    expect(snapshot.value.values.game_mode).toBe(false)
  } finally { wrapper.unmount() }
})

it('does not present a withheld game as a new profile even if the writer gate is open', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readEmptyCatalog: vi.fn().mockResolvedValue({ projectId: null, blockedGroups: ['activity'] }),
    materialCapabilities: vi.fn(), gameWriteReady: vi.fn().mockResolvedValue(true),
    gameActionWriteReady: vi.fn(), refreshGameDay: vi.fn(),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session, workspace: true, gameOnly: true, section: 'game', autoOpenRecovery: true },
    global: { plugins: [pinia] },
  })
  await flushPromises()
  expect(session.readEmptyCatalog).toHaveBeenCalledOnce()
  expect(wrapper.find('[data-testid=game-empty]').exists()).toBe(false)
  expect(wrapper.find('[data-testid=start-game]').exists()).toBe(false)
  expect(session.gameActionWriteReady).not.toHaveBeenCalled()
  expect(session.refreshGameDay).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('shows verified game progress read-only during a fork even with writer gates open', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const first = games.examples.find(row => row.name === 'account-genesis')!.event as AccountGameEvent
  if (first.action.kind !== 'genesis') throw Error('fixture')
  const game = {head:first.header, state:first.action.base, resolutionPending:true}
  const session = {status:'unlocked', onRevoked:() => () => {},
    readEmptyCatalog:vi.fn().mockResolvedValue({game, projectId:null}),
    materialCapabilities:vi.fn(), gameWriteReady:vi.fn().mockResolvedValue(true),
    gameActionWriteReady:vi.fn().mockResolvedValue(true), refreshGameDay:vi.fn(),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, {
    props:{session, workspace:true, gameOnly:true, section:'game', autoOpenRecovery:true},
    global:{plugins:[pinia], stubs:{GameTabPanel:{template:'<slot />'}, BrowserAccountGameRead:true}},
  })
  await flushPromises()
  expect(session.gameWriteReady).toHaveBeenCalledOnce()
  expect(wrapper.text()).toContain('Игровой прогресс ожидает синхронизации')
  expect(wrapper.text()).not.toContain('Выберите историю')
  expect(wrapper.findComponent({name:'BrowserAccountGameRead'}).props('interactiveInventory')).toBe(false)
  expect(wrapper.findComponent({name:'BrowserGameShop'}).exists()).toBe(false)
  expect(session.gameActionWriteReady).not.toHaveBeenCalled()
  expect(session.refreshGameDay).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('clears earlier metadata and explains a safely refused recovery history', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockResolvedValue({ metadata: { name: 'Old project', goal: null, status: 'active', deadline: null } }),
    readRecoveryProject: vi.fn().mockRejectedValue(new BrowserReplayError('unsupported_history_family')),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
  await flushPromises()
  expect(wrapper.text()).toContain('Old project')
  await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.find('[data-testid="cloud-project-metadata"]').exists()).toBe(false)
  expect(wrapper.find('[data-testid="cloud-project-notes"]').exists()).toBe(false)
  expect(wrapper.get('[role="alert"]').text()).toMatch(/истори|history|historial|historique|histórico|Projektverlauf/i)
  expect(wrapper.get('[role="alert"]').text()).not.toContain('unsupported_history_family')
})

it('does not offer to register a recovery browser as a sync device', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockRejectedValue(new (await import('@/platform/web/cloudRead')).BrowserCloudReadError('sync_device_not_registered')),
    registerCloudReadDevice: vi.fn(),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
  await flushPromises()
  expect(wrapper.get('[role="alert"]').attributes('data-read-code')).toBe('sync_device_not_registered')
  expect(wrapper.findAll('button')).toHaveLength(2)
  expect(session.registerCloudReadDevice).not.toHaveBeenCalled()
})

it('renders HTML notes in an isolated frame with active content and links removed', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockResolvedValue({ metadata: { name: 'Project', goal: null, status: 'active', deadline: null } }),
    readRecoveryProject: vi.fn().mockResolvedValue({ project: { name: 'Project' }, stages: [], notes: [{ id: 'n', title: 'Note', stage_id: null, content_format: 'html',
      content: '<p onclick="alert(1)">Hello <strong>world</strong><img src="https://example.invalid/x"><script>alert(2)</script><a href="https://example.invalid">link</a><meta http-equiv="refresh" content="0;url=https://example.invalid"></p>' }] }),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
  await flushPromises(); await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  const frame = wrapper.get('[data-testid="cloud-note-html"]')
  const srcdoc = frame.attributes('srcdoc')
  expect(frame.attributes('sandbox')).toBe('')
  expect(srcdoc).toContain('<strong>world</strong>')
  expect(srcdoc).toContain('link')
  expect(srcdoc).not.toMatch(/onclick|<script|<img|<a |http-equiv="refresh"|example\.invalid/)
})

it('shows ordered stages and switches between their notes', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockResolvedValue({ metadata: { name: 'Project', goal: null, status: 'active', deadline: null } }),
    readRecoveryProject: vi.fn().mockResolvedValue({ project: { name: 'Project' }, stages: [{ id: 'b', name: 'Second' }, { id: 'a', name: 'First' }], notes: [
      { id: 'n1', title: 'A', stage_id: 'a', content_format: 'plain', content: 'Text A' },
      { id: 'n2', title: 'B', stage_id: 'b', content_format: 'plain', content: 'Text B' },
    ] }),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
  await flushPromises(); await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.findAll('[data-stage-id]').map(button => button.text())).toEqual(['Second', 'First'])
  expect(wrapper.text()).toContain('Text B'); expect(wrapper.text()).not.toContain('Text A')
  await wrapper.get('[data-stage-id="a"]').trigger('click')
  expect(wrapper.text()).toContain('Text A'); expect(wrapper.text()).not.toContain('Text B')
  await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.get('[data-stage-id="a"]').attributes('aria-pressed')).toBe('true')
  vi.mocked(session.readRecoveryProject).mockResolvedValueOnce({ project: { name: 'Project' }, stages: [{ id: 'b', name: 'Second' }], notes: [{ id: 'n2', title: 'B', stage_id: 'b', content_format: 'plain', content: 'Text B' }] } as never)
  await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.get('[data-stage-id="b"]').attributes('aria-pressed')).toBe('true')
})

it('explains that documents cannot yet be recovered without displaying partial data', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockResolvedValue({ metadata: { name: 'Old project', goal: null, status: 'active', deadline: null } }),
    readRecoveryProject: vi.fn().mockRejectedValue(new (await import('@/platform/web/cloudRead')).BrowserCloudReadError('document_recovery_unavailable')),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
  await flushPromises(); await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.get('[role="alert"]').attributes('data-read-code')).toBe('document_recovery_unavailable')
  expect(wrapper.find('[data-testid="cloud-project-metadata"]').exists()).toBe(false)
  expect(wrapper.find('[data-testid="cloud-project-notes"]').exists()).toBe(false)
})

it('opens authenticated document text safely and clears it on session revocation', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  let revoke = () => {}
  const session = { status: 'unlocked', onRevoked: (callback: () => void) => { revoke = callback; return () => {} },
    readCloudProject: vi.fn().mockRejectedValue(new BrowserReplayError('unsupported_history')),
    readRecoveryProject: vi.fn().mockResolvedValue({ project: { name: 'Project' }, stages: [], notes: [], documents: [{
      id: 'document', stage_id: null, title: 'Native manuscript', content_json: { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: '<script>private text</script>' },
      ] }] },
    }] }),
  } as unknown as BrowserCloudAccountSession
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
  await flushPromises(); await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.find('[data-testid="cloud-document-text"]').exists()).toBe(false)
  await wrapper.get('[data-document-id="document"]').trigger('click')
  expect(wrapper.get('[data-testid="cloud-document-text"]').text()).toBe('<script>private text</script>')
  expect(wrapper.find('script').exists()).toBe(false)
  vi.mocked(session.readRecoveryProject).mockResolvedValueOnce({ project: { name: 'Project' }, stages: [], notes: [], documents: [{
    id: 'document', stage_id: null, title: 'Native manuscript', content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Вторая редакция' }] }] },
  }] } as never)
  await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.get('[data-document-id="document"]').attributes('aria-pressed')).toBe('true')
  expect(wrapper.get('[data-testid="cloud-document-text"]').text()).toBe('Вторая редакция')
  revoke(); await flushPromises()
  expect(wrapper.find('[data-testid="cloud-document-list"]').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('private text')
})

it('isolates documents by Stage and restores the account-scoped selection on remount', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const key = `worta:recovery-stage:${JSON.stringify(['stage-reader-account', 'project'])}`
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage'), preferences = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value), removeItem: (key: string) => preferences.delete(key),
  } })
  const session = { status: 'unlocked', currentIdentity: { local_account_id: 'stage-reader-account' }, onRevoked: () => () => {},
    readCloudProject: vi.fn().mockRejectedValue(new BrowserReplayError('unsupported_history')),
    readRecoveryProject: vi.fn().mockResolvedValue({ project: { name: 'Project' }, stages: [{ id: 'b', name: 'Second' }, { id: 'a', name: 'First' }], notes: [], documents: [
      { id: 'project-document', stage_id: null, title: 'Project manuscript', content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Project text' }] }] } },
      { id: 'stage-document', stage_id: 'a', title: 'Stage manuscript', content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stage A text' }] }] } },
    ] }),
  } as unknown as BrowserCloudAccountSession
  const open = async () => {
    const view = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia] } })
    await flushPromises(); await view.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
    return view
  }
  const first = await open()
  expect(first.find('[data-document-id="project-document"]').exists()).toBe(true)
  expect(first.find('[data-document-id="stage-document"]').exists()).toBe(false)
  await first.get('[data-stage-id="a"]').trigger('click')
  await first.get('[data-document-id="stage-document"]').trigger('click')
  expect(first.get('[data-testid="cloud-document-text"]').text()).toBe('Stage A text')
  await first.get('[data-stage-id="b"]').trigger('click')
  expect(first.find('[data-testid="cloud-document-list"]').exists()).toBe(false)
  expect(first.find('[data-testid="cloud-document-text"]').exists()).toBe(false)
  await first.get('[data-stage-id="a"]').trigger('click'); first.unmount()
  const reopened = await open()
  expect(reopened.get('[data-stage-id="a"]').attributes('aria-pressed')).toBe('true')
  expect(reopened.find('[data-document-id="project-document"]').exists()).toBe(false)
  expect(reopened.find('[data-document-id="stage-document"]').exists()).toBe(true)
  reopened.unmount(); window.localStorage.removeItem(key)
  if (descriptor) Object.defineProperty(window, 'localStorage', descriptor)
  else Reflect.deleteProperty(window, 'localStorage')
})

it('opens a verified project Map in secure read-only mode even when Stages exist', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  let revoke = () => {}
  const session = { status: 'unlocked', onRevoked: (callback: () => void) => { revoke = callback; return () => {} },
    readCloudProject: vi.fn().mockRejectedValue(new BrowserReplayError('unsupported_history')),
    readRecoveryProject: vi.fn().mockResolvedValue({ project: { name: 'Project' }, stages: [{ id: 's', name: 'Stage' }], notes: [], documents: [],
      maps: [{ project_id: 'project', event_id: 'event', stage_id: null, data: { nodeData: { id: 'root', topic: 'Verified map', children: [] } }, annotations: {} }] }),
  } as unknown as BrowserCloudAccountSession
  const mapRenderer = defineComponent({ props: { map: { type: Object, required: true }, secureReadOnly: Boolean, persist: Function, importXMind: Function },
    template: '<div data-testid="map-renderer">{{ map.data.nodeData.topic }}</div>' })
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project' }, global: { plugins: [pinia], stubs: { MindMapEditor: mapRenderer } } })
  await flushPromises(); await wrapper.get('[data-testid="cloud-notes-open"]').trigger('click'); await flushPromises()
  expect(wrapper.get('[data-testid="cloud-project-notes-select"]').attributes('aria-pressed')).toBe('true')
  const renderer = wrapper.findComponent(mapRenderer)
  expect(renderer.props('secureReadOnly')).toBe(true)
  expect(renderer.props('map')).toMatchObject({ project_id: 'project', stage_id: null, read_only: true })
  expect(wrapper.text()).toContain('Verified map')
  await expect(renderer.props('persist')!()).rejects.toThrow('read_only')
  revoke(); await flushPromises()
  expect(wrapper.find('[data-testid="cloud-map-read"]').exists()).toBe(false)
})

const confirmedEntry = {
  entry_id: 'entry', new_total: '120.000000', delta: '20.000000', unit: 'symbols',
  writing_day: '2026-11-23', writing_time: null, occurred_at: '2026-11-23T12:00:00Z',
} as const

function webProgressView(cursor: number, entries: typeof confirmedEntry[], method = 'manual') {
  return {
    projectId: 'project', cursor, planHead: { header: {} },
    metadata: { name: 'Novel', status: 'активен', unit: 'symbols', work_method: method, goal: 1000 },
    materials: { notes: [], maps: [], documents: [], heads: [] },
    progress: [{ project_id: 'project', stage_id: null, base_total: '100.000000', event_id: String(cursor), entries }],
  }
}

it('shows the confirmed completion day separately from the deadline and the latest Web update', async () => {
  const pinia = createPinia()
  const locale = useLocaleStore(pinia)
  locale.language = 'ru'
  const read = webProgressView(12, [confirmedEntry])
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: async () => ({
      ...read,
      metadata: { ...read.metadata, status: 'завершен', deadline: '2026-12-01' },
      completedAt: '2026-11-24T11:00:00.000000Z',
      planHead: { header: { updated_at: '2026-11-28T15:00:00Z' } },
    }),
    materialCapabilities: async () => ({}), progressWriteReady: async () => false,
  }
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true,
      projectId: 'project', section: 'project', autoOpenRecovery: true },
    global: { plugins: [pinia] },
  })
  try {
    await flushPromises()
    const dates = wrapper.get('.fact-dates')
    const localDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', year: 'numeric' })
    expect(dates.findAll('strong').map(item => item.text())).toEqual([
      locale.formatDate('2026-12-01'), localDate.format(new Date('2026-11-24T11:00:00Z')),
    ])
    expect(wrapper.get('.history-delete').attributes('disabled')).toBeDefined()
    expect(wrapper.get('.workspace-columns .history-table').text()).toContain('+20')
    expect(wrapper.findAll('.workspace-columns [data-metric]')).toHaveLength(13)
    expect(wrapper.find('.workspace-columns .timeline-layout').exists()).toBe(false)
    expect(wrapper.find('.statistics-workspace > .timeline-layout').exists()).toBe(true)
  } finally { wrapper.unmount() }
})

it('notifies once on a confirmed Web entry and removal, with rejected removal shown only in the form', async () => {
  const pinia = createPinia()
  const notices = useNotificationsStore(pinia)
  const save = vi.fn().mockResolvedValueOnce(webProgressView(10, [confirmedEntry]))
    .mockRejectedValueOnce(new Error('refused')).mockResolvedValueOnce(webProgressView(11, []))
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: async () => webProgressView(9, []), materialCapabilities: async () => ({}),
    progressWriteReady: async () => true, saveWebProgress: save }
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true,
      projectId: 'project', section: 'project', autoOpenRecovery: true },
    global: { plugins: [pinia] },
  })
  try {
    await flushPromises()
    const form = wrapper.getComponent(ProgressWorkspace)
    form.vm.$emit('record', { new_total: 120 })
    await flushPromises()
    expect(notices.notifications.map(n => n.message)).toEqual(['В проект добавлено 20 символов'])
    expect(form.attributes('success')).toBeUndefined()
    expect(form.text()).not.toContain('В проект добавлено 20 символов')
    form.vm.$emit('remove', 'entry')
    await flushPromises()
    expect(form.get('[role="alert"]').text()).toBe('Не удалось сохранить изменения.')
    expect(wrapper.findAll('[role="alert"]')).toHaveLength(1)
    expect(notices.notifications).toHaveLength(1)
    form.vm.$emit('remove', 'entry')
    await flushPromises()
    expect(form.find('[role="alert"]').exists()).toBe(false)
    expect(form.attributes('success')).toBeUndefined()
    expect(notices.notifications.map(n => n.message)).toEqual([
      'В проект добавлено 20 символов', 'Запись прогресса удалена, итог пересчитан.',
    ])
  } finally { wrapper.unmount() }
})

it('retains the editor failure state until a progress retry is acknowledged', async () => {
  const pinia = createPinia()
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: async () => webProgressView(9, [], 'app'),
    materialCapabilities: async () => ({ document: true }), progressWriteReady: async () => true,
    saveWebProgress: vi.fn().mockRejectedValueOnce(new Error('refused'))
      .mockResolvedValueOnce(webProgressView(10, [confirmedEntry], 'app')) }
  const editor = defineComponent({ props: { failed: Boolean, recorded: Boolean }, emits: ['record'], template: '<div />' })
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, workspace: true,
      projectId: 'project', section: 'texts', autoOpenRecovery: true },
    global: { plugins: [pinia], stubs: { BrowserDocumentEditor: editor } },
  })
  try {
    await flushPromises()
    const active = wrapper.getComponent(editor)
    active.vm.$emit('record', 120)
    await flushPromises()
    expect(active.props()).toMatchObject({ failed: true, recorded: false })
    expect(useNotificationsStore(pinia).notifications).toHaveLength(0)
    active.vm.$emit('record', 120)
    await flushPromises()
    expect(active.props()).toMatchObject({ failed: false, recorded: true })
  } finally { wrapper.unmount() }
})

it('keeps the previous total until the server-confirmed Progress projection arrives', async () => {
  const { presentProgress } = await import('@/platform/web/progressView')
  const show = (entries: typeof confirmedEntry[], eventId: string) => ({
    project: { name: 'Project' }, notes: [], stages: [], documents: [],
    progress: [presentProgress({ project_id: 'project', stage_id: null, event_id: eventId,
      base_total: '100.000000', entries },
    { unit: 'symbols', goal: 1000, infinite: false, created_at: null }, '2026-11-23')],
  })
  let confirm!: (value: ReturnType<typeof show>) => void
  const save = vi.fn(() => new Promise<ReturnType<typeof show>>(resolve => { confirm = resolve }))
  const session = { status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: vi.fn().mockRejectedValue(new BrowserReplayError('unsupported_history')),
    readRecoveryProject: vi.fn().mockResolvedValue(show([], 'before')),
    progressWriteReady: vi.fn().mockResolvedValue(true), saveProgress: save,
  } as unknown as BrowserCloudAccountSession
  const pinia = createPinia()
  useMotionStore(pinia).preference = 'reduced'
  const wrapper = mount(BrowserCloudProjectRead, { props: { session, projectId: 'project', autoOpenRecovery: true, workspace: true },
    global: { plugins: [pinia] } })
  await flushPromises()
  const pane = () => wrapper.get('[data-testid="cloud-progress-read"]')
  await pane().get('input').setValue('120')
  await pane().get('form').trigger('submit')
  expect(save).toHaveBeenCalledWith('project', null, 'before', { total: 120 }, expect.any(AbortSignal))
  expect(pane().get('[data-testid="cloud-progress-total"]').text()).toBe('100')
  const notices = useNotificationsStore(pinia)
  expect(notices.notifications).toHaveLength(0)
  confirm(show([confirmedEntry], 'confirmed')); await flushPromises()
  expect(pane().get('[data-testid="cloud-progress-total"]').text()).toBe('120')
  expect(notices.notifications.map(n => n.message)).toEqual(['В проект добавлено 20 символов'])
  save.mockRejectedValueOnce(new Error('refused'))
  await pane().get('input').setValue('130')
  await pane().get('form').trigger('submit')
  await flushPromises()
  expect(pane().get('[role="alert"]').text()).toBe('Не удалось сохранить изменения.')
  expect(pane().get('[data-testid="cloud-progress-total"]').text()).toBe('120')
  expect(notices.notifications).toHaveLength(1)
  wrapper.unmount()
})

function materialReader(section: 'project' | 'notes' | 'maps') {
  const pinia = createPinia(); setActivePinia(pinia)
  const note = { project_id: 'p', source_type: 'project', content_format: 'plain', tags: [], checklist: [], updated_at: '2026-01-01' }
  const map = { project_id: 'p', data: {}, annotations: {} }
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: async () => ({ empty: false }),
    readRecoveryProject: async () => ({
      project: { id: 'p', name: 'Novel', goal: 500 }, stages: [{ id: 'b', name: 'Draft', settings: { goal: 100 } }],
      notes: [
        { ...note, id: 'root', stage_id: null, title: 'Outline', content: 'Project note' },
        { ...note, id: 'n', stage_id: 'b', title: 'Private', content: 'Draft note' },
      ],
      maps: [{ ...map, event_id: 'project-map', stage_id: null }, { ...map, event_id: 'stage-map', stage_id: 'b' }],
      documents: [{ id: 'd', stage_id: null, title: 'Main manuscript' }],
    }),
  } as unknown as BrowserCloudAccountSession
  return mount(BrowserCloudProjectRead, {
    props: { session, projectId: 'p', autoOpenRecovery: true, workspace: true, section },
    global: { plugins: [pinia], stubs: { MindMapEditor: true, NoteEditorDialog: true } },
  })
}

it.each(['wide', 'phone'])('opens notes and maps directly and returns to the same project or stage on %s screens', async layout => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: layout === 'phone' && query === phoneLayout }))
  const wrapper = materialReader('project')
  await flushPromises()
  try {
    expect(wrapper.text()).toContain('500')
    expect(wrapper.find('[data-testid="cloud-materials"]').exists()).toBe(false)
    expect(wrapper.find('.phone-actions').exists()).toBe(layout === 'phone')
    await wrapper.setProps({ section: 'texts' })
    expect(wrapper.text()).toContain('Main manuscript')
    await wrapper.setProps({ section: 'project' })
    for (const stage of [null, 'b']) {
      if (stage) await wrapper.get('[data-stage-id="b"] .stage-open-button').trigger('click')
      expect(wrapper.find('[data-panel="texts"]').exists()).toBe(!!stage || layout === 'phone')
      for (const section of ['notes', 'maps'] as const) {
        const action = wrapper.get(`[data-panel="${section}"]`)
        expect(action.text()).toBe(section === 'notes' ? 'Заметки' : 'Карты')
        await action.trigger('click')
        expect(wrapper.emitted('navigate')?.at(-1)).toEqual([section])
        await wrapper.setProps({ section })
        expect(wrapper.find('.stage-picker, .workspace-tabs, [data-testid="cloud-stage-list"]').exists()).toBe(false)
        expect(wrapper.text()).not.toContain('Main manuscript')
        if (section === 'notes') {
          expect(wrapper.text()).toContain('Draft note')
          expect(wrapper.text().includes('Project note')).toBe(!stage)
          expect(wrapper.get('.new-note-button').attributes('disabled')).toBeDefined()
        } else {
          const editor = wrapper.getComponent({ name: 'MindMapEditor' })
          expect(editor.props('map')).toMatchObject({ project_id: 'p', stage_id: stage })
          expect(editor.props('secureReadOnly')).toBe(true)
        }
        const back = wrapper.get('.notes-back-link')
        expect(back.text()).toBe(stage ? 'Вернуться к этапу' : 'Вернуться к проекту')
        await back.trigger('click')
        expect(wrapper.emitted('navigate')?.at(-1)).toEqual(['project'])
        await wrapper.setProps({ section: 'project' })
        expect(wrapper.vm.selectedStage).toBe(stage)
      }
    }
    await wrapper.get('[data-testid="cloud-project-notes-select"]').trigger('click')
    expect(wrapper.vm.selectedStage).toBeNull()
  } finally { wrapper.unmount(); vi.unstubAllGlobals() }
})

it.each(['notes', 'maps'] as const)('opens %s from the menu regardless of the old tab and returns to the list', async section => {
  const key = `nfprogress:${section}:workspace-view`
  const saved = section === 'maps' ? 'notes' : 'mindmap'
  vi.stubGlobal('localStorage', { getItem: (name: string) => name === key ? saved : null })
  const wrapper = materialReader(section)
  try {
    await flushPromises()
    expect(wrapper.findComponent({ name: 'MindMapEditor' }).exists()).toBe(section === 'maps')
    expect(wrapper.find('.new-note-button').exists()).toBe(section === 'notes')
    await wrapper.get('.notes-back-link').trigger('click')
    expect(wrapper.emitted('back')).toHaveLength(1)
    expect(wrapper.emitted('navigate')).toBeUndefined()
  } finally { wrapper.unmount(); vi.unstubAllGlobals() }
})
