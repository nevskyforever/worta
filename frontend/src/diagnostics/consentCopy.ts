import type { SupportedLanguage } from '@/types/api'

interface ConsentCopy {
  journalDesktop: string
  journalWeb: string
  title: string
  off: string
  on: string
  review: string
  grant: string
  decline: string
  withdraw: string
  consent: string
  handling: string
  privacy: string
  failed: string
  linkFailed: string
}

export const consentCopy: Record<SupportedLanguage, ConsentCopy> = {
  ru: {
    journalDesktop: 'Журнал остаётся на компьютере. Тексты, названия, пароли и ключи в него не записываются.',
    journalWeb: 'Журнал хранится в памяти вкладки до блокировки ключа или выхода.',
    title: 'Краткие отчёты об ошибках',
    off: 'Автоматическая отправка выключена.',
    on: 'Автоматическая отправка включена.',
    review: 'Условия отправки',
    grant: 'Даю согласие и включаю отправку',
    decline: 'Не отправлять',
    withdraw: 'Отключить и отозвать согласие',
    consent: 'Я добровольно разрешаю оператору worta Кишочкину Роману Руслановичу автоматически получать и обрабатывать отчёты о новых сбоях для поиска и исправления ошибок. В отчёт входят версия приложения, платформа и коды модуля, операции, места и типа ошибки. Полный журнал, тексты и данные входа не передаются.',
    handling: 'При соединении сервер видит IP-адрес. В России оператор подсчитывает сбои по дням и хранит сводки до 30 дней без привязки к аккаунту. Выбор действует для этого профиля на устройстве до отключения. Отозвать согласие можно здесь. Отказ не ограничивает работу worta. Вопросы и отзывы согласия можно направить на contact@worta.ru.',
    privacy: 'Политика обработки персональных данных',
    failed: 'Не удалось сохранить выбор. Отправка в этом окне выключена. Проверьте доступ к локальному хранилищу и повторите попытку.',
    linkFailed: 'Не удалось открыть политику. Адрес страницы https://app.worta.ru/legal/index.html#privacy',
  },
  en: {
    journalDesktop: 'The log stays on this computer. It does not record texts, names, passwords or keys.',
    journalWeb: 'The log stays in this tab’s memory until you lock the key or sign out.',
    title: 'Brief error reports',
    off: 'Automatic reporting is off.',
    on: 'Automatic reporting is on.',
    review: 'Reporting terms',
    grant: 'I consent and enable reporting',
    decline: 'Don’t send',
    withdraw: 'Turn off and withdraw consent',
    consent: 'I voluntarily allow Roman Ruslanovich Kishochkin, the operator of worta, to automatically receive and process reports of new failures to find and fix bugs. Reports contain the app version, platform and codes for the module, operation, error location and type. They exclude the full log, writing and sign-in details.',
    handling: 'The server sees the IP address during the connection. In Russia, the operator counts errors by day and keeps summaries for up to 30 days without linking them to an account. This choice applies to this device profile until you turn it off. You can withdraw consent here. Declining does not limit worta. Send questions or consent withdrawals to contact@worta.ru.',
    privacy: 'Privacy policy',
    failed: 'Could not save your choice. Sending is off in this window. Check access to local storage and try again.',
    linkFailed: 'Could not open the policy. Visit https://app.worta.ru/legal/index.html#privacy',
  },
  es: {
    journalDesktop: 'El registro permanece en este equipo. No guarda textos, nombres, contraseñas ni claves.',
    journalWeb: 'El registro se conserva en esta pestaña hasta que bloquees la clave o cierres sesión.',
    title: 'Informes breves de errores',
    off: 'El envío automático está desactivado.',
    on: 'El envío automático está activado.',
    review: 'Condiciones del envío',
    grant: 'Doy mi consentimiento y activo el envío',
    decline: 'No enviar',
    withdraw: 'Desactivar y retirar el consentimiento',
    consent: 'Autorizo voluntariamente al operador de worta, Roman Ruslanovich Kishochkin, a recibir y tratar automáticamente informes de nuevos fallos para detectar y corregir errores. Incluyen la versión, la plataforma y los códigos del módulo, la operación, la ubicación y el tipo de error. Se excluyen el registro completo, los textos y los datos de acceso.',
    handling: 'El servidor ve la dirección IP durante la conexión. En Rusia, el operador cuenta los fallos por día y guarda resúmenes hasta 30 días sin vincularlos a una cuenta. Tu elección se aplica a este perfil del dispositivo hasta que desactives el envío. Puedes retirar tu consentimiento aquí. Negarte no limita el uso de worta. Envía tus preguntas o la retirada del consentimiento a contact@worta.ru.',
    privacy: 'Política de protección de datos personales',
    failed: 'No se pudo guardar tu elección. Se desactivó el envío en esta ventana. Comprueba el acceso al almacenamiento local e inténtalo de nuevo.',
    linkFailed: 'No se pudo abrir la política. Visita https://app.worta.ru/legal/index.html#privacy',
  },
  de: {
    journalDesktop: 'Das Protokoll bleibt auf diesem Computer. Texte, Namen, Passwörter und Schlüssel werden darin nicht erfasst.',
    journalWeb: 'Das Protokoll bleibt im Speicher dieses Tabs, bis du den Schlüssel sperrst oder dich abmeldest.',
    title: 'Kurze Fehlerberichte',
    off: 'Der automatische Versand ist deaktiviert.',
    on: 'Der automatische Versand ist aktiviert.',
    review: 'Bedingungen für den Versand',
    grant: 'Einwilligen und Versand aktivieren',
    decline: 'Nicht senden',
    withdraw: 'Deaktivieren und Einwilligung widerrufen',
    consent: 'Ich erlaube dem Betreiber von worta, Roman Ruslanowitsch Kischotschkin, freiwillig, Berichte über neue Störungen automatisch zu empfangen und zu verarbeiten, um Fehler zu finden und zu beheben. Die Berichte enthalten die App-Version, die Plattform und Codes für Modul, Vorgang, Fehlerstelle und Fehlerart. Das vollständige Protokoll, Texte und Zugangsdaten werden nicht übertragen.',
    handling: 'Beim Verbindungsaufbau sieht der Server die IP-Adresse. Der Betreiber zählt die Fehler pro Tag und speichert die Zusammenfassungen bis zu 30 Tage in Russland ohne Kontobezug. Deine Wahl gilt für dieses Geräteprofil bis zur Deaktivierung. Du kannst hier jederzeit widerrufen. Eine Ablehnung schränkt worta nicht ein. Fragen und Widerrufe kannst du an contact@worta.ru senden.',
    privacy: 'Datenschutzerklärung',
    failed: 'Die Auswahl konnte nicht gespeichert werden. Der Versand ist in diesem Fenster deaktiviert. Prüfe den lokalen Speicher und versuche es erneut.',
    linkFailed: 'Die Datenschutzerklärung konnte nicht geöffnet werden. Besuche https://app.worta.ru/legal/index.html#privacy',
  },
  fr: {
    journalDesktop: 'Le journal reste sur cet ordinateur. Il ne contient ni textes, ni noms, ni mots de passe, ni clés.',
    journalWeb: 'Le journal reste en mémoire dans cet onglet jusqu’au verrouillage de la clé ou à la déconnexion.',
    title: 'Rapports d’erreur succincts',
    off: 'L’envoi automatique est désactivé.',
    on: 'L’envoi automatique est activé.',
    review: 'Conditions d’envoi',
    grant: 'Je consens et j’active l’envoi',
    decline: 'Ne pas envoyer',
    withdraw: 'Désactiver et retirer mon consentement',
    consent: 'J’autorise librement Roman Rouslanovitch Kichotchkine, opérateur de worta, à recevoir et traiter automatiquement les rapports des nouveaux incidents afin de détecter et corriger les erreurs. Les rapports indiquent la version, la plateforme et les codes du module, de l’opération, de l’emplacement et du type d’erreur. Le journal complet, les textes et les identifiants de connexion sont exclus.',
    handling: 'Le serveur voit l’adresse IP lors de la connexion. En Russie, l’opérateur compte les erreurs par jour et conserve les synthèses pendant 30 jours au maximum sans les associer à un compte. Ce choix vaut pour ce profil sur cet appareil jusqu’à sa désactivation. Vous pouvez retirer votre consentement ici. Le refus ne limite pas worta. Envoyez vos questions ou votre demande de retrait à contact@worta.ru.',
    privacy: 'Politique de confidentialité',
    failed: 'Impossible d’enregistrer votre choix. L’envoi est désactivé dans cette fenêtre. Vérifiez le stockage local et réessayez.',
    linkFailed: 'Impossible d’ouvrir la politique. Consultez https://app.worta.ru/legal/index.html#privacy',
  },
  pt_BR: {
    journalDesktop: 'O registro permanece neste computador. Ele não inclui textos, nomes, senhas ou chaves.',
    journalWeb: 'O registro fica na memória desta aba até você bloquear a chave ou sair.',
    title: 'Relatórios breves de erros',
    off: 'O envio automático está desativado.',
    on: 'O envio automático está ativado.',
    review: 'Condições de envio',
    grant: 'Concordo e ativo o envio',
    decline: 'Não enviar',
    withdraw: 'Desativar e retirar o consentimento',
    consent: 'Autorizo voluntariamente o operador do worta, Roman Ruslanovich Kishochkin, a receber e processar automaticamente relatórios de novas falhas para identificar e corrigir erros. Os relatórios incluem versão, plataforma e códigos do módulo, da operação, do local e do tipo de erro. O registro completo, os textos e os dados de acesso ficam de fora.',
    handling: 'O servidor vê o endereço IP durante a conexão. Na Rússia, o operador conta as falhas por dia e armazena resumos por até 30 dias sem vinculá-los a uma conta. A escolha vale para este perfil no dispositivo até a desativação. Você pode retirar o consentimento aqui. Recusar não limita o uso do worta. Envie perguntas ou pedidos de retirada para contact@worta.ru.',
    privacy: 'Política de privacidade',
    failed: 'Não foi possível salvar sua escolha. O envio está desativado nesta janela. Verifique o acesso ao armazenamento local e tente de novo.',
    linkFailed: 'Não foi possível abrir a política. Acesse https://app.worta.ru/legal/index.html#privacy',
  },
}
