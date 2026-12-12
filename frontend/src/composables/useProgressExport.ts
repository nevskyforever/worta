import { ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import type { Project } from '@/types/api'
import {
  copyProgressImage,
  downloadProgressImage,
  progressShareTitle,
} from '@/platform/progressShare'

export function useProgressExport(project: () => Project | undefined) {
  const locale = useLocaleStore()
  const t = locale.translate
  const notifications = useNotificationsStore()
  const sharingProgress = ref(false)

  type ProgressExportDestination = 'clipboard' | 'download'

  async function exportProgress(
    entity: Project,
    destination: ProgressExportDestination,
    parentName?: string,
  ): Promise<void> {
    if (entity.infinite) {
      notifications.warning(t('Для проекта без цели нельзя создать картинку прогресса'))
      return
    }
    if (sharingProgress.value) return

    sharingProgress.value = true
    try {
      const fractionDigits = entity.unit === 'symbols' ? 0 : 2
      const goalLabel = entity.goal === null
        ? t('Без лимита')
        : locale.formatNumber(entity.goal, fractionDigits)
      const shareTheme: 'light' | 'dark' = document.documentElement.dataset.theme === 'dark'
        ? 'dark'
        : 'light'
      const payload = {
        title: progressShareTitle(entity.name, parentName),
        progress: entity.progress,
        coverImage: project()?.cover_image ?? null,
        statusLabel: t(entity.status === 'активен' ? 'Активен' : entity.status === 'в архиве' ? 'В архиве' : 'Завершён'),
        progressText: `${locale.formatNumber(entity.total, fractionDigits)} ${locale.formatUnit(entity.unit, entity.total)} / ${goalLabel} ${locale.formatUnit(entity.unit, entity.goal ?? 0)}`,
        footerLabel: entity.deadline ? locale.formatDate(entity.deadline) : t('Без срока'),
        footerDetail: parentName || !entity.stages_enabled
          ? undefined
          : `${t(project()?.name === 'Общий проект' ? 'Источников' : 'Этапов')}: ${locale.formatNumber(entity.stages.length, 0)}`,
        theme: shareTheme,
      }
      if (destination === 'clipboard') {
        await copyProgressImage(payload)
      } else {
        await downloadProgressImage(payload)
      }
      notifications.show(
        destination === 'clipboard'
          ? t('Картинка прогресса добавлена в буфер обмена')
          : t('Картинка прогресса скачана в формате PNG'),
        'info',
      )
    } catch {
      notifications.error(t('Не удалось создать картинку прогресса.'))
    } finally {
      sharingProgress.value = false
    }
  }

  return { sharingProgress, exportProgress }
}
