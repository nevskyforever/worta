import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QUOTA_EXCEEDED_EVENT, type StorageUsage } from '@/api/cloudStorage'
import { storageCopy, storagePercent } from '@/content/cloudStorage'
import { useLocaleStore, SUPPORTED_LANGUAGES } from '@/stores/locale'
import CloudStorageMeter from './CloudStorageMeter.vue'

function usage(used_bytes: number, quota_bytes = 100): StorageUsage {
  return { used_bytes, quota_bytes, free_bytes: Math.max(0, quota_bytes - used_bytes) }
}

function open(read: (signal: AbortSignal) => Promise<StorageUsage>) {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const wrapper = mount(CloudStorageMeter, { props: { read, refreshing: false }, global: { plugins: [pinia] } })
  cleanup.push(() => wrapper.unmount())
  return wrapper
}

const cleanup: Array<() => void> = []
afterEach(() => { for (const stop of cleanup.splice(0)) stop() })

describe('cloud storage on Web and Desktop', () => {
  it.each([
    [0, 100, 'normal', 0],
    [79, 100, 'normal', 79],
    [80, 100, 'warning', 80],
    [94999, 100000, 'warning', 94],
    [95, 100, 'critical', 95],
    [100, 100, 'full', 100],
    [200, 100, 'full', 100],
    [0, 0, 'full', 100],
  ] as const)('uses the exact byte thresholds for %i of %i', async (used, quota, level, percent) => {
    const wrapper = open(async () => usage(used, quota))
    await flushPromises()
    expect(wrapper.attributes('data-level')).toBe(level)
    expect(wrapper.get('[role=meter]').attributes('aria-valuenow')).toBe(String(percent))
    expect(wrapper.text()).toContain('Свободно')
    if (level !== 'normal') expect(wrapper.text()).toContain(storageCopy('ru')[level])
    else expect(wrapper.find('.storage-warning').exists()).toBe(false)
  })

  it('handles large integers and every supported locale', () => {
    expect(storagePercent(usage(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER))).toBe(99)
    for (const { code: language } of SUPPORTED_LANGUAGES) {
      const copy = storageCopy(language)
      expect(copy.warning).toContain('80')
      expect(copy.critical).toContain('95')
      expect(copy.rejected).toBeTruthy()
      if (language !== 'ru') expect(JSON.stringify(copy)).not.toMatch(/[а-яё]/i)
    }
  })

  it('clears stale values after a failed or malformed refresh and allows a retry', async () => {
    const read = vi.fn().mockResolvedValueOnce(usage(90))
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce({ ...usage(95), free_bytes: 20 })
      .mockResolvedValueOnce(usage(16))
    const wrapper = open(read)
    await flushPromises()
    expect(wrapper.text()).toContain('90 Б')
    window.dispatchEvent(new Event(QUOTA_EXCEEDED_EVENT))
    await flushPromises()
    expect(wrapper.find('[role=meter]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('private')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(storageCopy('ru').failed)
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('84 Б')
  })

  it('ignores a stale response after sync and cancels in-flight reads on close', async () => {
    let finish!: (value: StorageUsage) => void
    const read = vi.fn().mockReturnValueOnce(new Promise<StorageUsage>(resolve => { finish = resolve }))
      .mockResolvedValue(usage(82))
    const wrapper = open(read)
    await wrapper.setProps({ refreshing: true })
    await wrapper.setProps({ refreshing: false })
    expect(read.mock.calls[0]![0].aborted).toBe(true)
    finish(usage(2))
    await flushPromises()
    expect(wrapper.text()).toContain('82 Б')
    cleanup.pop()!()
    expect(read.mock.calls[1]![0].aborted).toBe(true)
  })
})
