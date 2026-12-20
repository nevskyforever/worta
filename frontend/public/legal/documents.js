// Public read-only page. No account session, analytics, URL parameters or external content.
const statusLine = document.querySelector('#status')
const labels = {
  ru: ['Документы облачного сервиса', 'Загружаем действующие редакции…', 'Содержание', 'Редакция',
    'Документы доступны без входа. Просмотр не означает принятия условий.',
    'Политика обработки данных пока не опубликована.', 'Не удалось получить действующие документы. Обновите страницу.'],
  en: ['Cloud service documents', 'Loading current documents…', 'Contents', 'Revision',
    'No sign-in required. Viewing the documents does not mean you accept the terms.',
    'The privacy policy has not been published yet.', 'Could not load the current documents. Refresh the page.'],
  es: ['Documentos del servicio en la nube', 'Cargando los documentos vigentes…', 'Índice', 'Versión',
    'No necesitas iniciar sesión. Leer los documentos no implica aceptar las condiciones.',
    'La política de privacidad aún no se ha publicado.', 'No se pudieron cargar los documentos vigentes. Actualiza la página.'],
  de: ['Dokumente zum Cloud-Dienst', 'Aktuelle Dokumente werden geladen…', 'Inhalt', 'Fassung',
    'Keine Anmeldung erforderlich. Das Lesen der Dokumente gilt nicht als Zustimmung.',
    'Die Datenschutzerklärung ist noch nicht veröffentlicht.', 'Die aktuellen Dokumente konnten nicht geladen werden. Laden Sie die Seite neu.'],
  fr: ['Documents du service cloud', 'Chargement des documents en vigueur…', 'Sommaire', 'Version',
    'Ces documents sont accessibles sans connexion. Leur lecture ne vaut pas acceptation.',
    'La politique de confidentialité n’est pas encore publiée.', 'Impossible de charger les documents en vigueur. Actualisez la page.'],
  pt_BR: ['Documentos do serviço em nuvem', 'Carregando os documentos vigentes…', 'Índice', 'Versão',
    'Não é preciso entrar. A leitura dos documentos não implica aceitação dos termos.',
    'A política de privacidade ainda não foi publicada.', 'Não foi possível carregar os documentos vigentes. Atualize a página.'],
}
const preferred = navigator.language.split('-')[0]
const language = preferred === 'pt' ? 'pt_BR' : Object.hasOwn(labels, preferred) ? preferred : 'ru'
const [title, loading, toc, revision, ready, unpublished, failed] = labels[language]
document.documentElement.lang = language.replace('_', '-')
document.title = title + ' · worta'
document.querySelector('h1').textContent = title
document.querySelector('nav').setAttribute('aria-label', toc)
statusLine.textContent = loading

function element(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

async function loadDocuments() {
  const response = await fetch('/api/v1/legal/documents/public?language=' + language, {
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
  })
  if (!response.ok) throw new Error()
  const { documents } = await response.json()
  if (!Array.isArray(documents) || !documents.length) throw new Error()
  const navigation = document.querySelector('nav')
  const container = document.querySelector('#documents')
  for (const doc of documents) {
    const article = document.createElement('article')
    article.id = doc.document_id
    article.lang = doc.language.replace('_', '-')
    const link = element('a', doc.title)
    link.href = '#' + encodeURIComponent(article.id)
    link.lang = article.lang
    navigation.append(link)
    article.append(element('h2', doc.title), element('small', revision + ' ' + doc.revision), element('p', doc.content))
    container.append(article)
  }
  statusLine.textContent = documents.some(doc => doc.document_type === 'privacy_policy')
    ? ready : unpublished
}
loadDocuments().catch(() => {
  statusLine.textContent = failed
})
