/** Collapses whitespace and control characters, and cuts at `limit` without splitting an emoji. */
export function toOneLine(text: string, limit: number): string {
  const letters = Array.from(text.replace(/[\s\p{Cc}]+/gu, ' ').trim())
  if (letters.length <= limit) return letters.join('')
  letters.length = limit - 1
  return `${letters.join('')}…`
}
