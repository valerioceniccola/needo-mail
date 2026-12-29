// prima di tutto: nome dell'app e spostamento dei dati dal vecchio nome (vedi migrate.ts)
import './migrate'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { log, showLog } from './log'
import { IPC, type AccountChanges, type Rect } from '@shared/api'
import { infomaniakMailUrl, type Provider } from '@shared/provider'
import type { AppSettings } from '@shared/types'
import { savedBounds, trackWindowState, wasMaximized } from './windowState'
import * as state from './state'
import * as views from './views'
import { emailFromTitle, fetchInbox, unreadFromTitle } from './unread'
import { forgetAccount, handleInbox, initNotifier, introduceNotifications, refresh, testCode, testNotification } from './notifier'
import { fetchMailbox, forgetMailbox, traceWebmail } from './infomaniak'
import { buildAppMenu, confirmRemove, popupAccountMenu, popupProviderMenu } from './menu'
import { avatarFromFile, readAvatar } from './avatar'
import { notificationStatus, openNotificationSettings } from './notificationStatus'
import { checkForUpdates, initUpdater, quitAndInstall } from './updater'


let win: BrowserWindow
// su macOS chiudere la finestra la nasconde soltanto: le viste Gmail restano vive per notifiche e badge
let quitting = false

/** Crea la finestra principale: barra del titolo nascosta, semafori dentro la barra laterale. */
function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    ...savedBounds(),
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Needo',
    backgroundColor: '#0E0E10',
    titleBarStyle: 'hiddenInset',
    // nella riga alta 44px che attraversa tutta la finestra (l'intestazione lascia loro 88px)
    trafficLightPosition: { x: 18, y: 16 },
    webPreferences: {
      preload: join(__dirname, '../preload/app.js'),
      sandbox: true,
      contextIsolation: true
    }
  })

  // si mostra solo a contenuto pronto, così non si vede il flash bianco
  window.once('ready-to-show', () => {
    if (wasMaximized()) window.maximize()
    window.show()
  })
  trackWindowState(window)

  window.on('close', (event) => {
    if (process.platform === 'darwin' && !quitting) {
      event.preventDefault()
      window.hide()
    }
  })

  // i link esterni dell'interfaccia vanno nel browser predefinito
  window.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

function showWindow() {
  win.show()
  win.focus()
}

/** Account la cui vista è a schermo: quello in aggiunta, altrimenti quello selezionato. */
function visibleAccountId(): string | null {
  const { adding, selectedId, settingsOpen } = state.getState()
  if (adding) return adding.id
  // con le Impostazioni generali aperte non si vede nessuna vista Gmail
  return settingsOpen ? null : selectedId
}

function providerOf(id: string): Provider {
  const { adding } = state.getState()
  return (adding?.id === id ? adding.provider : state.findAccount(id)?.provider) ?? 'gmail'
}

/** Avvio all'accensione del Mac: solo nell'app installata (in sviluppo registrerebbe Electron). */
function applyLaunchAtLogin() {
  if (!app.isPackaged) return
  const wanted = state.getState().settings.launchAtLogin
  if (app.getLoginItemSettings().openAtLogin !== wanted) app.setLoginItemSettings({ openAtLogin: wanted })
}

// --- non letti -------------------------------------------------------------

const unreadTimers = new Map<string, NodeJS.Timeout>()

/*
  Controllo di salute del feed. Se per un account il feed non risponde più (sessione da rinfrescare,
  rete rimasta appesa), le notifiche smetterebbero di arrivare finché non si riavvia Needo. Dopo circa
  un minuto di errori di fila si ricarica la sua casella, come farebbe il riavvio, e lo si scrive nel registro.
  Non si ricarica la casella che stai usando: si aspetta che passi ad altro.
*/
const feedFailures = new Map<string, number>()
const RELOAD_AFTER = 6
// account che hanno risposto almeno una volta da quando Needo è aperto
const answered = new Set<string>()

function feedResult(id: string, ok: boolean) {
  const failures = feedFailures.get(id) ?? 0
  if (ok) {
    answered.add(id)
    if (failures > 0) log(`feed ${id}: di nuovo ok dopo ${failures} errori`)
    feedFailures.delete(id)
    return
  }
  const now = failures + 1
  feedFailures.set(id, now)
  if (now % RELOAD_AFTER !== 0) return
  // Infomaniak che non ha mai risposto: ricaricare la webmail non serve e potrebbe interrompere una bozza
  if (providerOf(id) === 'infomaniak' && !answered.has(id)) return
  const inUse = visibleAccountId() === id && win.isFocused()
  if (inUse) return log(`feed ${id}: ${now} errori, casella in uso: ricarico più tardi`)
  log(`feed ${id}: ${now} errori di fila, ricarico la casella`)
  views.viewContents(id)?.reload()
}

/** Rilegge i non letti poco dopo un cambio del titolo (Gmail lo aggiorna a ogni nuova email). */
function refreshUnreadSoon(id: string, titleCount: number | null) {
  clearTimeout(unreadTimers.get(id))
  unreadTimers.set(
    id,
    setTimeout(async () => {
      const inbox = await fetchInbox(id, providerOf(id), (feedFailures.get(id) ?? 0) > 0)
      if (!state.findAccount(id)) return
      feedResult(id, !!inbox)
      if (inbox) {
        // i non letti sono cambiati (email nuova, o letta/eliminata altrove): anche la pagina di Gmail
        // si riallinea, così non mostra uno stato vecchio. Solo quando cambiano: non costa nulla negli altri casi.
        const before = state.getState().unread[id]
        if (before !== undefined && before !== inbox.count) views.refreshGmail(id)
        state.setUnread(id, inbox.count)
        handleInbox(id, inbox)
      } else if (titleCount !== null) {
        state.setUnread(id, titleCount)
      }
    }, 1500)
  )
}

function onTitle(id: string, title: string) {
  const { adding } = state.getState()

  // aggiunta in corso: quando Gmail mostra l'indirizzo nel titolo il login è riuscito
  if (adding?.id === id) {
    if (adding.provider === 'infomaniak') return // ci pensa waitForInfomaniak
    const onGmail = views.viewContents(id)?.getURL().startsWith('https://mail.google.com/') ?? false
    const email = onGmail ? emailFromTitle(title) : null
    if (email && !adding.email) state.setAdding({ ...adding, email })
    return
  }
  refreshUnreadSoon(id, unreadFromTitle(title))
}

function onCreated(id: string, wc: Electron.WebContents) {
  if (providerOf(id) === 'infomaniak') traceWebmail(wc)
}

// indirizzo della posta dell'account in aggiunta, che non è ancora salvato
let addingMailUrl: string | undefined

function savedMailUrl(id: string): string | undefined {
  return state.getState().adding?.id === id ? addingMailUrl : state.findAccount(id)?.mailUrl
}

function onMailUrl(id: string, url: string) {
  if (state.getState().adding?.id === id) addingMailUrl = url
  else state.setMailUrl(id, url)
}

/** Indirizzo incollato a mano: si salva subito e si apre. */
function openMailUrl(id: string | undefined, text: string) {
  const url = infomaniakMailUrl(text)
  if (!id || !url || providerOf(id) !== 'infomaniak' || savedMailUrl(id) === url) return
  onMailUrl(id, url)
  views.openMailUrl(id, url)
}

function onNavigate(id: string) {
  if (id === visibleAccountId()) state.setNav(views.navState(id))
}

/**
 * Foto profilo da Google. Si legge da sola una volta sola (account appena aggiunto o ancora senza foto),
 * poi resta salvata in accounts.json: si riprende solo col pulsante "Prendi da Google".
 * Gmail disegna la barra in alto qualche secondo dopo il caricamento, quindi riproviamo.
 * Con `manual` la foto di Google sostituisce anche una foto caricata a mano.
 */
function refreshAvatar(id: string, manual = false, attempt = 0) {
  if (attempt === 0) state.setAvatarPending(id, true)
  setTimeout(async () => {
    const account = state.findAccount(id)
    if (!account || (account.avatarCustom && !manual)) return state.setAvatarPending(id, false)
    const avatar = await readAvatar(id)
    if (avatar) state.setGoogleAvatar(id, avatar)
    if (avatar || attempt >= (manual ? 6 : 4)) {
      state.setAvatarPending(id, false)
      if (!avatar && manual) dialog.showMessageBox(win, { type: 'warning', message: 'Foto non trovata', detail: 'Non sono riuscito a prendere la foto dal profilo Google. Riprova tra qualche secondo, quando Gmail ha finito di caricare.' })
    } else refreshAvatar(id, manual, attempt + 1)
  }, attempt === 0 && manual ? 0 : 3000)
}

// --- cerca nella pagina (⌘F) -------------------------------------------------

let findText = ''

function onFound(id: string, active: number, total: number) {
  if (id === visibleAccountId() && state.getState().find.open) state.setFind({ active, total })
}

function openFind() {
  if (!visibleAccountId()) return
  const { find } = state.getState()
  // la barra sta nell'interfaccia: il cursore va lì (focus cresce, così ⌘F di nuovo seleziona il testo)
  state.setFind({ open: true, focus: find.focus + 1 })
  win.webContents.focus()
}

function find(text: string, forward: boolean, newSearch: boolean) {
  const wc = views.viewContents(visibleAccountId())
  if (!wc) return
  findText = text
  if (!text) {
    wc.stopFindInPage('clearSelection')
    state.setFind({ active: 0, total: 0 })
    return
  }
  wc.findInPage(text, { forward, findNext: newSearch })
}

function findAgain(forward: boolean) {
  if (!state.getState().find.open) return openFind()
  if (findText) find(findText, forward, false)
}

/** Chiude la barra; con `keepSelection` l'ultimo risultato resta selezionato nella pagina. */
function closeFind(focusGmail = true) {
  const wc = views.viewContents(visibleAccountId())
  wc?.stopFindInPage('keepSelection')
  findText = ''
  if (state.getState().find.open) state.setFind({ open: false, active: 0, total: 0 })
  if (focusGmail) wc?.focus()
}

function onLoaded(id: string) {
  const account = state.findAccount(id)
  // la foto si legge dalla pagina di Gmail: per Infomaniak restano le iniziali o una foto caricata a mano
  if (account && account.provider !== 'infomaniak' && !account.avatar && !state.getState().avatarPending.includes(id)) refreshAvatar(id)
}

// --- aggiunta e rimozione account -------------------------------------------

function startAdd(provider: Provider) {
  if (state.getState().adding) return
  state.setSettingsOpen(false)
  const id = randomUUID()
  addingMailUrl = undefined
  state.setAdding({ id, provider, email: null })
  // sessione nuova e vuota: si parte dalla pagina di accesso
  views.ensureView(id, true)
  if (provider === 'infomaniak') waitForInfomaniak(id)
}

/**
 * Accesso a Infomaniak riuscito = la vista è sulla webmail e le API dicono di chi è la casella.
 * Se la webmail è aperta ma le API non rispondono si va avanti lo stesso dopo mezzo minuto, senza indirizzo:
 * la posta si usa comunque, mancano solo non letti e notifiche (il motivo è nel registro).
 */
function waitForInfomaniak(id: string, failures = 0) {
  setTimeout(async () => {
    if (state.getState().adding?.id !== id) return
    const onMail = views.onInfomaniakMail(id)
    const box = onMail ? await fetchMailbox(id) : null
    // nel frattempo l'aggiunta può essere stata annullata
    if (state.getState().adding?.id !== id) return
    if (!box && failures < 10) return waitForInfomaniak(id, onMail ? failures + 1 : 0)
    state.setAdding({ id, provider: 'infomaniak', email: box?.email ?? 'Infomaniak' })
  }, 3000)
}

async function cancelAdd() {
  const { adding } = state.getState()
  if (!adding) return
  state.setAdding(null)
  forgetMailbox(adding.id)
  await views.destroyView(adding.id, true)
}

function confirmAdd(label: string, color: string) {
  const { adding } = state.getState()
  if (!adding?.email) return
  state.addAccount({
    id: adding.id,
    provider: adding.provider,
    mailUrl: addingMailUrl,
    label: label.trim() || adding.email,
    email: adding.email,
    color,
    override: null,
    activeHours: { enabled: false, rules: [] }
  })
  refreshUnreadSoon(adding.id, null)
  introduceNotifications()
  // Gmail è già caricato: la foto si può leggere subito
  if (adding.provider === 'gmail') refreshAvatar(adding.id)
}

async function chooseAvatar(id: string) {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Scegli una foto',
    properties: ['openFile'],
    filters: [{ name: 'Immagini', extensions: ['png', 'jpg', 'jpeg', 'heic', 'webp', 'gif', 'tiff'] }]
  })
  if (canceled || !filePaths[0]) return
  const avatar = avatarFromFile(filePaths[0])
  if (avatar) state.setCustomAvatar(id, avatar)
  else dialog.showMessageBox(win, { type: 'warning', message: 'Immagine non leggibile', detail: 'Prova con un file PNG o JPG.' })
}

function resetAvatar(id: string) {
  // la vista dell'account potrebbe non essere ancora aperta in questa sessione
  views.ensureView(id)
  refreshAvatar(id, true)
}

async function removeAccount(id: string) {
  state.removeAccount(id)
  forgetAccount(id)
  forgetMailbox(id)
  await views.destroyView(id, true)
}

// --- collegamenti -------------------------------------------------------------

const menuActions = {
  addAccount: (provider: Provider) => {
    showWindow()
    startAdd(provider)
  },
  back: () => views.viewContents(visibleAccountId())?.navigationHistory.goBack(),
  forward: () => views.viewContents(visibleAccountId())?.navigationHistory.goForward(),
  reload: () => views.viewContents(visibleAccountId())?.reload(),
  zoom: (step: -1 | 0 | 1) => {
    const wc = views.viewContents(visibleAccountId())
    if (wc) wc.setZoomLevel(step === 0 ? 0 : Math.max(-3, Math.min(3, wc.getZoomLevel() + step * 0.5)))
  },
  gmailDevTools: () => views.viewContents(visibleAccountId())?.openDevTools({ mode: 'detach' }),
  // solo in sviluppo: lo stesso giro del risveglio del Mac, per provarlo senza mettere il Mac in stop
  simulateWake: () => {},
  testCode,
  showLog,
  openFind,
  findAgain,
  testNotification,
  checkForUpdates
}

function registerIpc() {
  ipcMain.handle(IPC.getState, () => state.getState())
  ipcMain.on(IPC.openNotificationSettings, () => openNotificationSettings())
  ipcMain.on(IPC.select, (_e, id: string) => state.selectByUser(id))
  state.setOnReselect((id) => views.backToGmail(id))
  ipcMain.on(IPC.move, (_e, fromId: string, toId: string) => state.move(fromId, toId))
  ipcMain.on(IPC.menu, (_e, id: string) => popupAccountMenu(win, id, removeAccount))
  ipcMain.on(IPC.resume, (_e, id: string) => state.resume(id))
  ipcMain.on(IPC.closeSettings, () => state.setEditing(null))
  ipcMain.on(IPC.checkUpdates, checkForUpdates)
  ipcMain.on(IPC.installUpdate, quitAndInstall)
  ipcMain.on(IPC.openSettingsPage, () => state.setSettingsOpen(true))
  ipcMain.on(IPC.closeSettingsPage, () => state.setSettingsOpen(false))
  ipcMain.on(IPC.setSetting, (_e, key: keyof AppSettings, value: boolean) => {
    state.setSetting(key, value)
    if (key === 'launchAtLogin') applyLaunchAtLogin()
  })
  ipcMain.on(IPC.update, (_e, id: string, changes: AccountChanges) => {
    state.updateAccount(id, changes)
    if (changes.mailUrl) openMailUrl(id, changes.mailUrl)
  })
  ipcMain.on(IPC.openMailUrl, (_e, url: string) => openMailUrl(state.getState().adding?.id, url))
  ipcMain.on(IPC.chooseAvatar, (_e, id: string) => chooseAvatar(id))
  ipcMain.on(IPC.resetAvatar, (_e, id: string) => resetAvatar(id))
  ipcMain.on(IPC.remove, (_e, id: string) => confirmRemove(win, id, removeAccount))
  ipcMain.on(IPC.startAdd, () => popupProviderMenu(win, startAdd))
  ipcMain.on(IPC.cancelAdd, cancelAdd)
  ipcMain.on(IPC.confirmAdd, (_e, label: string, color: string) => confirmAdd(label, color))
  ipcMain.on(IPC.bounds, (_e, rect: Rect) => views.setViewBounds(rect))
  ipcMain.handle(IPC.overlay, (_e, visible: boolean) => views.setOverlay(visible))
  ipcMain.on(IPC.back, menuActions.back)
  ipcMain.on(IPC.forward, menuActions.forward)
  ipcMain.on(IPC.reload, menuActions.reload)
  ipcMain.on(IPC.find, (_e, text: string, forward: boolean, newSearch: boolean) => find(text, forward, newSearch))
  ipcMain.on(IPC.openFind, () => openFind())
  ipcMain.on(IPC.closeFind, () => closeFind())
  ipcMain.on(IPC.backToGmail, () => views.backToGmail(visibleAccountId()))

}

app.whenReady().then(() => {
  // in sviluppo il Dock mostrerebbe l'icona di Electron; nell'app impacchettata usa build/icon.icns
  if (!app.isPackaged) app.dock?.setIcon(join(__dirname, '../../build/icon.png'))

  win = createWindow()
  views.initViews(win, { providerOf, savedMailUrl, onMailUrl, onCreated, onTitle, onNavigate, onLoaded, onFound })
  initNotifier({
    showWindow,
    openInbox: views.openInbox,
    openMail: views.openMail
  })
  registerIpc()
  applyLaunchAtLogin()
  initUpdater(win, state.setUpdate, () => {
    quitting = true
  })

  // stato delle notifiche in macOS: all'avvio e a ogni ritorno sulla finestra (es. dalle Impostazioni di Sistema)
  // al massimo una lettura ogni 5 secondi: il focus va e viene spesso (finestre di dialogo, cambi di app)
  let lastRead = 0
  const readMacNotifications = () => {
    if (Date.now() - lastRead < 5000) return
    lastRead = Date.now()
    notificationStatus().then(state.setMacNotifications).catch(() => {})
  }
  readMacNotifications()
  win.on('focus', readMacNotifications)

  // prima la vista dell'account aperto, così ha tutto il Mac per sé; le altre partono tutte insieme 4 secondi dopo.
  // Non letti e notifiche non dipendono dalle viste (arrivano dal feed con i cookie dell'account),
  // quindi funzionano da subito per tutti gli account. Cliccando un account non ancora caricato parte subito.
  const first = state.getState().selectedId
  if (first) views.ensureView(first)
  state
    .getState()
    .accounts.filter((a) => a.id !== first)
    .forEach((account) => setTimeout(() => state.findAccount(account.id) && views.ensureView(account.id), 4000))

  let lastVisible: string | null | undefined
  const sync = () => {
    const visible = visibleAccountId()
    const changed = visible !== lastVisible
    // cambiando account (o aprendo le Impostazioni) la ricerca si chiude: era nella pagina di prima
    if (changed && lastVisible) views.viewContents(lastVisible)?.stopFindInPage('clearSelection')
    if (changed && state.getState().find.open) {
      findText = ''
      state.getState().find = { ...state.getState().find, open: false, active: 0, total: 0 }
    }
    lastVisible = visible
    // aprendo le Impostazioni la vista Gmail si toglie un attimo dopo aver mandato lo stato:
    // così sotto c'è già la pagina scura delle Impostazioni e non si intravede la sagoma di Gmail
    const delayHide = changed && visible === null && state.getState().settingsOpen
    if (changed && !delayHide) {
      views.showView(visible)
      state.setNav(views.navState(visible))
    }
    if (!win.isDestroyed()) win.webContents.send(IPC.state, state.getState())
    if (delayHide)
      setTimeout(() => {
        if (lastVisible === null) views.showView(null)
      }, 80)
    buildAppMenu(menuActions)
    refresh()
  }
  state.onChange(sync)
  sync()

  // orologio delle pause automatiche e ricontrollo periodico dei non letti
  setInterval(state.emit, 30_000)
  // posta nuova ogni 10 secondi: il feed è una richiesta leggera (pochi kB per account). Più spesso no,
  // per non rischiare limiti di Google; un'email arriva sul Mac in media ~5 secondi dopo
  // Infomaniak ogni 30 secondi: ogni controllo sono due richieste (cartelle ed email), non una
  let round = 0
  setInterval(() => {
    round++
    state.getState().accounts.forEach((a) => (a.provider !== 'infomaniak' || round % 3 === 0) && refreshUnreadSoon(a.id, null))
  }, 10_000)
  state.getState().accounts.forEach((a) => refreshUnreadSoon(a.id, null))
  // chi ha già account ma non ha mai visto la richiesta di macOS (versioni precedenti) la riceve ora
  introduceNotifications()
  // al risveglio del Mac o allo sblocco si ricontrolla subito: le notifiche di email già gestite
  // dal telefono durante la notte si chiudono, quelle nuove arrivano senza aspettare il giro dei 10 secondi
  // e dopo lo stop si preme "Aggiorna" in ogni casella: Gmail potrebbe essere rimasto allo stato di prima.
  // Due volte: dopo pochi secondi e dopo 20, perché al risveglio la rete può tornare con calma.
  log(`avvio di Needo ${app.getVersion()}`)
  powerMonitor.on('resume', () => log('risveglio del Mac'))
  const checkNow = () => {
    state.getState().accounts.forEach((a) => refreshUnreadSoon(a.id, null))
    for (const delay of [3000, 20_000]) setTimeout(() => state.getState().accounts.forEach((a) => views.refreshGmail(a.id)), delay)
  }
  powerMonitor.on('resume', checkNow)
  powerMonitor.on('unlock-screen', checkNow)
  menuActions.simulateWake = checkNow

  // su macOS cliccando l'icona nel Dock si riapre la finestra nascosta
  app.on('activate', showWindow)
})

app.on('before-quit', () => {
  quitting = true
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
