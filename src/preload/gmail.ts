import { contextBridge } from 'electron'

/*
  Script iniettato in ogni vista Gmail.
  Le notifiche le crea il processo principale leggendo il feed della posta, così funzionano
  senza attivare nulla in Gmail e rispettano la pausa. Se in Gmail fossero attive anche le sue
  notifiche desktop arriverebbero doppie (e anche per gli account in pausa): le assorbiamo qui.
  executeInMainWorld gira nel contesto della pagina prima dei suoi script.
*/
contextBridge.executeInMainWorld({
  func: () => {
    class SilentNotification extends EventTarget {
      onclick: ((e: Event) => void) | null = null
      onclose: ((e: Event) => void) | null = null
      close() {}
      static get permission() {
        return 'granted'
      }
      static requestPermission(callback?: (p: string) => void) {
        callback?.('granted')
        return Promise.resolve('granted')
      }
    }
    Object.defineProperty(window, 'Notification', { value: SilentNotification, writable: true, configurable: true })
  }
})

/*
  Selettore di account di Gmail (in alto a destra): ogni account ha già la sua vista, quindi lo togliamo.
  Il CSS in views.ts copre gli account @gmail.com; negli account Workspace il pulsante sta in una "pillola"
  insieme al logo dell'azienda e ha un markup diverso. Qui lo cerchiamo in modo più robusto (link a
  SignOutOptions oppure etichetta con l'indirizzo email), risaliamo fino al contenitore che non include
  altri pulsanti (così sparisce anche il logo accanto) e lo nascondiamo.
  Dallo stesso pulsante prendiamo la foto profilo: il processo principale la legge da data-needo-avatar.
*/
if (location.hostname === 'mail.google.com') {
  const HIDDEN = 'data-needo-hidden'
  const INTERACTIVE = 'a, button, [role="button"], input, form'

  const findAccountButton = (): HTMLElement | null => {
    const bar = document.querySelector('#gb, header[role="banner"], header')
    if (!bar) return null
    const link = bar.querySelector<HTMLElement>('a[href*="accounts.google.com/SignOutOptions"]')
    if (link) return link
    for (const el of bar.querySelectorAll<HTMLElement>('a[aria-label], button[aria-label], [role="button"][aria-label]')) {
      if (el.getAttribute('aria-label')?.includes('@')) return el
    }
    return null
  }

  // risale finché il genitore non contiene altri elementi cliccabili (icone, ricerca, griglia delle app)
  const containerOf = (button: HTMLElement): HTMLElement => {
    let box = button
    for (let i = 0; i < 5; i++) {
      const parent = box.parentElement
      if (!parent || parent.matches('#gb, header, body')) break
      const others = [...parent.querySelectorAll(INTERACTIVE)].some((el) => el !== button && !button.contains(el))
      if (others) break
      box = parent
    }
    return box
  }

  const apply = () => {
    const button = findAccountButton()
    if (!button) return
    // nel pulsante possono esserci altre immagini (es. l'anello colorato di Google One): si prende solo
    // la foto vera, ospitata su googleusercontent (account @gmail.com) o lh3.google.com (Workspace)
    const img = [...button.querySelectorAll('img')].find((i) => /^https:\/\/[^/]*(googleusercontent\.com|lh\d\.google\.com)\//.test(i.src))
    if (img) document.documentElement.dataset.needoAvatar = img.src
    const box = containerOf(button)
    if (!box.hasAttribute(HIDDEN)) box.setAttribute(HIDDEN, '')
  }

  const start = () => {
    const style = document.createElement('style')
    style.textContent = `[${HIDDEN}] { display: none !important; }`
    document.head.append(style)
    apply()
    // Gmail ridisegna la barra quando vuole: si ricontrolla, al massimo ogni 150 ms
    let queued = false
    new MutationObserver(() => {
      if (queued) return
      queued = true
      // setTimeout e non requestAnimationFrame: nelle viste nascoste il disegno è fermo
      setTimeout(() => {
        queued = false
        apply()
      }, 150)
    }).observe(document.body, { childList: true, subtree: true })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
}

/*
  Risposta nuova nella conversazione aperta: Gmail non la aggiunge da solo ma mostra un avviso
  ("Nuovo messaggio in questa conversazione" / "New message in this conversation") con un link per
  caricarla. Qui lo clicchiamo noi appena compare, così il messaggio appare da solo.
  L'avviso si cerca per testo (italiano e inglese) e per ruolo, non per classe: le classi di Gmail
  cambiano spesso. Per non cliccare mai dentro un'email si scartano i corpi dei messaggi, le righe
  degli elenchi e i campi di scrittura, e si agisce solo dentro una conversazione (# con una barra).
*/
if (location.hostname === 'mail.google.com') {
  const NEW = /\b(nuov[oaie]|new)\b/i
  const MESSAGE = /(messagg|email|e-mail|\bmail\b|rispost|message|repl(y|ies))/i
  const CONVERSATION = /(conversazion|discussion|thread|conversation)/i
  const MAX_TEXT = 140
  const CLICKABLE = 'a, button, [role="button"], [role="link"], [tabindex]'
  // pulsanti dell'avviso da non premere: chiudono e basta
  const DISMISS = /^(chiudi|ignora|annulla|close|dismiss|cancel|undo|×|✕)$/i
  // dove non deve cercare: corpi delle email, elenchi, campi di testo, intestazioni
  // (e la finestra "Nuovo messaggio" della scrittura, che è un dialog)
  const SKIP =
    '.a3s, .ii, [contenteditable="true"], textarea, input, tr, [role="row"], [role="listitem"], [role="gridcell"], [role="dialog"], h1, h2, h3'
  // contenitori di avvisi: lì basta "nuovo messaggio", altrove serve anche "conversazione"
  const ANNOUNCED = '[role="alert"], [role="status"], [aria-live]'
  const clicked = new WeakSet<Element>()
  let lastClick = 0

  const inConversation = () => /#[^/]+\/./.test(location.hash)

  const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()

  const isNotice = (el: Element) => {
    const text = textOf(el)
    if (!text || text.length > MAX_TEXT || !NEW.test(text) || !MESSAGE.test(text)) return false
    return CONVERSATION.test(text) || !!el.closest(ANNOUNCED)
  }

  const visible = (el: Element) => {
    const r = (el as HTMLElement).getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }

  // il link dell'avviso: l'avviso stesso se è tutto cliccabile, altrimenti un link accanto al testo
  // (si allarga il riquadro finché il testo resta corto, così si prende anche un "Mostra" fratello)
  const linkIn = (notice: Element): HTMLElement | null => {
    const own = notice.closest<HTMLElement>(CLICKABLE)
    if (own && !own.closest(SKIP) && textOf(own).length <= MAX_TEXT) return own
    let box = notice
    while (box.parentElement && box.parentElement !== document.body && textOf(box.parentElement).length <= MAX_TEXT) box = box.parentElement
    const links = [...box.querySelectorAll<HTMLElement>(CLICKABLE)].filter(
      (el) => visible(el) && !el.closest(SKIP) && !DISMISS.test(textOf(el)) && !DISMISS.test(el.getAttribute('aria-label') ?? '')
    )
    return links[0] ?? null
  }

  const findNotice = (): HTMLElement | null => {
    // il nodo più piccolo che contiene tutto il testo dell'avviso: si parte dalle foglie di testo
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (NEW.test(n.nodeValue ?? '') || MESSAGE.test(n.nodeValue ?? '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP)
    })
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let el = node.parentElement
      // risale finché il testo non contiene entrambe le parole, restando corto
      while (el && el !== document.body && !isNotice(el) && textOf(el).length <= MAX_TEXT) el = el.parentElement
      if (!el || el === document.body || !isNotice(el)) continue
      if (el.closest(SKIP) || !visible(el)) continue
      return el
    }
    return null
  }

  const press = (el: HTMLElement) => {
    // Gmail spesso ascolta mousedown/mouseup e non solo click
    for (const type of ['mousedown', 'mouseup', 'click']) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }))
    }
  }

  const check = () => {
    if (!inConversation() || Date.now() - lastClick < 2000) return
    const notice = findNotice()
    if (!notice) return
    const link = linkIn(notice)
    if (!link) {
      console.info('[needo] avviso di messaggio nuovo senza link:', textOf(notice))
      lastClick = Date.now()
      return
    }
    if (clicked.has(link)) return
    clicked.add(link)
    lastClick = Date.now()
    console.info('[needo] carico il messaggio nuovo della conversazione:', textOf(notice))
    press(link)
  }

  const start = () => {
    let queued = false
    new MutationObserver(() => {
      if (queued) return
      queued = true
      // setTimeout e non requestAnimationFrame: nelle viste nascoste il disegno è fermo
      setTimeout(() => {
        queued = false
        check()
      }, 300)
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
}
