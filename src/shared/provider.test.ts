import { describe, expect, it } from 'vitest'
import { infomaniakMailUrl } from './provider'

describe('indirizzo della posta Infomaniak', () => {
  const url = 'https://ksuite.infomaniak.com/123456/mail'
  it('riconosce indirizzo intero, senza https, di una singola email e solo id', () => {
    for (const text of [url, ' ksuite.infomaniak.com/123456/mail ', `${url}/abc/1@2?x=1`, '123456']) expect(infomaniakMailUrl(text)).toBe(url)
  })
  it('rifiuta altro: senza id, altri strumenti, altri siti', () => {
    for (const text of ['', 'https://ksuite.infomaniak.com/mail', 'https://ksuite.infomaniak.com/:id/mail', 'https://ksuite.infomaniak.com/123456/kdrive', 'https://manager.infomaniak.com/123456/mail', 'https://ksuite.infomaniak.com.evil.it/123456/mail'])
      expect(infomaniakMailUrl(text)).toBeNull()
  })
})
