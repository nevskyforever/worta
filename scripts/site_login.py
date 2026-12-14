"""Add the account link to the hosted landing page without replacing other content."""
import sys

LINK = '<a class="button button-small header-login" href="https://app.worta.ru/login">Войти</a>'
STYLE = """    <style>
      .header-inner .primary-nav { margin-inline-start: auto; }
      @media (min-width: 861px) and (max-width: 1100px) {
        .header-inner, .header-inner .primary-nav { gap: 12px; }
        .header-inner .primary-nav { flex-wrap: wrap; }
      }
      @media (max-width: 860px) {
        .header-inner { gap: 10px; }
        .header-login { margin-inline-start: auto; }
        .header-inner .menu-toggle { order: 1; }
        .header-inner .primary-nav { order: 2; }
      }
    </style>"""


def add_login(page: str) -> str:
    if page.count('<header class="site-header">') != 1 or page.count('</head>') != 1:
        raise ValueError('Unexpected landing page')
    start = page.index('<header class="site-header">')
    header = page[start:page.index('</header>', start)]
    if LINK in header:
        return page
    if header.count('</nav>') != 1 or 'header-login' in page:
        raise ValueError('Unexpected header layout')
    updated = header.replace('</nav>', '</nav>\n        ' + LINK)
    return page.replace(header, updated, 1).replace('  </head>', STYLE + '\n  </head>', 1)


if __name__ == '__main__':
    sys.stdout.write(add_login(sys.stdin.read()))
