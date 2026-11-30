/**
 * A name typed in a chat, written properly: "esi" → "Esi", "AMA SERWAA" → "Ama Serwaa".
 * Names that already mix cases ("McAddo", "Adwoa") are left as written.
 */
export function nameCase(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ')
  if (trimmed !== trimmed.toLowerCase() && trimmed !== trimmed.toUpperCase()) return trimmed
  return trimmed.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase())
}
