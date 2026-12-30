import type { SupportedLanguage } from '@/types/api'

interface ConsentCopy {
  journalDesktop: string
  journalWeb: string
  title: string
  optional: string
  label: string
  off: string
  on: string
  review: string
  grant: string
  decline: string
  withdraw: string
  consent: string
  handling: string
  help: string
  failed: string
}

export const consentCopy: Record<SupportedLanguage, ConsentCopy> = {
  ru: {
    journalDesktop: 'Журнал остаётся на компьютере. Тексты, названия, пароли и ключи в него не записываются.',
    journalWeb: 'Журнал хранится в памяти вкладки до блокировки ключа или выхода.',
    title: 'Краткие отчёты об ошибках',
    optional: 'По желанию',
    label: 'Разрешаю автоматически отправлять отчёты об ошибках без привязки к аккаунту',
    off: 'Автоматическая отправка выключена.',
    on: 'Автоматическая отправка включена.',
    review: 'Условия отправки',
    grant: 'Даю согласие и включаю отправку',
    decline: 'Не отправлять',
    withdraw: 'Отключить и отозвать согласие',
    consent: 'Я добровольно разрешаю оператору worta Кишочкину Роману Руслановичу автоматически получать и обрабатывать отчёты о новых сбоях для поиска и исправления ошибок. В отчёт входят только версия приложения, платформа и четыре кода, обозначающих модуль, операцию, место сбоя в программе и тип ошибки. В нём нет журнала, текстов, путей к файлам, данных входа, идентификаторов и точного времени события.',
    handling: 'При соединении сервер видит IP-адрес. Служба диагностики не записывает его в журналы. В России оператор подсчитывает сбои по дням и хранит сводки до 30 дней без привязки к аккаунту. Отметка о согласии, редакция, язык, дата и время подтверждения хранятся только в этом профиле до отзыва. Отозвать согласие можно в разделе «Настройки» → «Диагностика». Отказ не ограничивает доступ к приложению и облаку. Для вопросов и отзыва согласия обращайтесь на contact@worta.ru.',
    help: 'Отправка кратких отчётов выключена по умолчанию. Чтобы её включить, отметьте отдельный пункт под соглашением, прочитайте условия и нажмите «Даю согласие и включаю отправку». Можно сделать это и в разделе «Настройки» → «Диагностика» через «Условия отправки». Чтобы прекратить отправку в этом профиле, нажмите «Отключить и отозвать согласие». Программа хранит отчёт о новом сбое в памяти и планирует отправку с задержкой в 10–30 секунд. При отзыве ожидающие отчёты удаляются. Сам журнал можно передать вручную. В веб-версии сделайте это до перезагрузки вкладки.',
    failed: 'Не удалось сохранить выбор. Отправка в этом окне выключена. Проверьте доступ к локальному хранилищу и повторите попытку.',
  },
  en: {
    journalDesktop: 'The log stays on this computer. It does not record texts, names, passwords or keys.',
    journalWeb: 'The log stays in this tab’s memory until you lock the key or sign out.',
    title: 'Brief error reports',
    optional: 'Optional',
    label: 'I agree to send automatic error reports without linking them to my account',
    off: 'Automatic reporting is off.',
    on: 'Automatic reporting is on.',
    review: 'Reporting terms',
    grant: 'I consent and enable reporting',
    decline: 'Don’t send',
    withdraw: 'Turn off and withdraw consent',
    consent: 'I voluntarily allow Roman Ruslanovich Kishochkin, the operator of worta, to automatically receive and process reports of new failures to find and fix bugs. Reports contain only the app version, platform and four codes for the module, operation, error location in the app and error type. They exclude logs, writing, file paths, sign-in details, identifiers and exact event times.',
    handling: 'The server sees your IP address when you connect. The reporting service does not log it. In Russia, the operator counts failures by day and keeps summaries for up to 30 days without linking them to an account. Your consent, the revision, language, date and time of confirmation are saved only in this profile until you withdraw consent. You can withdraw consent in Settings → Diagnostics. Declining does not limit access to the app or cloud. Send questions or consent withdrawals to contact@worta.ru.',
    help: 'Brief error reports are off by default. To enable them, select the separate option below the agreement, read the terms and select “I consent and enable reporting”. You can also select Reporting terms in Settings → Diagnostics. To stop reporting in this profile, select Turn off and withdraw consent. The app holds new reports in memory and schedules them for delivery after a delay of 10–30 seconds. Withdrawing consent discards pending reports. You can share the log manually. On the web, do this before reloading the tab.',
    failed: 'Could not save your choice. Sending is off in this window. Check access to local storage and try again.',
  },
  es: {
    journalDesktop: 'El registro permanece en este equipo. No guarda textos, nombres, contraseñas ni claves.',
    journalWeb: 'El registro se conserva en esta pestaña hasta que bloquees la clave o cierres sesión.',
    title: 'Informes breves de errores',
    optional: 'Opcional',
    label: 'Acepto enviar informes de errores automáticamente sin vincularlos a mi cuenta',
    off: 'El envío automático está desactivado.',
    on: 'El envío automático está activado.',
    review: 'Condiciones del envío',
    grant: 'Doy mi consentimiento y activo el envío',
    decline: 'No enviar',
    withdraw: 'Desactivar y retirar el consentimiento',
    consent: 'Autorizo voluntariamente al operador de worta, Roman Ruslanovich Kishochkin, a recibir y tratar automáticamente informes de nuevos fallos para detectar y corregir errores. Solo incluyen la versión de la aplicación, la plataforma y cuatro códigos que indican el módulo, la operación, la ubicación del fallo en la aplicación y el tipo de error. Se excluyen los registros, textos, rutas de archivos, datos de acceso, identificadores y la hora exacta del fallo.',
    handling: 'El servidor ve la dirección IP al establecer la conexión. El servicio de diagnóstico no la guarda en sus registros. En Rusia, el operador cuenta los fallos por día y guarda resúmenes hasta 30 días sin vincularlos a una cuenta. Tu consentimiento, la versión, el idioma, la fecha y la hora de confirmación solo se guardan en este perfil hasta que retires el consentimiento. Puedes retirarlo en Configuración → Diagnóstico. Negarte no limita el acceso a la aplicación ni a la nube. Envía tus preguntas o tu solicitud de retirada a contact@worta.ru.',
    help: 'El envío de informes breves está desactivado de forma predeterminada. Para activarlo, marca la opción debajo del acuerdo, lee las condiciones y pulsa «Doy mi consentimiento y activo el envío». También puedes seleccionar «Condiciones del envío» en Configuración → Diagnóstico. Para dejar de enviar informes desde este perfil, elige «Desactivar y retirar el consentimiento». La aplicación guarda los informes de nuevos fallos en memoria y programa el envío con un retraso de 10 a 30 segundos. Al retirar tu consentimiento se descartan los informes pendientes. Puedes compartir el registro manualmente. En la web, hazlo antes de recargar la pestaña.',
    failed: 'No se pudo guardar tu elección. Se desactivó el envío en esta ventana. Comprueba el acceso al almacenamiento local e inténtalo de nuevo.',
  },
  de: {
    journalDesktop: 'Das Protokoll bleibt auf diesem Computer. Texte, Namen, Passwörter und Schlüssel werden darin nicht erfasst.',
    journalWeb: 'Das Protokoll bleibt im Speicher dieses Tabs, bis du den Schlüssel sperrst oder dich abmeldest.',
    title: 'Kurze Fehlerberichte',
    optional: 'Freiwillig',
    label: 'Ich stimme dem automatischen Versand von Fehlerberichten ohne Verknüpfung mit meinem Konto zu',
    off: 'Der automatische Versand ist deaktiviert.',
    on: 'Der automatische Versand ist aktiviert.',
    review: 'Bedingungen für den Versand',
    grant: 'Einwilligen und Versand aktivieren',
    decline: 'Nicht senden',
    withdraw: 'Deaktivieren und Einwilligung widerrufen',
    consent: 'Ich erlaube dem Betreiber von worta, Roman Ruslanowitsch Kischotschkin, freiwillig, Berichte über neue Störungen automatisch zu empfangen und zu verarbeiten, um Fehler zu finden und zu beheben. Die Berichte enthalten nur die App-Version, die Plattform und vier Codes für Modul, Vorgang, Fehlerstelle in der App und Fehlerart. Protokolle, Texte, Dateipfade, Zugangsdaten, Kennungen und die genaue Uhrzeit des Fehlers sind ausgeschlossen.',
    handling: 'Beim Verbindungsaufbau sieht der Server die IP-Adresse. Der Diagnosedienst protokolliert sie nicht. Der Betreiber zählt die Fehler pro Tag und speichert die Zusammenfassungen bis zu 30 Tage in Russland ohne Kontobezug. Deine Einwilligung, Fassung, Sprache, Datum und Uhrzeit der Bestätigung werden bis zum Widerruf nur in diesem Profil gespeichert. Du kannst sie unter Einstellungen → Diagnose widerrufen. Eine Ablehnung schränkt den Zugang zur App und zur Cloud nicht ein. Fragen und Widerrufe kannst du an contact@worta.ru senden.',
    help: 'Der Versand kurzer Fehlerberichte ist standardmäßig deaktiviert. Zum Aktivieren markiere die separate Option unter der Vereinbarung, lies die Bedingungen und wähle „Einwilligen und Versand aktivieren“. Du kannst auch „Bedingungen für den Versand“ unter Einstellungen → Diagnose wählen. Um den Versand in diesem Profil zu beenden, wähle „Deaktivieren und Einwilligung widerrufen“. Die App hält neue Berichte im Arbeitsspeicher und plant den Versand mit 10 bis 30 Sekunden Verzögerung. Beim Widerruf werden ausstehende Berichte verworfen. Das Protokoll kannst du manuell teilen. Tu dies im Web vor dem Neuladen des Tabs.',
    failed: 'Die Auswahl konnte nicht gespeichert werden. Der Versand ist in diesem Fenster deaktiviert. Prüfe den lokalen Speicher und versuche es erneut.',
  },
  fr: {
    journalDesktop: 'Le journal reste sur cet ordinateur. Il ne contient ni textes, ni noms, ni mots de passe, ni clés.',
    journalWeb: 'Le journal reste en mémoire dans cet onglet jusqu’au verrouillage de la clé ou à la déconnexion.',
    title: 'Rapports d’erreur succincts',
    optional: 'Facultatif',
    label: 'J’accepte l’envoi automatique de rapports d’erreur sans lien avec mon compte',
    off: 'L’envoi automatique est désactivé.',
    on: 'L’envoi automatique est activé.',
    review: 'Conditions d’envoi',
    grant: 'Je consens et j’active l’envoi',
    decline: 'Ne pas envoyer',
    withdraw: 'Désactiver et retirer mon consentement',
    consent: 'J’autorise librement Roman Rouslanovitch Kichotchkine, opérateur de worta, à recevoir et traiter automatiquement les rapports des nouveaux incidents afin de détecter et de corriger les erreurs. Chaque rapport contient uniquement la version de l’application, la plateforme et quatre codes indiquant le module, l’opération, l’emplacement de l’erreur dans l’application et son type. Les journaux, textes, chemins de fichiers, données de connexion, identifiants et l’heure exacte de l’incident sont exclus.',
    handling: 'Le serveur voit l’adresse IP lors de la connexion. Le service de diagnostic ne la consigne pas dans ses journaux. En Russie, l’opérateur compte les erreurs par jour et conserve les synthèses pendant 30 jours au maximum sans les associer à un compte. Le consentement, la version, la langue, la date et l’heure de confirmation restent dans ce profil uniquement, jusqu’au retrait du consentement. Vous pouvez le retirer dans Paramètres → Diagnostic. Un refus ne limite pas l’accès à l’application ni au cloud. Envoyez vos questions ou votre demande de retrait à contact@worta.ru.',
    help: 'L’envoi de brefs rapports est désactivé par défaut. Pour l’activer, cochez l’option distincte sous le contrat, lisez les conditions et sélectionnez « Je consens et j’active l’envoi ». Vous pouvez aussi sélectionner « Conditions d’envoi » dans Paramètres → Diagnostic. Pour arrêter l’envoi dans ce profil, choisissez « Désactiver et retirer mon consentement ». L’application garde les nouveaux rapports en mémoire et programme leur envoi après un délai de 10 à 30 secondes. Le retrait du consentement supprime les rapports en attente. Vous pouvez partager le journal manuellement. Sur le Web, faites-le avant de recharger l’onglet.',
    failed: 'Impossible d’enregistrer votre choix. L’envoi est désactivé dans cette fenêtre. Vérifiez le stockage local et réessayez.',
  },
  pt_BR: {
    journalDesktop: 'O registro permanece neste computador. Ele não inclui textos, nomes, senhas ou chaves.',
    journalWeb: 'O registro fica na memória desta aba até você bloquear a chave ou sair.',
    title: 'Relatórios breves de erros',
    optional: 'Opcional',
    label: 'Concordo com o envio automático de relatórios de erros sem vínculo com minha conta',
    off: 'O envio automático está desativado.',
    on: 'O envio automático está ativado.',
    review: 'Condições de envio',
    grant: 'Concordo e ativo o envio',
    decline: 'Não enviar',
    withdraw: 'Desativar e retirar o consentimento',
    consent: 'Autorizo voluntariamente o operador do worta, Roman Ruslanovich Kishochkin, a receber e processar automaticamente relatórios de novas falhas para identificar e corrigir erros. Eles incluem apenas a versão do aplicativo, a plataforma e quatro códigos que indicam o módulo, a operação, o local da falha no aplicativo e o tipo de erro. Registros, textos, caminhos de arquivos, dados de acesso, identificadores e a hora exata da falha ficam de fora.',
    handling: 'O servidor vê o endereço IP durante a conexão. O serviço de diagnóstico não o salva nos registros. Na Rússia, o operador conta as falhas por dia e armazena resumos por até 30 dias sem vinculá-los a uma conta. O consentimento, a versão, o idioma, a data e a hora da confirmação ficam salvos apenas neste perfil até a retirada do consentimento. Você pode retirar o consentimento em Configurações → Diagnóstico. A recusa não limita o acesso ao aplicativo nem à nuvem. Envie perguntas ou pedidos de retirada para contact@worta.ru.',
    help: 'O envio de relatórios breves vem desativado. Para ativá-lo, marque a opção separada abaixo do contrato, leia as condições e selecione “Concordo e ativo o envio”. Você também pode selecionar “Condições de envio” em Configurações → Diagnóstico. Para interromper o envio neste perfil, escolha “Desativar e retirar o consentimento”. O aplicativo mantém os novos relatórios na memória e programa o envio com um atraso de 10 a 30 segundos. Ao retirar seu consentimento, os relatórios pendentes são descartados. Você pode compartilhar o registro manualmente. Na web, faça isso antes de recarregar a aba.',
    failed: 'Não foi possível salvar sua escolha. O envio está desativado nesta janela. Verifique o acesso ao armazenamento local e tente de novo.',
  },
}
