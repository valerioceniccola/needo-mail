import { app, dialog, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { isPaused, nextActiveStart } from '@shared/pause'
import { PROVIDER_NAMES, type Provider } from '@shared/provider'
import { findAccount, getState, pause, resume, selectByIndex, setEditing } from './state'

type Actions = {
  addAccount: (provider: Provider) => void
  back: () => void
  forward: () => void
  reload: () => void
  zoom: (step: -1 | 0 | 1) => void
  gmailDevTools: () => void
  simulateWake: () => void
  testCode: () => void
  showLog: () => void
  openFind: () => void
  findAgain: (forward: boolean) => void
  testNotification: () => void
  checkForUpdates: () => void
}

/**
 * Menu dell'app nella barra in alto. Le scorciatoie ⌘1…⌘9 stanno qui (e non nell'interfaccia)
 * perché funzionano anche quando il cursore è dentro Gmail.
 */
export function buildAppMenu(actions: Actions) {
  const { accounts, selectedId } = getState()

  const accountItems: MenuItemConstructorOptions[] = accounts.map((a, i) => ({
    label: a.label,
    type: 'radio',
    checked: a.id === selectedId,
    accelerator: i < 9 ? `CmdOrCtrl+${i + 1}` : undefined,
    click: () => selectByIndex(i)
  }))

  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: `Informazioni su ${app.name}` },
        { label: 'Controlla aggiornamenti…', click: actions.checkForUpdates },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'File',
      submenu: [{ label: 'Aggiungi account', submenu: providerItems(actions.addAccount) }, { type: 'separator' }, { role: 'close', label: 'Chiudi finestra' }]
    },
    {
      label: 'Composizione',
      submenu: [
        { role: 'undo', label: 'Annulla' },
        { role: 'redo', label: 'Ripristina' },
        { type: 'separator' },
        { role: 'cut', label: 'Taglia' },
        { role: 'copy', label: 'Copia' },
        { role: 'paste', label: 'Incolla' },
        { role: 'pasteAndMatchStyle', label: 'Incolla e adatta stile' },
        { role: 'selectAll', label: 'Seleziona tutto' },
        { type: 'separator' },
        // cerca nella pagina di Gmail (l'email aperta, l'elenco), come ⌘F nei browser
        { label: 'Trova…', accelerator: 'CmdOrCtrl+F', click: actions.openFind },
        { label: 'Trova successivo', accelerator: 'CmdOrCtrl+G', click: () => actions.findAgain(true) },
        { label: 'Trova precedente', accelerator: 'Shift+CmdOrCtrl+G', click: () => actions.findAgain(false) }
      ]
    },
    {
      label: 'Vista',
      submenu: [
        { label: 'Indietro', accelerator: 'CmdOrCtrl+[', click: actions.back },
        { label: 'Avanti', accelerator: 'CmdOrCtrl+]', click: actions.forward },
        { label: 'Ricarica', accelerator: 'CmdOrCtrl+R', click: actions.reload },
        { type: 'separator' },
        // zoom di Gmail, per account: Chromium lo ricorda da solo nella sessione dell'account
        { label: 'Dimensioni reali', accelerator: 'CmdOrCtrl+0', click: () => actions.zoom(0) },
        { label: 'Ingrandisci', accelerator: 'CmdOrCtrl+Plus', click: () => actions.zoom(1) },
        { label: 'Ingrandisci', accelerator: 'CmdOrCtrl+=', visible: false, acceleratorWorksWhenHidden: true, click: () => actions.zoom(1) },
        { label: 'Riduci', accelerator: 'CmdOrCtrl+-', click: () => actions.zoom(-1) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Schermo intero' },
        { type: 'separator' },
        { label: 'Invia una notifica di prova', click: actions.testNotification },
        ...(app.isPackaged
          ? []
          : ([
              { role: 'toggleDevTools' },
              { label: 'Strumenti per sviluppatori di Gmail', accelerator: 'Alt+CmdOrCtrl+J', click: actions.gmailDevTools },
              { label: 'Simula risveglio del Mac', click: () => actions.simulateWake() },
              { label: 'Simula email con codice', click: actions.testCode }
            ] as MenuItemConstructorOptions[]))
      ]
    },
    { label: 'Account', submenu: accountItems.length ? accountItems : [{ label: 'Nessun account', enabled: false }] },
    { role: 'windowMenu' },
    // registro diagnostico: da allegare se qualcosa non va (per esempio la posta smette di arrivare)
    { role: 'help', label: 'Aiuto', submenu: [{ label: 'Mostra registro di Needo', click: actions.showLog }] }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/** Servizi di posta tra cui scegliere aggiungendo un account. */
function providerItems(onPick: (provider: Provider) => void): MenuItemConstructorOptions[] {
  return (Object.keys(PROVIDER_NAMES) as Provider[]).map((p) => ({ label: `${PROVIDER_NAMES[p]}…`, click: () => onPick(p) }))
}

/** Menu nativo del pulsante +: quale servizio aggiungere. */
export function popupProviderMenu(win: BrowserWindow, onPick: (provider: Provider) => void) {
  Menu.buildFromTemplate(providerItems(onPick)).popup({ window: win })
}

/**
 * Menu del tasto destro su un account. È nativo (non disegnato nell'interfaccia)
 * perché un menu HTML finirebbe sotto la vista Gmail, che sta sopra la pagina.
 */
export function popupAccountMenu(win: BrowserWindow, id: string, onRemove: (id: string) => void) {
  const account = findAccount(id)
  if (!account) return
  const paused = isPaused(account, new Date())

  Menu.buildFromTemplate([
    paused ? { label: 'Riattiva', click: () => resume(id) } : { label: 'Metti in pausa', submenu: pauseChoices(id) },
    { label: 'Impostazioni…', click: () => setEditing(id) },
    { type: 'separator' },
    { label: 'Rimuovi account…', click: () => confirmRemove(win, id, onRemove) }
  ]).popup({ window: win })
}


/** "oggi alle 9:00", "domani alle 9:00", "lunedì alle 9:00" */
function whenLabel(date: Date, now: Date): string {
  const time = `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diff = Math.round((day(date) - day(now)) / 86_400_000)
  const name = diff === 0 ? 'oggi' : diff === 1 ? 'domani' : date.toLocaleDateString('it-IT', { weekday: 'long' })
  return `${name} alle ${time}`
}

/** Durate della pausa manuale: si toglie da sola, come "Non disturbare" in Slack. */
function pauseChoices(id: string): MenuItemConstructorOptions[] {
  const now = new Date()
  const at = (days: number, hour: number) => {
    const d = new Date(now)
    d.setDate(d.getDate() + days)
    d.setHours(hour, 0, 0, 0)
    return d
  }
  const evening = at(0, 18)
  const tomorrow = at(1, 9)
  // con gli orari di attività: pausa che si toglie da sola quando inizia il prossimo orario
  const account = findAccount(id)
  const nextStart = account ? nextActiveStart(account, now) : null
  return [
    ...(nextStart
      ? [
          { label: `Fino al prossimo orario di attività (${whenLabel(nextStart, now)})`, click: () => pause(id, nextStart) },
          { type: 'separator' as const }
        ]
      : []),
    { label: 'Per 1 ora', click: () => pause(id, new Date(now.getTime() + 60 * 60_000)) },
    // "fino a stasera" ha senso solo se mancano almeno 30 minuti alle 18
    ...(evening.getTime() - now.getTime() > 30 * 60_000 ? [{ label: 'Fino alle 18:00', click: () => pause(id, evening) }] : []),
    { label: 'Fino a domani alle 9:00', click: () => pause(id, tomorrow) },
    { type: 'separator' },
    { label: 'Finché non la riattivo', click: () => pause(id) }
  ]
}

/** Conferma prima di rimuovere un account (dal tasto destro o dalle Impostazioni). */
export async function confirmRemove(win: BrowserWindow, id: string, onRemove: (id: string) => void) {
  const account = findAccount(id)
  if (!account) return
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: `Rimuovere ${account.label}?`,
    detail: `${account.email} verrà scollegato da Needo e la sua sessione cancellata. L'account ${account.provider === 'infomaniak' ? 'Infomaniak' : 'Google'} non viene toccato.`,
    buttons: ['Rimuovi', 'Annulla'],
    defaultId: 1,
    cancelId: 1
  })
  if (response === 0) onRemove(id)
}
