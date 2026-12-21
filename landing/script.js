(() => {
  const root = document.documentElement
  const themeButton = document.querySelector('.theme-toggle')
  const menuButton = document.querySelector('.menu-toggle')
  const navigation = document.querySelector('#primary-nav')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

  function readTheme() {
    try {
      const saved = window.localStorage.getItem('worta-landing-theme')
      return saved === 'light' || saved === 'dark' ? saved : null
    } catch {
      return null
    }
  }

  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')

  function applyTheme(theme) {
    root.dataset.theme = theme
    themeButton.setAttribute('aria-label', theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему')
  }

  applyTheme(readTheme() || (systemTheme.matches ? 'dark' : 'light'))
  themeButton.hidden = false
  systemTheme.addEventListener('change', () => {
    if (!readTheme()) applyTheme(systemTheme.matches ? 'dark' : 'light')
  })

  themeButton.addEventListener('click', () => {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    try {
      window.localStorage.setItem('worta-landing-theme', next)
    } catch {
      // Theme selection still works for this page view.
    }
  })

  document.body.classList.add('js-enabled')
  function setMenu(open) {
    menuButton.setAttribute('aria-expanded', String(open))
    menuButton.querySelector('.visually-hidden').textContent = open ? 'Закрыть меню' : 'Открыть меню'
    navigation.classList.toggle('menu-open', open)
  }

  menuButton.hidden = false
  menuButton.addEventListener('click', () => setMenu(!navigation.classList.contains('menu-open')))
  document.addEventListener('click', event => {
    if (!menuButton.contains(event.target) && navigation.classList.contains('menu-open')) setMenu(false)
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && navigation.classList.contains('menu-open')) {
      setMenu(false)
      menuButton.focus()
    }
  })

  // Keep the images and captions available as ordinary links without scripting.
  function setupGallery(gallery) {
    const tabs = gallery.querySelector('.tabs')
    const buttons = [...tabs.querySelectorAll('button')]
    const panels = [...gallery.querySelectorAll('figure')]

    function select(index) {
      buttons.forEach((button, i) => {
        button.setAttribute('aria-selected', String(index === i))
        button.tabIndex = index === i ? 0 : -1
        panels[i].hidden = index !== i
      })
    }

    tabs.setAttribute('role', 'tablist')
    buttons.forEach((button, index) => {
      const panel = panels[index]
      button.id = gallery.id + '-tab-' + index
      panel.id = gallery.id + '-panel-' + index
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-controls', panel.id)
      panel.setAttribute('role', 'tabpanel')
      panel.setAttribute('aria-labelledby', button.id)
      button.addEventListener('click', () => select(index))
      button.addEventListener('keydown', event => {
        const last = buttons.length - 1
        const next = {
          ArrowRight: index === last ? 0 : index + 1,
          ArrowLeft: index === 0 ? last : index - 1,
          Home: 0,
          End: last,
        }[event.key]
        if (next === undefined) return
        event.preventDefault()
        select(next)
        buttons[next].focus()
      })
    })
    select(0)
    tabs.hidden = false
  }

  document.querySelectorAll('.gallery').forEach(setupGallery)

  function setupViewer(dialog) {
    if (!dialog.showModal) return
    const links = [...document.querySelectorAll('.preview')]
    const viewport = dialog.querySelector('.viewer-image')
    const zoom = viewport.querySelector('button')
    const image = viewport.querySelector('img')
    const label = dialog.querySelector('#viewer-label')
    let current = 0

    function show(index) {
      current = (index + links.length) % links.length
      const link = links[current]
      const tabId = link.closest('figure')?.getAttribute('aria-labelledby')
      const title = document.getElementById(tabId)?.textContent || 'Прогресс'
      label.textContent = title + ' · ' + (current + 1) + ' / ' + links.length
      viewport.classList.remove('zoomed')
      zoom.setAttribute('aria-pressed', 'false')
      image.alt = link.querySelector('img').alt
      zoom.setAttribute('aria-description', image.alt)
      image.src = link.href
    }

    links.forEach((link, index) => {
      link.setAttribute('aria-haspopup', 'dialog')
      link.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        show(index)
        dialog.showModal()
      })
    })
    dialog.querySelector('.previous').addEventListener('click', () => show(current - 1))
    dialog.querySelector('.next').addEventListener('click', () => show(current + 1))
    dialog.querySelector('.close').addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', event => {
      if (event.target === dialog || event.target === viewport) dialog.close()
    })
    dialog.addEventListener('keydown', event => {
      if (viewport.classList.contains('zoomed')) return
      if (event.key === 'ArrowLeft') show(current - 1)
      if (event.key === 'ArrowRight') show(current + 1)
    })
    zoom.addEventListener('click', event => {
      const x = event.detail ? event.offsetX / image.clientWidth : 0.5
      const y = event.detail ? event.offsetY / image.clientHeight : 0.5
      const zoomed = viewport.classList.toggle('zoomed')
      zoom.setAttribute('aria-pressed', String(zoomed))
      if (zoomed) {
        viewport.scrollLeft = x * image.clientWidth - viewport.clientWidth / 2
        viewport.scrollTop = y * image.clientHeight - viewport.clientHeight / 2
      }
    })
  }
  setupViewer(document.querySelector('dialog'))

  const downloadNote = document.querySelector('#download-note')
  const supportedPlatforms = new Set(['windows', 'macos-arm', 'macos-intel'])
  const allowedDownloadHosts = new Set(['github.com', 'nfproject.ru', 'worta.ru', 'www.worta.ru'])
  const downloadFormats = {
    windows: { architecture: /windows[-_](?:x86_64|x64|x86-64)|win[-_]x64/i, extension: /\.exe$/i },
    'macos-arm': { architecture: /(?:mac|macos|darwin)[-_](?:arm|arm64|aarch64)/i, extension: /\.(?:dmg|zip)$/i },
    'macos-intel': { architecture: /(?:mac|macos|darwin)[-_](?:intel|x86_64|x64)/i, extension: /\.(?:dmg|zip)$/i },
  }

  function validRelease(release) {
    if (!release || typeof release !== 'object') return false
    if (!supportedPlatforms.has(release.platform)) return false
    if (!['available', 'preparing', 'unavailable'].includes(release.status)) return false
    // The 6.0 betas used both prerelease labels and numeric package versions.
    if (release.version && (typeof release.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.version) || /^6\.0\.\d$/.test(release.version))) return false
    if (release.status === 'preparing' && !release.version) return false

    if (release.status !== 'available') return release.url == null
    if (!release.version || typeof release.url !== 'string') return false

    try {
      const url = new URL(release.url)
      if (/\bbeta\b/i.test(decodeURIComponent(url.pathname))) return false
      const format = downloadFormats[release.platform]
      const filename = decodeURIComponent(url.pathname.split('/').pop() || '')
      return url.protocol === 'https:' && !url.username && !url.password && !url.port && allowedDownloadHosts.has(url.hostname) && url.pathname.includes(release.version) && format.architecture.test(filename) && format.extension.test(filename)
    } catch {
      return false
    }
  }

  function displayRelease(text) {
    return text.replace(/\b(?:WORTA|Worta|NFProgress)\b/g, 'worta').replace(/\b6\.0\.1[012]\b/g, '6.0')
  }

  async function loadDesktopReleases() {
    if (!downloadNote) return
    downloadNote.textContent = 'Проверяем доступность установщиков…'

    try {
      const response = await fetch('releases.json', { cache: 'no-cache' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)

      const data = await response.json()
      if (!data || data.schema_version !== 1 || !Array.isArray(data.releases) || data.releases.length !== supportedPlatforms.size) {
        throw new Error('Invalid release list')
      }

      const releases = data.releases.filter(validRelease)
      if (releases.length !== supportedPlatforms.size || new Set(releases.map((release) => release.platform)).size !== supportedPlatforms.size) {
        throw new Error('Invalid platform list')
      }
      const uniqueReleases = new Map(releases.map((release) => [release.platform, release]))
      uniqueReleases.forEach((release, platform) => {
        const card = document.querySelector(`.download-card[data-platform="${platform}"]`)
        if (!card) return

        const version = card.querySelector('.download-version')
        const status = card.querySelector('.download-status')
        card.dataset.releaseStatus = release.status
        version.textContent = release.version ? `Версия ${displayRelease(release.version)}` : 'Версия не подтверждена'
        status.textContent = typeof release.message === 'string'
          ? displayRelease(release.message)
          : release.status === 'preparing'
            ? `Версия ${displayRelease(release.version)} готовится.`
            : release.status === 'unavailable'
              ? 'Временно недоступно.'
              : 'Установочный файл опубликован.'

        if (release.status !== 'available') return

        const link = document.createElement('a')
        link.className = 'download-button'
        link.href = release.url
        link.textContent = 'Скачать'
        link.setAttribute('aria-label', 'Скачать для ' + card.querySelector('h3').textContent)
        status.hidden = status.textContent === 'Скачать worta ' + displayRelease(release.version)
        card.append(link)
      })

      if (Array.from(uniqueReleases.values()).some((release) => release.status === 'available')) {
        downloadNote.textContent = typeof data.message === 'string'
          ? displayRelease(data.message)
          : 'Выберите сборку для своей платформы.'
      } else {
        downloadNote.textContent = typeof data.message === 'string'
          ? displayRelease(data.message)
          : 'Загрузки временно недоступны: подтверждённых установщиков worta пока нет.'
      }
    } catch {
      downloadNote.textContent = 'Не удалось загрузить список релизов. Попробуйте позже.'
    }
  }

  loadDesktopReleases()

  if (!reducedMotion.matches && 'IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries, currentObserver) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible')
          currentObserver.unobserve(entry.target)
        }
      })
    }, { threshold: 0.12 })

    document.querySelectorAll('.reveal').forEach((element) => observer.observe(element))
  }
})()

;(() => {
  const signup = document.querySelector('#register')
  if (!signup) return
  const description = document.querySelector('#access-description')
  const link = document.querySelector('#access-link')
  const login = link.href

  function apply(policy) {
    const enabled = policy?.registration_enabled === true
    const open = enabled && policy.mode === 'open' && policy.requires_approval === false
    const review = enabled && policy.mode === 'approval' && policy.requires_approval === true
    signup.hidden = !(open || review)
    signup.textContent = review ? 'Подать заявку' : 'Регистрация'
    link.href = signup.hidden ? login : signup.href
    link.querySelector('span').textContent = open ? 'Создать аккаунт' : review ? 'Подать заявку' : 'Войти'
    if (open) {
      description.textContent = 'Регистрация открыта. Создайте учётную запись и подтвердите почту.'
    } else if (review) {
      description.textContent = 'Регистрация по заявкам. Подтвердите почту и дождитесь одобрения администратора.'
    } else if (policy?.mode === 'closed' && policy.registration_enabled === false) {
      description.textContent = 'Регистрация закрыта. Доступ по индивидуальным приглашениям.'
    } else {
      description.textContent = 'Не удалось проверить доступность регистрации. Если у вас есть учётная запись, войдите в worta.'
    }
  }

  let pending = false
  async function refresh() {
    if (pending || document.hidden) return
    pending = true
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 6500)
    try {
      const result = await fetch('https://app.worta.ru/api/v1/auth/registration', {
        credentials: 'omit', cache: 'no-store', signal: controller.signal,
      })
      const policy = result.ok ? await result.json() : null
      apply(policy)
    } catch {
      apply(null)
    } finally {
      clearTimeout(timeout)
      pending = false
    }
  }
  refresh()
  window.addEventListener('pageshow', event => { if (event.persisted) refresh() })
  document.addEventListener('visibilitychange', refresh)
  setInterval(refresh, 60000)
})()
