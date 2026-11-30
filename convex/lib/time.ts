/** A time of day in Ghana, e.g. "10:51". */
export function formatTime(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Accra', hour: '2-digit', minute: '2-digit' }).format(ms)
}
