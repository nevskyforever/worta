export function shortcutKey(event: KeyboardEvent): string {
  if (event.isComposing || event.getModifierState('AltGraph')) return ''
  // Preserve Latin shortcuts on AZERTY/QWERTZ and use the physical key
  // when a Russian layout supplies a Cyrillic character.
  return /^[а-яё]$/iu.test(event.key) && /^Key[A-Z]$/.test(event.code)
    ? event.code.slice(3).toLowerCase() : event.key.toLowerCase()
}
