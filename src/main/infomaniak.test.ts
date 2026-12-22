import { describe, expect, it, vi } from 'vitest'

vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./views', () => ({ partitionOf: () => ({ fetch: (url: string) => fetchMock(url) }) }))

import { fetchInfomaniakInbox, fetchInfomaniakText, fetchMailbox, findInbox, maskPath, parseMessages } from './infomaniak'

const ok = (data: unknown) => new Response(JSON.stringify({ result: 'success', data }))
let fetchMock: (url: string) => Response

const message = { uid: '12@abc', subject: 'Preventivo', from: [{ name: 'Anna', email: 'anna@studio.it' }], date: '2026-12-22T10:00:00+0100', preview: 'Ciao' }

describe('posta Infomaniak', () => {
  it('trova la Posta in arrivo anche se è dentro un\'altra cartella', () => {
    expect(findInbox([{ id: '1', role: 'SENT' }, { id: '2', role: null, children: [{ id: '3', role: 'INBOX' }] }])?.id).toBe('3')
    expect(findInbox([{ id: '1' }])).toBeNull()
  })

  it('trasforma le email non lette nel formato delle notifiche', () => {
    expect(parseMessages([{ messages: [message] }])).toEqual([
      { id: '12@abc', subject: 'Preventivo', author: 'Anna', summary: 'Ciao', link: '', time: Date.parse('2026-12-22T09:00:00Z') }
    ])
  })

  it('regge campi mancanti: senza oggetto, mittente senza nome, email senza id', () => {
    const [mail, ...rest] = parseMessages([{ messages: [{ uid: '1@a', subject: null, from: [{ name: '', email: 'x@y.it' }] }] }, { messages: [{}] }])
    expect(mail).toMatchObject({ subject: '(senza oggetto)', author: 'x@y.it', time: 0 })
    expect(rest).toEqual([])
  })

  it('usa la casella principale e legge non letti ed email', async () => {
    const urls: string[] = []
    fetchMock = (url) => {
      urls.push(url)
      if (url.endsWith('/mailbox')) return ok([{ uuid: 'u1', email: 'altra@studio.it' }, { uuid: 'u2', email: 'valerio@studio.it', is_primary: true }])
      if (url.endsWith('/folder')) return ok([{ id: 'abc', role: 'INBOX', unread_count: 4 }])
      if (url.includes('/message?')) return ok({ threads: [{ messages: [message] }] })
      return ok({ body: { value: '<p>Codice <b>482913</b></p>' } })
    }
    const inbox = await fetchInfomaniakInbox('a')
    expect(inbox?.count).toBe(4)
    expect(inbox?.entries[0].id).toBe('12@abc')
    expect(urls[1]).toContain('/mail/u2/folder')
    expect(await fetchInfomaniakText('a', '12@abc')).toContain('482913')
    expect(urls.at(-1)).toContain('/mail/u2/folder/abc/message/12?')
  })

  it('nel registro non finiscono parametri né identificativi', () => {
    expect(maskPath('https://mail.infomaniak.com/api/mail/ab12-c3/folder?q=segreto')).toBe('mail.infomaniak.com/api/mail/xx99-x9/folder')
    expect(maskPath('https://ksuite.infomaniak.com/mail/valerio@studio.it')).toBe('ksuite.infomaniak.com/mail/xxxxxxx@xxxxxx.xx')
  })

  it('senza accesso (401 o pagina HTML) restituisce null', async () => {
    fetchMock = () => new Response('no', { status: 401 })
    expect(await fetchMailbox('b')).toBeNull()
    fetchMock = () => new Response('<html></html>')
    expect(await fetchInfomaniakInbox('b')).toBeNull()
  })
})
