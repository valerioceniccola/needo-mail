import type { WebContents } from 'electron'
import { htmlToText } from '@shared/otp'
import { log } from './log'
import type { Inbox, MailEntry } from './unread'
import { partitionOf } from './views'

/*
  Posta in arrivo di Infomaniak (kSuite): non letti ed email nuove, l'equivalente del feed Atom di Gmail.
  Si usano le stesse API della loro app di posta (mail.infomaniak.com/api, vedi github.com/Infomaniak/ios-mail
  e mcp-server-mail), con i cookie dell'accesso fatto nella webmail. Sono solo letture: niente viene modificato.
*/

const API = 'https://mail.infomaniak.com/api'

/** Casella principale dell'accesso e la sua cartella Posta in arrivo. */
type Mailbox = { uuid: string; email: string }
type Folder = { id: string; role?: string | null; unread_count?: number; children?: Folder[] }
type Message = {
  uid?: string
  subject?: string | null
  from?: { name?: string; email?: string }[] | null
  date?: string
  preview?: string | null
  messages?: Message[]
}

// la casella non cambia finché dura l'accesso: si chiede una volta sola per avvio
const mailboxes = new Map<string, Mailbox>()

/** Dati della risposta, oppure null (non collegato, errore). */
async function get<T>(accountId: string, path: string, quiet: boolean): Promise<T | null> {
  // nel registro solo il tipo di richiesta, senza gli identificativi della casella
  const name = maskPath(API + path)
  try {
    const res = await partitionOf(accountId).fetch(API + path, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(20_000)
    })
    if (!res.ok) {
      if (!quiet) log(`infomaniak ${accountId}: ${name} risposta ${res.status}`)
      return null
    }
    const body = (await res.json()) as { result?: string; data?: T }
    if (body.result === 'success' && body.data) return body.data
    if (!quiet) log(`infomaniak ${accountId}: ${name} risultato ${body.result}`)
    return null
  } catch (err) {
    // anche la pagina di accesso al posto dei dati finisce qui (non è JSON)
    if (!quiet) log(`infomaniak ${accountId}: ${name} errore ${(err as Error).name}`)
    return null
  }
}

/** La casella dell'accesso (quella principale, se sono più di una); null se l'accesso non c'è ancora. */
export async function fetchMailbox(accountId: string, quiet = false): Promise<Mailbox | null> {
  const known = mailboxes.get(accountId)
  if (known) return known
  const list = await get<(Mailbox & { is_primary?: boolean })[]>(accountId, '/mailbox', quiet)
  const box = list?.find((m) => m.is_primary) ?? list?.[0]
  if (!box?.uuid || !box.email) return null
  mailboxes.set(accountId, box)
  return box
}

/** Non letti e ultime email non lette, oppure null se Infomaniak non risponde. */
export async function fetchInfomaniakInbox(accountId: string, quiet = false): Promise<Inbox | null> {
  const box = await fetchMailbox(accountId, quiet)
  if (!box) return null
  const inbox = findInbox((await get<Folder[]>(accountId, `/mail/${box.uuid}/folder`, quiet)) ?? [])
  if (!inbox) {
    // accesso scaduto o fatto con un altro utente: la casella si richiede da capo
    mailboxes.delete(accountId)
    return null
  }
  const count = inbox.unread_count ?? 0
  const list = await get<{ threads?: Message[] }>(accountId, `/mail/${box.uuid}/folder/${inbox.id}/message?offset=0&thread=off&severywhere=0&limit=20&filters=unseen`, quiet)
  return list ? { count, entries: parseMessages(list.threads ?? []) } : null
}

export function findInbox(folders: Folder[]): Folder | null {
  for (const f of folders) {
    if (f.role?.toUpperCase() === 'INBOX') return f
    const child = findInbox(f.children ?? [])
    if (child) return child
  }
  return null
}

/** Con thread=off ogni "conversazione" contiene una sola email. */
export function parseMessages(threads: Message[]): MailEntry[] {
  return threads
    .map((thread) => {
      const mail = thread.messages?.[0] ?? thread
      const from = (mail.from ?? thread.from)?.[0]
      return {
        id: mail.uid ?? '',
        subject: mail.subject || thread.subject || '(senza oggetto)',
        author: from?.name || from?.email || '',
        summary: mail.preview ?? '',
        // indirizzo della singola email nella webmail non ancora noto: il clic sulla notifica apre la casella
        link: '',
        time: Date.parse(mail.date ?? thread.date ?? '') || 0
      }
    })
    .filter((e) => e.id)
}

/** Testo completo di una email, per i codici che non stanno nell'anteprima. L'id è "numero@cartella". */
export async function fetchInfomaniakText(accountId: string, mailId: string): Promise<string | null> {
  const box = mailboxes.get(accountId)
  const [uid, folder] = mailId.split('@')
  if (!box || !uid || !folder) return null
  const mail = await get<{ body?: { value?: string } }>(accountId, `/mail/${box.uuid}/folder/${folder}/message/${uid}?prefered_format=html`, true)
  return mail?.body?.value ? htmlToText(mail.body.value) : null
}

/** Indirizzo senza dati della casella: nei pezzi con un numero restano solo la forma (9 = cifra, x = lettera). */
export function maskPath(url: string): string {
  const { host, pathname } = new URL(url)
  const path = pathname
    .split('/')
    .map((part) => (/\d/.test(part) || part.includes('@') ? part.replace(/[a-z]/gi, 'x').replace(/\d/g, '9') : part))
    .join('/')
  return host + path
}

/**
 * Finché Infomaniak è in prova: scrive nel registro quali indirizzi usa la webmail (una volta ciascuno, senza parametri
 * né identificativi), per sapere come si apre una singola email e quali API rispondono con i cookie.
 */
export function traceWebmail(wc: WebContents) {
  const seen = new Set<string>()
  const once = (line: string) => {
    if (seen.has(line)) return
    seen.add(line)
    log(`webmail ${line}`)
  }
  wc.session.webRequest.onCompleted({ urls: ['https://*.infomaniak.com/*'] }, (d) => {
    if (d.resourceType === 'xhr') once(`${d.method} ${maskPath(d.url)} ${d.statusCode}`)
  })
  wc.on('did-navigate', (_e, url) => once(`pagina ${maskPath(url)}`))
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => isMainFrame && once(`pagina ${maskPath(url)}`))
}

export function forgetMailbox(accountId: string) {
  mailboxes.delete(accountId)
}
