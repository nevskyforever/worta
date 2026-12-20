import type { SupportedLanguage } from '@/types/api'
import type { StorageUsage } from '@/api/cloudStorage'

const copy = {
  ru: {
    title: 'Облачное хранилище', used: 'Занято', free: 'Свободно', total: 'Лимит', refresh: 'Обновить данные хранилища',
    loading: 'Проверяем объём хранилища…', failed: 'Не удалось узнать, сколько места доступно.',
    warning: 'Занято не менее 80% места.', critical: 'Занято не менее 95% места. Для новых изменений может не хватить места.',
    full: 'Свободного места нет. Новые загрузки недоступны. Сохранённые данные можно читать.',
    rejected: 'Для этой загрузки не хватает места в облаке. Проверьте лимит в настройках и сохраните копию правок.',
    coverRejected: 'Проект создан без обложки. В облаке не хватило места. Когда место появится, добавьте обложку при редактировании проекта.',
    history: 'В лимит входят версии, вложения и позиции чтения. После удаления история занимает место.',
    units: ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ', 'ПиБ'],
  },
  en: {
    title: 'Cloud storage', used: 'Used', free: 'Free', total: 'Limit', refresh: 'Refresh storage usage',
    loading: 'Checking storage…', failed: 'Could not check the available space.',
    warning: 'At least 80% of your storage is used.', critical: 'At least 95% is used. There may not be room for new changes.',
    full: 'No free space. New uploads are unavailable. You can still read saved data.',
    rejected: 'Not enough cloud space for this upload. Check your limit in settings and keep a copy of your edits.',
    coverRejected: 'The project was created without a cover because there wasn’t enough cloud space. When space is available, add the cover when editing the project.',
    history: 'Versions, attachments and reading positions count toward usage. History still takes space after deletion.',
    units: ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'],
  },
  es: {
    title: 'Almacenamiento en la nube', used: 'Usado', free: 'Libre', total: 'Límite', refresh: 'Actualizar el uso del almacenamiento',
    loading: 'Comprobando el espacio…', failed: 'No se pudo consultar el espacio disponible.',
    warning: 'Se ha usado al menos el 80 % del espacio.', critical: 'Se ha usado al menos el 95 %. Puede faltar espacio para nuevos cambios.',
    full: 'No queda espacio para nuevas cargas. Puedes seguir leyendo los datos guardados.',
    rejected: 'No hay espacio suficiente en la nube para esta carga. Revisa el límite en Ajustes y guarda una copia de los cambios.',
    coverRejected: 'El proyecto se creó sin portada porque no había suficiente espacio en la nube. Cuando haya espacio, añade la portada al editar el proyecto.',
    history: 'Se incluyen las versiones, los adjuntos y las posiciones de lectura. El historial sigue ocupando espacio tras la eliminación.',
    units: ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'],
  },
  de: {
    title: 'Cloud-Speicher', used: 'Belegt', free: 'Frei', total: 'Limit', refresh: 'Speicherbelegung aktualisieren',
    loading: 'Speicher wird geprüft…', failed: 'Freier Speicher konnte nicht ermittelt werden.',
    warning: 'Mindestens 80 % des Speichers sind belegt.', critical: 'Mindestens 95 % sind belegt. Für neue Änderungen kann der Platz fehlen.',
    full: 'Kein Platz für neue Uploads. Gespeicherte Daten können weiterhin gelesen werden.',
    rejected: 'Zu wenig Cloud-Speicher für diesen Upload. Prüfe das Limit in den Einstellungen und sichere eine Kopie deiner Änderungen.',
    coverRejected: 'Das Projekt wurde ohne Cover erstellt, weil der Cloud-Speicher nicht ausreichte. Sobald Platz verfügbar ist, kannst du das Cover beim Bearbeiten des Projekts hinzufügen.',
    history: 'Versionen, Anhänge und Lesepositionen zählen mit. Der Verlauf belegt auch nach dem Löschen Speicher.',
    units: ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'],
  },
  fr: {
    title: 'Stockage en ligne', used: 'Utilisé', free: 'Libre', total: 'Limite', refresh: 'Actualiser le stockage utilisé',
    loading: 'Vérification du stockage…', failed: 'Impossible de vérifier l’espace disponible.',
    warning: 'Au moins 80 % de l’espace est utilisé.', critical: 'Au moins 95 % est utilisé. Vous risquez de manquer de place pour vos modifications.',
    full: 'Plus de place pour les nouveaux envois. Vous pouvez toujours lire les données enregistrées.',
    rejected: 'Espace en ligne insuffisant pour cet envoi. Vérifiez la limite dans les paramètres et gardez une copie de vos modifications.',
    coverRejected: 'Le projet a été créé sans couverture faute d’espace en ligne. Une fois l’espace disponible, ajoutez la couverture en modifiant le projet.',
    history: 'Les versions, pièces jointes et positions de lecture sont incluses. L’historique occupe toujours de l’espace après suppression.',
    units: ['o', 'Kio', 'Mio', 'Gio', 'Tio', 'Pio'],
  },
  pt_BR: {
    title: 'Armazenamento na nuvem', used: 'Usado', free: 'Livre', total: 'Limite', refresh: 'Atualizar uso do armazenamento',
    loading: 'Verificando espaço…', failed: 'Não foi possível consultar o espaço disponível.',
    warning: 'Pelo menos 80% do espaço está em uso.', critical: 'Pelo menos 95% está em uso. Pode faltar espaço para novas alterações.',
    full: 'Sem espaço para novos envios. Você ainda pode ler os dados salvos.',
    rejected: 'Não há espaço suficiente na nuvem para este envio. Confira o limite nas configurações e guarde uma cópia das alterações.',
    coverRejected: 'O projeto foi criado sem capa por falta de espaço na nuvem. Quando houver espaço, adicione a capa ao editar o projeto.',
    history: 'Versões, anexos e posições de leitura contam para o limite. O histórico continua ocupando espaço após a exclusão.',
    units: ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'],
  },
} satisfies Record<SupportedLanguage, Record<string, string | string[]>>

export function storageCopy(language: SupportedLanguage) {
  return copy[language]
}

export function storagePercent(usage: StorageUsage): number {
  if (!usage.free_bytes) return 100
  // Compare integer bytes even for quotas near Number.MAX_SAFE_INTEGER.
  return Number(BigInt(usage.used_bytes) * 100n / BigInt(usage.quota_bytes))
}

export function storageLevel(percent: number) {
  return percent === 100 ? 'full' : percent >= 95 ? 'critical' : percent >= 80 ? 'warning' : 'normal'
}

export function formatStorage(bytes: number, language: SupportedLanguage, exact = false): string {
  const { units } = storageCopy(language)
  let index = 0
  if (!exact) while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024
    index++
  }
  return bytes.toLocaleString(language.replace('_', '-'), { maximumFractionDigits: 2 }) + ' ' + units[index]
}
