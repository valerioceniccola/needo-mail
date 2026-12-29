/** Servizio di posta di un account. */
export type Provider = 'gmail' | 'infomaniak'

export const PROVIDER_NAMES: Record<Provider, string> = { gmail: 'Gmail', infomaniak: 'Infomaniak' }

/**
 * Indirizzo della posta kSuite, con l'id del kSuite: https://ksuite.infomaniak.com/<id>/mail.
 * Accetta un indirizzo qualsiasi dentro quella posta (anche senza https) o il solo id numerico; null se non lo è.
 */
export function infomaniakMailUrl(text: string): string | null {
  const id = /^(?:https:\/\/)?ksuite\.infomaniak\.com\/([\w-]+)\/mail(?:[/?#]|$)/i.exec(text.trim())?.[1] ?? /^\d+$/.exec(text.trim())?.[0]
  return id ? `https://ksuite.infomaniak.com/${id}/mail` : null
}
