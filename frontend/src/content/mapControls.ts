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

const panelHelp: Record<SupportedLanguage, string> = {
  ru: 'Выберите узел. На плавающей панели внизу карты можно изменить текст, добавить дочерний, соседний или родительский узел и удалить ветвь. Галочка завершает ввод, а стрелки «Назад» и «Вперёд» отменяют и возвращают изменения.',
  en: 'Select a node. Use the floating bar at the bottom of the map to edit the text, add a child, sibling or parent, or delete a branch. The check mark finishes editing. Use the arrows to undo or redo a change.',
  es: 'Selecciona un nodo. En la barra flotante al pie del mapa puedes editar el texto, añadir un nodo hijo, hermano o padre y eliminar una rama. La marca de verificación finaliza la edición. Las flechas deshacen y rehacen los cambios.',
  de: 'Wähle einen Knoten aus. In der schwebenden Leiste unten auf der Karte kannst du den Text bearbeiten, einen unter-, gleich- oder übergeordneten Knoten hinzufügen oder einen Zweig löschen. Das Häkchen beendet die Eingabe. Mit den Pfeilen kannst du Änderungen rückgängig machen und wiederholen.',
  fr: 'Sélectionnez un nœud. La barre flottante en bas de la carte permet de modifier le texte, d’ajouter un nœud enfant, voisin ou parent et de supprimer une branche. La coche termine la saisie. Les flèches permettent d’annuler ou de rétablir les modifications.',
  pt_BR: 'Selecione um nó. Na barra flutuante na parte inferior do mapa, você pode editar o texto, adicionar um nó filho, irmão ou pai e excluir um ramo. A marca de seleção conclui a edição. Use as setas para desfazer ou refazer alterações.',
}

const phoneHelp: Record<SupportedLanguage, string> = {
  ru: 'На телефоне при вводе панель находится над клавиатурой. Статус сохранения виден вверху.',
  en: 'On a phone, the bar sits above the keyboard while you type. The save status appears at the top.',
  es: 'En el móvil, la barra aparece sobre el teclado al escribir. El estado de guardado aparece arriba.',
  de: 'Auf dem Smartphone liegt die Leiste beim Tippen über der Tastatur. Oben siehst du den Speicherstatus.',
  fr: 'Sur mobile, la barre apparaît au-dessus du clavier pendant la saisie. L’état de l’enregistrement apparaît en haut.',
  pt_BR: 'No celular, a barra fica acima do teclado durante a digitação. O status do salvamento aparece no topo.',
}

export function withMapHelp(sections: HelpSection[], language: SupportedLanguage, web: boolean): HelpSection[] {
  const hint = panelHelp[language] + (web ? ' ' + phoneHelp[language] : '')
  return sections.map(section => ({
    ...section,
    content: section.key === 'mind_maps'
      ? section.content.replace('</h2>', `</h2><p>${hint}</p>`)
      : section.content,
    children: withMapHelp(section.children, language, web),
  }))
}
