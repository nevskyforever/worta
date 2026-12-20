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

  function updateThemeButton(theme) {
    if (!themeButton) return
    const nextTheme = theme === 'dark' ? 'light' : 'dark'
    themeButton.setAttribute('aria-label', `Включить ${nextTheme === 'dark' ? 'тёмную' : 'светлую'} тему`)
    themeButton.querySelector('.theme-icon').textContent = theme === 'dark' ? '☼' : '◐'
  }

  const savedTheme = readTheme()
  if (savedTheme) root.dataset.theme = savedTheme
  updateThemeButton(savedTheme || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))

  themeButton?.addEventListener('click', () => {
    const current = root.dataset.theme || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    const next = current === 'dark' ? 'light' : 'dark'
    root.dataset.theme = next
    try {
      window.localStorage.setItem('worta-landing-theme', next)
    } catch {
      // Theme selection still works for this page view.
    }
    updateThemeButton(next)
  })

  document.body.classList.add('js-enabled')
  if (menuButton && navigation) {
    menuButton.hidden = false
    menuButton.addEventListener('click', () => {
      const isOpen = menuButton.getAttribute('aria-expanded') === 'true'
      menuButton.setAttribute('aria-expanded', String(!isOpen))
      menuButton.querySelector('.visually-hidden').textContent = isOpen ? 'Открыть меню' : 'Закрыть меню'
      navigation.classList.toggle('menu-open', !isOpen)
    })

    navigation.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => {
        navigation.classList.remove('menu-open')
        menuButton.setAttribute('aria-expanded', 'false')
        menuButton.querySelector('.visually-hidden').textContent = 'Открыть меню'
      })
    })

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && menuButton.getAttribute('aria-expanded') === 'true') {
        navigation.classList.remove('menu-open')
        menuButton.setAttribute('aria-expanded', 'false')
        menuButton.querySelector('.visually-hidden').textContent = 'Открыть меню'
        menuButton.focus()
      }
    })
  }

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
    return text.replace(/\b(?:WORTA|Worta|NFProgress)\b/g, 'worta').replace(/\b6\.0\.10\b/g, '6.0')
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
    document.body.classList.add('motion-ready')
  }
})()

;(() => {
  const signup = document.querySelector('#register')
  if (!signup) return
  const description = document.querySelector('#access-description')
  const footnote = document.querySelector('.hero-footnote')
  const action = document.querySelector('#access-action')
  const link = document.querySelector('#access-link')
  const login = link.href
  function apply(policy) {
    const enabled = policy?.registration_enabled === true
    const open = enabled && policy.mode === 'open' && policy.requires_approval === false
    const review = enabled && policy.mode === 'approval' && policy.requires_approval === true
    const closed = policy?.mode === 'closed' && policy.registration_enabled === false
    const label = review ? 'Подать заявку' : 'Создать аккаунт'
    signup.hidden = !(open || review)
    signup.textContent = review ? label : 'Регистрация'
    action.href = signup.hidden ? '#availability' : signup.href
    action.querySelector('span').textContent = signup.hidden ? 'Узнать о доступе' : label
    link.href = signup.hidden ? login : signup.href
    link.textContent = signup.hidden ? 'Войти' : label
    if (open) {
      footnote.textContent = 'Регистрация открыта.'
      description.textContent = 'Создайте учётную запись и подтвердите адрес электронной почты.'
    } else if (review) {
      footnote.textContent = 'Регистрация по заявкам.'
      description.textContent = 'Подтвердите адрес электронной почты и дождитесь одобрения заявки.'
    } else if (closed) {
      footnote.textContent = 'Регистрация закрыта. Доступ по приглашениям.'
      description.textContent = 'Для создания учётной записи требуется индивидуальное приглашение.'
    } else {
      footnote.textContent = 'Не удалось проверить доступность регистрации.'
      description.textContent = 'Если у вас есть учётная запись, войдите в worta. Для проверки регистрации попробуйте обновить страницу позже.'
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
