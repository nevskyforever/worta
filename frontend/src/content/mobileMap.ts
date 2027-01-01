import type { SupportedLanguage } from '@/types/api'
import type { HelpSection } from '@/types/content'
import type { NodeAction } from '@/components/notes/mindMapBridge'

export const nodeLabels: Record<SupportedLanguage, Record<NodeAction, string>> = {
  ru: { edit: 'Текст', done: 'Готово', child: 'Дочерний', sibling: 'Рядом', parent: 'Родитель', undo: 'Назад', redo: 'Вперёд', remove: 'Удалить' },
  en: { edit: 'Edit', done: 'Done', child: 'Child', sibling: 'Sibling', parent: 'Parent', undo: 'Undo', redo: 'Redo', remove: 'Delete' },
  es: { edit: 'Editar', done: 'Listo', child: 'Hijo', sibling: 'Hermano', parent: 'Padre', undo: 'Deshacer', redo: 'Rehacer', remove: 'Borrar' },
  de: { edit: 'Text', done: 'Fertig', child: 'Kind', sibling: 'Daneben', parent: 'Eltern', undo: 'Zurück', redo: 'Wieder', remove: 'Löschen' },
  fr: { edit: 'Texte', done: 'Fini', child: 'Enfant', sibling: 'Voisin', parent: 'Parent', undo: 'Annuler', redo: 'Rétablir', remove: 'Suppr.' },
  pt_BR: { edit: 'Editar', done: 'Pronto', child: 'Filho', sibling: 'Irmão', parent: 'Pai', undo: 'Desfazer', redo: 'Refazer', remove: 'Excluir' },
}

const mobileMapHelp: Record<SupportedLanguage, string> = {
  ru: 'На телефоне коснитесь узла. На нижней панели можно изменить его текст, добавить дочерний, соседний или родительский узел, удалить ветвь или отменить действие. При вводе панель находится над клавиатурой. Нажмите галочку, чтобы завершить ввод. Статус сохранения виден вверху.',
  en: 'On your phone, tap a node. Use the bottom bar to edit its text, add a child, sibling or parent, delete a branch or undo an action. While typing, the bar sits above the keyboard. Tap the check mark to finish. The save status appears at the top.',
  es: 'En el móvil, toca un nodo. En la barra inferior puedes editar el texto, añadir un nodo hijo, hermano o padre, eliminar una rama o deshacer una acción. Al escribir, la barra aparece sobre el teclado. Toca la marca de verificación para terminar. El estado de guardado aparece arriba.',
  de: 'Tippe auf dem Smartphone auf einen Knoten. Unten kannst du den Text bearbeiten, einen unter-, gleich- oder übergeordneten Knoten hinzufügen, einen Zweig löschen oder eine Aktion rückgängig machen. Beim Tippen liegt die Leiste über der Tastatur. Tippe zum Abschluss auf das Häkchen. Oben siehst du den Speicherstatus.',
  fr: 'Sur mobile, touchez un nœud. La barre du bas permet de modifier le texte, d’ajouter un nœud enfant, voisin ou parent, de supprimer une branche ou d’annuler une action. Pendant la saisie, elle apparaît au-dessus du clavier. Touchez la coche pour terminer. L’état de l’enregistrement apparaît en haut.',
  pt_BR: 'No celular, toque em um nó. Na barra inferior, edite o texto, adicione um nó filho, irmão ou pai, exclua um ramo ou desfaça uma ação. Durante a digitação, a barra fica acima do teclado. Toque na marca de seleção para concluir. O status do salvamento aparece no topo.',
}

export function webHelp(sections: HelpSection[], language: SupportedLanguage): HelpSection[] {
  return sections.map(section => ({
    ...section,
    content: section.key === 'mind_maps'
      ? section.content.replace('</h2>', `</h2><p>${mobileMapHelp[language]}</p>`)
      : section.content,
    children: webHelp(section.children, language),
  }))
}
