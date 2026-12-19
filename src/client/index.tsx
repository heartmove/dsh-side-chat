/**
 * Client half of dsh-side-chat: a text-selection floating menu, a right-side
 * side-chat panel (drag-resizable + collapsible), the main-conversation-style
 * model/permission selectors and send/stop buttons, and a "Side chat" settings
 * section. The panel is isolated per current conversation and talks to the
 * host /sidechat API.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  DisclosureRow,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconSendOutlineRegular,
  IconStopFillRegular,
  IconThinkOutlineRegular,
  MarkdownText,
  Menu,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  AttachmentRail,
  DropOverlay,
  ImageGallery,
  ImageLightbox,
  type ImageLoader,
} from './attachments/index.ts'
import { SidechatErrorBoundary } from './ErrorBoundary.tsx'
import type { Context, SidePendingInteraction, SideQuestionItem, SideQuestionOption, SideSidebarRight, SideSidebarRightTabs } from '../context-types.ts'
import {
  api,
  type PromptContentPart,
  type SidechatDirectory,
  type SidechatImageRef,
  type SidechatListItem,
  type SidechatMessage,
  type SidechatPermissions,
} from './api.ts'
import { en, LOCALE_NS, zh, type SidechatLocaleKey } from './locales.ts'
import { SUBCHAT_PREFS_DEFAULTS, type SubchatPrefs } from '../settings-shared.ts'
import css from './client.module.css'
import './layout.css'

/** Host access mutations are serialized across all panel sessions in this activation. */
let accessMutationRevision = 0

/** Services required before mounting. */
export const inject = ['sessions', 'locale', 'slots', 'conversation', 'uiSession']

/** A text selection the floating menu anchors to. */
interface SelectionAnchor {
  text: string
  x: number
  y: number
}

/** The panel UI state, per current parent conversation. */
interface PanelState {
  open: boolean
  parentSessionId: string
  activeChildId: string | null
  items: SidechatListItem[]
  messages: SidechatMessage[]
  draft: string
  /** Staged selection shown as an attachment while "send immediately" is off. */
  attachment: string | null
  /** Browser-owned draft images (object URLs); serialized on send. */
  attachments: ComposerAttachment[]
  lookup: boolean
  sync: boolean
  directory: SidechatDirectory | null
  permissions: SidechatPermissions | null
  provider: string
  model: string
  effort: string
  preset: string
  /** Which selector the command menu asked to open (consumed once). */
  commandOpen: 'model' | 'permission' | null
  planActive: boolean
  planPending: boolean
  goalObjective: string | null
  error: string | null
}

/** The whole browser-side snapshot. */
interface SidechatSnapshot {
  current: string | undefined
  panel: PanelState
  anchor: SelectionAnchor | null
  prefs: SubchatPrefs
  /** True while any Host access mutation is in flight. */
  accessPending: boolean
  /** The current main conversation's pending user-question dialog (null = none). */
  mainQuestion: SideQuestionItem[] | null
  /** Question ids the user deleted from the panel list. */
  dismissedQuestionIds: string[]
  /**
   * Whether this deployment offers the built-in right sidebar. False means
   * `panelHome: 'sidebar-right'` cannot be honoured and the panel falls back to
   * the classic floating container instead of becoming unreachable.
   */
  dockAvailable: boolean
}

/** The whole browser-side store (one per activation). */
interface SidechatStore {
  /** A lost acknowledgement cannot be undone by a later list refresh. */
  unconfirmedAccess: Set<string>
  getSnapshot(): SidechatSnapshot
  subscribe(fn: () => void): () => void
  setCurrent(current: string | undefined): void
  setAnchor(anchor: SelectionAnchor | null): void
  setPrefs(prefs: SubchatPrefs): void
  setMainQuestion(questions: SideQuestionItem[] | null): void
  dismissQuestion(id: string): void
  dismissAllQuestions(ids: string[]): void
  openPanel(parentSessionId: string): void
  closePanel(): void
  /** Install (or clear) the dock-mode launcher; openPanel() fires it after opening. */
  setDockLaunch(fn: (() => void) | null): void
  /** Record whether the built-in right sidebar exists in this deployment. */
  setDockAvailable(available: boolean): void
  setActive(childId: string): void
  patch(partial: Partial<PanelState>): void
  setAccessPending(pending: boolean): void
  updatePanelForSession(parentSessionId: string, update: (panel: PanelState) => Partial<PanelState>): void
}

function emptyPanel(): PanelState {
  return {
    open: false,
    parentSessionId: '',
    activeChildId: null,
    items: [],
    messages: [],
    draft: '',
    attachment: null,
    attachments: [],
    lookup: false,
    sync: false,
    directory: null,
    permissions: null,
    provider: '',
    model: '',
    effort: '',
    preset: '',
    commandOpen: null,
    planActive: false,
    planPending: false,
    goalObjective: null,
    error: null,
  }
}

/** Create the browser store (one instance per activation, per the factory rule). */
function createStore(): SidechatStore {
  let current: string | undefined
  let panel: PanelState = emptyPanel()
  let anchor: SelectionAnchor | null = null
  let prefs: SubchatPrefs = { ...SUBCHAT_PREFS_DEFAULTS }
  let mainQuestion: SideQuestionItem[] | null = null
  let dismissedQuestionIds: string[] = []
  // Optimistic until the dock effect has inspected the services: a deployment
  // whose sidebar services are missing flips this to false and the panel
  // renders floating instead of nowhere.
  let dockAvailable = true
  let accessPending = false
  // Per-conversation panel state so switching away and back restores the side
  // chats instead of resetting them. The side chats stay live on the host, so
  // the client must remember each conversation's open panel + active child.
  const bySession = new Map<string, PanelState>()
  const listeners = new Set<() => void>()
  // Dock mode: while the panel lives in the built-in right sidebar, opening the
  // panel also reveals the tab (registered by the dock effect; null otherwise).
  let dockLaunch: (() => void) | null = null
  // Cached snapshot: useSyncExternalStore compares identity, so the object is
  // only rebuilt on a mutation — never inside getSnapshot itself.
  let snapshot: SidechatSnapshot = { current, panel, anchor, prefs, mainQuestion, dismissedQuestionIds, dockAvailable, accessPending }

  const notify = (): void => {
    snapshot = { current, panel, anchor, prefs, mainQuestion, dismissedQuestionIds, dockAvailable, accessPending }
    for (const fn of [...listeners]) fn()
  }

  return {
    unconfirmedAccess: new Set(),
    getSnapshot: () => snapshot,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    setCurrent(next) {
      if (next === current) return
      if (current !== undefined) bySession.set(current, panel)
      current = next
      panel = next === undefined
        ? emptyPanel()
        : (bySession.get(next) ?? { ...emptyPanel(), parentSessionId: next, lookup: prefs.lookupDefault })
      anchor = null
      mainQuestion = null
      dismissedQuestionIds = []
      notify()
    },
    setAnchor(next) {
      anchor = next
      notify()
    },
    setPrefs(next) {
      prefs = next
      notify()
    },
    setMainQuestion(questions) {
      mainQuestion = questions
      // Keep dismissal state: a dismissed question must not reappear just
      // because the pending snapshot re-publishes while the dialog is still open.
      notify()
    },
    dismissQuestion(id) {
      if (!dismissedQuestionIds.includes(id)) {
        dismissedQuestionIds = [...dismissedQuestionIds, id]
        notify()
      }
    },
    dismissAllQuestions(ids) {
      dismissedQuestionIds = [...new Set([...dismissedQuestionIds, ...ids])]
      notify()
    },
    openPanel(parentSessionId) {
      panel = { ...panel, open: true, parentSessionId }
      dockLaunch?.()
      notify()
    },
    closePanel() {
      panel = { ...panel, open: false }
      notify()
    },
    setDockLaunch(fn) {
      dockLaunch = fn
    },
    setDockAvailable(available) {
      if (available === dockAvailable) return
      dockAvailable = available
      notify()
    },
    setActive(childId) {
      const item = panel.items.find((entry) => entry.childId === childId)
      panel = {
        ...panel,
        activeChildId: childId,
        messages: [],
        error: null,
        lookup: item?.lookupEnabled ?? panel.lookup,
        sync: item?.syncEnabled ?? false,
      }
      notify()
    },
    patch(partial) {
      panel = { ...panel, ...partial }
      notify()
    },
    setAccessPending(pending) {
      if (pending === accessPending) return
      accessPending = pending
      notify()
    },
    updatePanelForSession(parentSessionId, update) {
      const apply = (value: PanelState): PanelState => ({ ...value, ...update(value) })
      if (panel.parentSessionId === parentSessionId) panel = apply(panel)
      else {
        const existing = bySession.get(parentSessionId)
        if (existing !== undefined) bySession.set(parentSessionId, apply(existing))
      }
      notify()
    },
  }
}

/** Resolve the localized label for one locale key (module-level active locale). */
function translate(activeLocale: string, key: SidechatLocaleKey): string {
  const dict = activeLocale === 'en' ? en : zh
  return dict[key] ?? key
}

/** Format a run duration like the main conversation: "Xs" / "Xm SSs" (or Chinese). */
function formatRunDuration(ms: number, activeLocale: string): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes > 0) {
    return activeLocale === 'en'
      ? `${minutes}m ${String(seconds).padStart(2, '0')}s`
      : `${minutes}分${String(seconds).padStart(2, '0')}秒`
  }
  return activeLocale === 'en' ? `${seconds}s` : `${seconds}秒`
}

/** Browser-owned draft image (object URL preview). */
interface ComposerAttachment {
  id: string
  file: File
  previewUrl: string
}

/** Accepted image media types (mirror of dsh-attachment's ImageMediaType). */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Create runtime draft images with object URLs (validates media type). */
function createDraftImages(files: readonly File[]): ComposerAttachment[] {
  return files.map((file) => {
    if (!IMAGE_MEDIA_TYPES.includes(file.type)) {
      throw new Error(`unsupported image type: ${file.type || 'unknown'}`)
    }
    return { id: crypto.randomUUID(), file, previewUrl: URL.createObjectURL(file) }
  })
}

/**
 * Read one image file's intrinsic pixel size, releasing the decoded bitmap.
 * Returns null when the browser cannot decode it: the host's `validateImage`
 * stays the authority either way.
 */
async function imageSize(file: File): Promise<{ width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(file)
    const size = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return size
  } catch {
    return null
  }
}

/** Revoke one draft image's preview URL. */
function releaseDraftImage(attachment: ComposerAttachment): void {
  URL.revokeObjectURL(attachment.previewUrl)
}

/** Serialize draft images to base64 prompt parts (mirror of main sendSession). */
async function serializeImages(attachments: readonly ComposerAttachment[]): Promise<PromptContentPart[]> {
  return Promise.all(attachments.map(async (a) => {
    const bytes = new Uint8Array(await a.file.arrayBuffer())
    let binary = ''
    const chunk = 32768
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
    }
    return {
      type: 'image',
      mediaType: a.file.type,
      data: btoa(binary),
      ...(a.file.name === '' ? {} : { name: a.file.name }),
    }
  }))
}

/** Convert a base64 string to an object URL for transcript image rendering. */
function base64ObjectUrl(mediaType: string, data: string): string {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: mediaType }))
}

/** Pull the side-chat list for one parent conversation. */
async function refreshList(store: SidechatStore, parentSessionId: string): Promise<void> {
  const revision = accessMutationRevision
  const result = await api.list({ parentSessionId })
  if (!result.ok) return
  const current = store.getSnapshot().panel
  if (current.parentSessionId !== parentSessionId) return
  const canApplyAccess = accessMutationRevision === revision && !store.getSnapshot().accessPending
  const items = result.value.items.map((item) => {
    if (store.unconfirmedAccess.has(item.childId)) return { ...item, lookupEnabled: false, syncEnabled: false }
    if (canApplyAccess) return item
    const existing = current.items.find((candidate) => candidate.childId === item.childId)
    return existing === undefined ? item : { ...item, lookupEnabled: existing.lookupEnabled, syncEnabled: existing.syncEnabled }
  })
  const active = canApplyAccess ? items.find((item) => item.childId === current.activeChildId) : undefined
  store.patch({
    items,
    ...(active === undefined ? {} : { lookup: active.lookupEnabled, sync: active.syncEnabled }),
  })
}

/** Optimistically flip one side-chat's running flag before the list round-trip. */
function setItemRunning(store: SidechatStore, childId: string, running: boolean): void {
  const items = store.getSnapshot().panel.items
  store.patch({ items: items.map((i) => (i.childId === childId ? { ...i, running } : i)) })
}

/** Pull the active side chat's transcript. */
async function refreshHistory(store: SidechatStore, childId: string): Promise<void> {
  const result = await api.history({ childId })
  if (result.ok) store.patch({ messages: result.value.messages })
}

/** Pull the model directory + permission catalog once. */
async function refreshDirectory(store: SidechatStore): Promise<void> {
  const [directoryResult, permissionsResult] = await Promise.all([
    api.directory(),
    api.permissions(),
  ])
  const patch: Partial<PanelState> = {}
  if (directoryResult.ok) patch.directory = directoryResult.value
  if (permissionsResult.ok) {
    patch.permissions = permissionsResult.value
    // Only seed the preset on first load; never clobber an explicit user pick.
    if (store.getSnapshot().panel.preset === '') {
      patch.preset = permissionsResult.value.current
    }
  }
  store.patch(patch)
}

/** The side-chat's current model selection (provider + model + effort). */
interface ModelSelection {
  provider: string
  model: string
  effort: string
}

/** One directory model's reasoning slice. */
type DirectoryReasoning = SidechatDirectory['groups'][number]['models'][number]['reasoning']

/** The first non-empty line of a reasoning block (collapsed summary). */
function firstLine(text: string): string {
  const end = text.indexOf('\n')
  return end === -1 ? text : text.slice(0, end)
}

/** Main-conversation-style reasoning disclosure row (Think). */
function ReasoningRow(props: { text: string; t: (key: SidechatLocaleKey) => string }) {
  const [expanded, setExpanded] = useState(false)
  const summary = firstLine(props.text)
  return (
    <DisclosureRow
      icon={<IconThinkOutlineRegular size={14} />}
      title={props.t('panel.think')}
      open={expanded}
      expandable={true}
      expandOnRowClick={true}
      onToggle={() => { setExpanded((value) => !value) }}
      collapsedContent={<span className={css.reasoningSummary}>{summary}</span>}
    >
      <div className={css.reasoningBody}>{props.text}</div>
    </DisclosureRow>
  )
}

/**
 * Main-conversation-style model selector: a compact trigger showing
 * `model · effort`, opening a two-level menu (provider groups → models, then
 * effort levels). UI mirrors dsh-client-ui-model-selection's ModelSelect.
 */
function ModelSelect(props: {
  directory: SidechatDirectory | null
  selection: ModelSelection
  onSelect: (provider: string, model: string, effort?: string) => void
  t: (key: SidechatLocaleKey) => string
  openSignal?: boolean
  onOpenConsumed?: () => void
}) {
  const { directory, selection, onSelect, t, openSignal, onOpenConsumed } = props
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<'root' | 'model' | 'effort'>('root')
  const rootRef = useRef<HTMLDivElement | null>(null)

  // External open signal (the + command menu asks the selector to open).
  useEffect(() => {
    if (openSignal === true) {
      setPane('root')
      setOpen(true)
      onOpenConsumed?.()
    }
  }, [openSignal, onOpenConsumed])

  // Current model entry across all provider groups.
  let currentChoice: { name: string; reasoning?: DirectoryReasoning } | undefined
  for (const group of directory?.groups ?? []) {
    const model = group.models.find((m) => m.id === selection.model && group.id === selection.provider)
    if (model !== undefined) {
      currentChoice = { name: model.name, reasoning: model.reasoning }
      break
    }
  }
  const reasoning = currentChoice?.reasoning
  const effectiveEffort = selection.effort !== '' ? selection.effort : reasoning?.defaultEffort
  const effortLabel = reasoning === undefined
    ? undefined
    : effectiveEffort === undefined
      ? t('panel.effortDefault')
      : reasoning.efforts.find((e) => e.id === effectiveEffort)?.name ?? effectiveEffort
  const modelLabel = currentChoice?.name ?? t('panel.noModel')
  const effortChoices = reasoning === undefined
    ? []
    : [
        ...(reasoning.defaultEffort === undefined ? [{ key: 'default', effort: undefined as string | undefined, label: t('panel.effortDefault') }] : []),
        ...reasoning.efforts.map((e) => ({ key: e.id, effort: e.id, label: e.name })),
      ]

  // Close on outside pointer-down / Escape.
  useEffect(() => {
    if (!open) return
    const onDown = (e: globalThis.MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const triggerLabel = effortLabel === undefined ? modelLabel : `${modelLabel} · ${effortLabel}`

  return (
    <div ref={rootRef} className={css.modelSelect}>
      <button
        type="button"
        className={css.modelSelectTrigger}
        aria-haspopup="menu"
        aria-expanded={open}
        title={triggerLabel}
        onClick={() => {
          if (open) setOpen(false)
          else { setPane('root'); setOpen(true) }
        }}
      >
        <span className={css.modelSelectLabel}>{modelLabel}</span>
        {effortLabel !== undefined && <span className={css.modelSelectEffort}>{effortLabel}</span>}
        <IconChevronDownOutlineRegular className={open ? css.chevronOpen : undefined} />
      </button>

      {open && (
        <div className={css.modelSelectMenu} role="menu">
          {pane === 'root' && (
            <>
              <button type="button" role="menuitem" className={css.modelCell} onClick={() => { setPane('model') }}>
                <span className={css.modelCellLabel}>{t('panel.model')}</span>
                <span className={css.modelCellValue}>{modelLabel}</span>
                <IconChevronRightOutlineRegular className={css.modelCellChevron} />
              </button>
              {reasoning !== undefined && (
                <button type="button" role="menuitem" className={css.modelCell} onClick={() => { setPane('effort') }}>
                  <span className={css.modelCellLabel}>{t('panel.effort')}</span>
                  <span className={css.modelCellValue}>{effortLabel}</span>
                  <IconChevronRightOutlineRegular className={css.modelCellChevron} />
                </button>
              )}
            </>
          )}

          {pane === 'model' && (
            <div className={css.modelGroups}>
              {(directory?.groups ?? []).map((group) => (
                <section key={group.id} role="group" aria-label={group.name} className={css.modelGroup}>
                  <div className={css.modelGroupTitle}>{group.name}</div>
                  {group.models.map((model) => {
                    const selected = selection.provider === group.id && selection.model === model.id
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={selected ? `${css.modelOption} ${css.modelOptionSelected}` : css.modelOption}
                        title={model.name}
                        onClick={() => {
                          onSelect(group.id, model.id)
                          setOpen(false)
                        }}
                      >
                        <span className={css.modelOptionCopy}>
                          <span className={css.modelName}>{model.name}</span>
                          {model.description !== undefined && <span className={css.modelDescription}>{model.description}</span>}
                        </span>
                        <span className={css.modelCheck}>{selected ? <IconCheckOutlineRegular /> : null}</span>
                      </button>
                    )
                  })}
                </section>
              ))}
              {(directory?.groups ?? []).length === 0 && <div className={css.modelEmpty}>{t('panel.noModel')}</div>}
            </div>
          )}

          {pane === 'effort' && (
            <>
              {effortChoices.length === 0
                ? <div className={css.modelEmpty}>{t('panel.effort')}</div>
                : effortChoices.map((level) => {
                    const selected = effectiveEffort === level.effort
                    return (
                      <button
                        key={level.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={selected ? `${css.modelOption} ${css.modelOptionSelected}` : css.modelOption}
                        onClick={() => {
                          onSelect(selection.provider, selection.model, level.effort)
                          setOpen(false)
                        }}
                      >
                        <span className={css.modelOptionCopy}>
                          <span className={css.modelName}>{level.label}</span>
                        </span>
                        <span className={css.modelCheck}>{selected ? <IconCheckOutlineRegular /> : null}</span>
                      </button>
                    )
                  })}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** Main-conversation-style permission selector (Menu + compact trigger). */
function PermissionSelect(props: {
  permissions: SidechatPermissions | null
  preset: string
  onSelect: (preset: string) => void
  t: (key: SidechatLocaleKey) => string
  openSignal?: boolean
  onOpenConsumed?: () => void
}) {
  const { permissions, preset, onSelect, openSignal, onOpenConsumed } = props
  const [open, setOpen] = useState(false)
  const options = (permissions?.options ?? []).filter((o) => o.value !== 'custom')
  const current = options.find((o) => o.value === preset)
  const items = options.map((o) => ({ id: o.value, label: o.name }))

  // External open signal (the + command menu asks the selector to open).
  useEffect(() => {
    if (openSignal === true) {
      setOpen(true)
      onOpenConsumed?.()
    }
  }, [openSignal, onOpenConsumed])

  return (
    <Menu
      open={open}
      side="top"
      align="end"
      items={items}
      selectedId={preset}
      onSelect={(id) => { setOpen(false); onSelect(id) }}
      onClose={() => { setOpen(false) }}
      anchor={(
        <button
          type="button"
          className={css.modelSelectTrigger}
          aria-haspopup="menu"
          aria-expanded={open}
          title={current?.description}
          onClick={() => { setOpen(!open) }}
        >
          <span className={css.modelSelectLabel}>{current?.name ?? preset}</span>
          <IconChevronDownOutlineRegular />
        </button>
      )}
    />
  )
}

/**
 * The floating selection menu: listens to the document selection and shows
 * one or two buttons (start / continue), dispatching to the host API.
 */
function SelectionMenu(props: { store: SidechatStore; t: (key: SidechatLocaleKey) => string }) {
  const { anchor, current, panel, prefs } = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  const [local, setLocal] = useState<SelectionAnchor | null>(null)

  useEffect(() => {
    const compute = (): void => {
      const selection = window.getSelection()
      if (selection === null || selection.isCollapsed) {
        setLocal(null)
        return
      }
      const text = selection.toString().trim()
      if (text === '') {
        setLocal(null)
        return
      }
      const range = selection.getRangeAt(0)
      const node = range.startContainer
      const element = node.nodeType === 1 ? (node as Element) : node.parentElement
      if (element !== null && element.closest('input, textarea, [contenteditable="true"]') !== null) {
        setLocal(null)
        return
      }
      // Never offer "ask in side chat" for selections inside the side-chat panel
      // (those belong to the bring-back-to-main menu instead).
      if (element !== null && element.closest('[data-dsh-side-chat]') !== null) {
        setLocal(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setLocal(null)
        return
      }
      setLocal({ text, x: rect.left + rect.width / 2, y: rect.top })
    }
    const onMouseUp = (): void => { window.setTimeout(compute, 0) }
    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('selectionchange', compute)
    return () => {
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('selectionchange', compute)
    }
  }, [])

  const start = useCallback(() => {
    if (local === null || current === undefined) return
    const parentSessionId = current
    const text = local.text
    if (props.store.getSnapshot().accessPending) return
    const snap = props.store.getSnapshot().panel
    if (snap.parentSessionId !== parentSessionId) return
    if (prefs.sendImmediately) {
      const content: PromptContentPart[] = [
        { type: 'text', text },
        ...(prefs.defaultPrompt.trim() !== '' ? [{ type: 'text' as const, text: prefs.defaultPrompt.trim() }] : []),
      ]
      void api.start({
        parentSessionId,
        content,
        lookupEnabled: snap.lookup,
        syncEnabled: snap.sync,
        ...(snap.provider !== '' ? { provider: snap.provider } : {}),
        ...(snap.model !== '' ? { model: snap.model } : {}),
        ...(snap.effort !== '' ? { reasoningEffort: snap.effort } : {}),
      }).then((result) => {
        if (!result.ok) return
        const after = props.store.getSnapshot().panel
        if (after.parentSessionId !== parentSessionId) return
        props.store.openPanel(parentSessionId)
        props.store.setActive(result.value.childId)
        props.store.patch({
          provider: result.value.provider,
          model: result.value.model,
          effort: result.value.reasoningEffort ?? '',
          lookup: result.value.lookupEnabled,
          sync: result.value.syncEnabled,
        })
        void refreshList(props.store, parentSessionId)
        void refreshDirectory(props.store)
      })
    } else {
      // Stage the selection as an attachment; a new side chat is created on
      // send. Detach from any previously active child, but show the parent's
      // inherited model until the user picks one.
      props.store.openPanel(parentSessionId)
      props.store.patch({ attachment: text, activeChildId: null, messages: [], draft: '', provider: '', model: '', effort: '' })
      void api.inherit({ parentSessionId }).then((result) => {
        if (result.ok) {
          props.store.patch({
            provider: result.value.provider,
            model: result.value.model,
            effort: result.value.reasoningEffort ?? '',
          })
        }
      })
      void refreshDirectory(props.store)
    }
    setLocal(null)
  }, [local, current, prefs, props.store])

  const continueChat = useCallback(() => {
    if (local === null || current === undefined) return
    const parentSessionId = current
    const text = local.text
    const snapshot = props.store.getSnapshot()
    const active = snapshot.panel.activeChildId
    if (active === null || snapshot.accessPending || snapshot.panel.parentSessionId !== parentSessionId) return
    props.store.openPanel(parentSessionId)
    if (prefs.sendImmediately) {
      const content: PromptContentPart[] = [
        { type: 'text', text },
        ...(prefs.defaultPrompt.trim() !== '' ? [{ type: 'text' as const, text: prefs.defaultPrompt.trim() }] : []),
      ]
      setItemRunning(props.store, active, true)
      void api.followup({ childId: active, content, lookupEnabled: snapshot.panel.lookup, syncEnabled: snapshot.panel.sync }).then((result) => {
        if (!result.ok) props.store.patch({ error: result.error.message })
        void refreshList(props.store, parentSessionId)
        void refreshHistory(props.store, active)
      })
    } else {
      props.store.patch({ attachment: text })
    }
    setLocal(null)
  }, [local, current, prefs, props.store])

  if (local === null || current === undefined) return null
  const hasActive = panel.activeChildId !== null
  return (
    <div className={css.selectionMenu} style={{ left: local.x, top: local.y - 46 }}>
      <button type="button" className={css.selectionButton} onClick={start}>{props.t('ask.new')}</button>
      {hasActive && <button type="button" className={css.selectionButton} onClick={continueChat}>{props.t('ask.continue')}</button>}
    </div>
  )
}

/**
 * The floating bring-back-to-main menu: listens to the document selection and,
 * when the selection is inside an assistant reply in the side-chat panel, shows
 * two actions — "insert directly" and "summarize then insert" — both appending
 * into the main composer without sending.
 */
function BringBackMenu(props: {
  store: SidechatStore
  t: (key: SidechatLocaleKey) => string
  bringToMain: (text: string) => Promise<boolean>
  summarizeBring: (text: string) => Promise<boolean>
}) {
  const [local, setLocal] = useState<SelectionAnchor | null>(null)
  const [summarizing, setSummarizing] = useState(false)

  useEffect(() => {
    const compute = (): void => {
      const selection = window.getSelection()
      if (selection === null || selection.isCollapsed) {
        setLocal(null)
        return
      }
      const text = selection.toString().trim()
      if (text === '') {
        setLocal(null)
        return
      }
      const range = selection.getRangeAt(0)
      const node = range.startContainer
      const element = node.nodeType === 1 ? (node as Element) : node.parentElement
      if (element !== null && element.closest('input, textarea, [contenteditable="true"]') !== null) {
        setLocal(null)
        return
      }
      if (element === null || element.closest('[data-sidechat-role="assistant"]') === null) {
        setLocal(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setLocal(null)
        return
      }
      setLocal({ text, x: rect.left + rect.width / 2, y: rect.top })
    }
    const onMouseUp = (): void => { window.setTimeout(compute, 0) }
    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('selectionchange', compute)
    return () => {
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('selectionchange', compute)
    }
  }, [])

  if (local === null) return null

  const summarize = async (): Promise<void> => {
    setSummarizing(true)
    const ok = await props.summarizeBring(local.text)
    setSummarizing(false)
    if (!ok) props.store.patch({ error: props.t('insert.summarizeFailed') })
    else setLocal(null)
  }

  return (
    <div className={css.selectionMenu} style={{ left: local.x, top: local.y - 46 }}>
      <button
        type="button"
        className={css.selectionButton}
        onClick={() => {
          void props.bringToMain(local.text).then((ok) => {
            if (!ok) props.store.patch({ error: props.t('insert.failed') })
            else setLocal(null)
          })
        }}
      >
        {props.t('insert.direct')}
      </button>
      <button type="button" className={css.selectionButton} disabled={summarizing} onClick={() => { void summarize() }}>
        {summarizing ? props.t('insert.summarizing') : props.t('insert.summarize')}
      </button>
    </div>
  )
}

/**
 * Floating entry shown while the panel is closed and the main conversation has
 * a pending question dialog. It anchors beside the dialog's header (without
 * covering its text) and disappears once clicked (the panel opens instead).
 */
function QuestionFab(props: {
  store: SidechatStore
  t: (key: SidechatLocaleKey) => string
  onOpen: () => void
}) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    let raf = 0
    let missing = 0
    const tick = (): void => {
      const el = document.querySelector<HTMLElement>('[data-question-key], [data-approval-key]')
      if (el === null) {
        missing += 1
        // A brief grace period covers the initial render; if the dialog stays
        // absent, clear the tracked question so this entry disappears too.
        if (missing > 30) {
          props.store.setMainQuestion(null)
          return
        }
        setPos(null)
        raf = requestAnimationFrame(tick)
        return
      }
      missing = 0
      // The dialog's header (its title/eyebrow block) is the anchor. Newer DSH
      // wraps it as `section > header` inside the data-question frame, so locate
      // the `header` tag generically (older builds had it as the first child).
      const header = el.querySelector<HTMLElement>('header') ?? (el.firstElementChild as HTMLElement | null) ?? el
      const rect = header.getBoundingClientRect()
      const size = 32
      const left = Math.min(rect.right + 8, window.innerWidth - size - 8)
      const top = rect.top + rect.height / 2
      setPos({ left, top })
      raf = requestAnimationFrame(tick)
    }
    tick()
    return () => { cancelAnimationFrame(raf) }
  }, [props.store])

  const style: CSSProperties = pos !== null
    ? { left: pos.left, top: pos.top, transform: 'translateY(-50%)' }
    : { left: '50%', bottom: 160, transform: 'translateX(-50%)' }

  return (
    <Tooltip label={props.t('question.openHint')} side="top">
      <button
        type="button"
        className={css.questionFab}
        style={style}
        aria-label={props.t('question.openHint')}
        onClick={props.onOpen}
      >
        <IconPanelLeftOutlineRegular size={16} />
        <span className={css.questionFabDot} />
      </button>
    </Tooltip>
  )
}

/** Panel width bounds. The panel never takes more than ~40% of the window and
 * never squeezes the main chat below a usable minimum — so the panel adapts to
 * whatever resolution / zoom the browser window is at. */
const PANEL_MIN_WIDTH = 280
const PANEL_MAX_WIDTH = 720
const PANEL_DEFAULT_WIDTH = 360
const MAIN_CHAT_MIN_WIDTH = 480
/** localStorage key remembering the last panel width across reloads. */
const PANEL_WIDTH_KEY = 'dsh-side-chat.panelWidth'

/** Right-sidebar dock identity (kind is the `openTab` discriminator; id keys the body seat). */
const SIDEBAR_TAB_ID = 'dsh-side-chat-plus/side-chat'
const SIDEBAR_TAB_KIND = 'side-chat'

/** The viewport-aware maximum panel width for the current window. */
function panelCap(): number {
  const vw = window.innerWidth
  return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, vw * 0.4, vw - MAIN_CHAT_MIN_WIDTH))
}

/** The last user-chosen width, if any (re-clamped to the viewport on load). */
function savedPanelWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTH_KEY)
    if (raw === null) return null
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

/** The side-chat panel body. */
function SidechatPanel(props: {
  store: SidechatStore
  t: (key: SidechatLocaleKey) => string
  formatDuration: (ms: number) => string
  bringToMain: (text: string) => Promise<boolean>
  summarizeBring: (text: string) => Promise<boolean>
  askSidechat: (text: string) => Promise<boolean>
  askSidechatNew: (text: string) => Promise<boolean>
  /** Render inside the built-in right sidebar's tab pane (no floating chrome). */
  embedded?: boolean
  /** A built-in sidebar overlay (fullscreen preview / floating panel) owns the viewport: hide this panel. */
  conflictHidden?: boolean
}) {
  const { panel, mainQuestion, dismissedQuestionIds, accessPending } = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const markdownLabels = useMemo(() => ({
    code: { copyLabel: props.t('panel.copy'), copiedLabel: props.t('panel.copied') },
    footnotes: props.t('panel.footnotes'),
  }), [props.t])
  const attachmentRailLabels = useMemo(() => ({
    group: props.t('image.railGroup'),
    open: props.t('image.railOpen'),
    scrollLeft: props.t('image.railScrollLeft'),
    scrollRight: props.t('image.railScrollRight'),
  }), [props.t])
  const messageImageLabels = useMemo(() => ({
    image: props.t('image.label'),
    open: props.t('image.open'),
    openNamed: (name: string): string => name,
    loading: props.t('image.loading'),
    loadFailed: props.t('image.loadFailed'),
    lightbox: { dialog: props.t('image.lightboxDialog'), close: props.t('image.close') },
  }), [props.t])
  const dropOverlayLabels = useMemo(() => ({
    title: props.t('image.dropTitle'),
    desc: props.t('image.dropDesc'),
  }), [props.t])
  // Width starts at the user's last choice when it fits the current window,
  // otherwise adapts to the viewport (small screens get a smaller default).
  const [width, setWidth] = useState(() => {
    const base = savedPanelWidth() ?? PANEL_DEFAULT_WIDTH
    return Math.max(PANEL_MIN_WIDTH, Math.min(panelCap(), base))
  })
  const [collapsed, setCollapsed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [dragActive, setDragActive] = useState(false)
  const [lightbox, setLightbox] = useState<ComposerAttachment | null>(null)
  const [limits, setLimits] = useState<{ mediaTypes: string[]; maxImageBytes: number; maxImagesPerMessage: number; maxMessageImageBytes: number; maxImagePixels: number; maxImageDimension?: number } | null>(null)
  /** Index of the assistant message whose "summarize then insert" is in flight. */
  const [summarizingIndex, setSummarizingIndex] = useState<number | null>(null)
  /** Which question-dialog item is being brought into the side chat ('all' or an option label). */
  const [bringingKey, setBringingKey] = useState<string | null>(null)
  /** Whether the question-dialog list is collapsed (headers only). */
  const [questionCollapsed, setQuestionCollapsed] = useState(false)

  // Auto-expand the panel whenever a side chat is started or activated, so
  // starting from a collapsed panel still reveals the conversation.
  useEffect(() => {
    if (panel.open && panel.activeChildId !== null) setCollapsed(false)
  }, [panel.open, panel.activeChildId])

  // Open (and expand) the panel to show the pending question dialog.
  const openQuestionPanel = useCallback(() => {
    props.store.openPanel(panel.parentSessionId)
    setCollapsed(false)
  }, [props.store, panel.parentSessionId])

  /** Assemble one question + all its options into a prompt. */
  const buildAllText = (q: SideQuestionItem): string => {
    const lines: string[] = []
    if (q.header !== undefined && q.header !== '') lines.push(`【${q.header}】`)
    lines.push(q.question)
    if (q.detail !== undefined && q.detail !== '') lines.push(q.detail)
    const options = q.options ?? []
    if (options.length > 0) {
      lines.push(props.t('question.options'))
      for (const o of options) {
        lines.push(`- ${o.label}${o.description !== undefined && o.description !== '' ? ` — ${o.description}` : ''}`)
      }
    }
    lines.push(props.t('question.allPrompt'))
    return lines.join('\n')
  }

  /** Assemble one question + one specific option into a prompt. */
  const buildOneText = (q: SideQuestionItem, o: SideQuestionOption): string => {
    const lines: string[] = []
    if (q.header !== undefined && q.header !== '') lines.push(`【${q.header}】`)
    lines.push(q.question)
    if (q.detail !== undefined && q.detail !== '') lines.push(q.detail)
    lines.push(`${props.t('question.option')}：${o.label}${o.description !== undefined && o.description !== '' ? ` — ${o.description}` : ''}`)
    lines.push(props.t('question.onePrompt'))
    return lines.join('\n')
  }

  const bringQuestionText = (text: string, key: string, useNew: boolean): void => {
    setBringingKey(key)
    const fn = useNew ? props.askSidechatNew : props.askSidechat
    void fn(text).then((ok) => {
      setBringingKey(null)
      if (!ok) props.store.patch({ error: props.t('question.failed') })
    })
  }

  const activeItem = panel.items.find((i) => i.childId === panel.activeChildId)
  const activeRunning = activeItem?.running ?? false
  const [anchor, setAnchor] = useState<number | null>(null)

  useEffect(() => {
    if (props.embedded) return
    const w = panel.open && !collapsed && !props.conflictHidden ? `${width}px` : '0px'
    document.documentElement.style.setProperty('--dsh-subchat-width', w)
    return () => { document.documentElement.style.setProperty('--dsh-subchat-width', '0px') }
  }, [props.embedded, panel.open, collapsed, width, props.conflictHidden])

  // Re-adapt the panel width when the window is resized: if the viewport
  // shrinks (smaller window, different monitor, higher zoom), the panel is
  // clamped to the new cap and the layout margin follows via the effect above.
  useEffect(() => {
    const onResize = (): void => {
      setWidth((w) => Math.min(w, panelCap()))
    }
    window.addEventListener('resize', onResize)
    return () => { window.removeEventListener('resize', onResize) }
  }, [])

  // Remember the width across reloads; on the next load it is re-clamped to
  // whatever window is present then.
  useEffect(() => {
    try {
      window.localStorage.setItem(PANEL_WIDTH_KEY, String(width))
    } catch {
      // Storage unavailable (private mode etc.) — the width just won't persist.
    }
  }, [width])

  // Lazy-load the model/permission directory whenever the panel is open but the
  // directory has not hydrated yet (covers page reload + continue + direct open).
  useEffect(() => {
    if (panel.open && panel.directory === null) {
      void refreshDirectory(props.store)
    }
  }, [panel.open, panel.directory, props.store])

  useEffect(() => {
    if (activeRunning) {
      if (anchor === null) setAnchor(activeItem?.runningSince ?? Date.now())
    } else if (anchor !== null) {
      setAnchor(null)
    }
  }, [activeRunning, activeItem?.runningSince, anchor])

  useEffect(() => {
    if (!activeRunning) return
    const id = window.setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { window.clearInterval(id) }
  }, [activeRunning])

  useEffect(() => {
    const el = scrollRef.current
    if (el !== null) el.scrollTop = el.scrollHeight
  }, [panel.messages.length, panel.activeChildId])

  useEffect(() => {
    if (!panel.open || panel.activeChildId === null) return
    const tick = (): void => {
      const snap = props.store.getSnapshot().panel
      const childId = snap.activeChildId
      if (childId === null) return
      void refreshList(props.store, snap.parentSessionId)
      void refreshHistory(props.store, childId)
    }
    tick()
    const id = window.setInterval(tick, 1200)
    return () => { window.clearInterval(id) }
  }, [panel.open, panel.activeChildId, props.store])

  const send = useCallback(() => {
    const initial = props.store.getSnapshot().panel
    if (props.store.getSnapshot().accessPending) return
    const draft = initial.draft.trim()
    const attachment = initial.attachment === null ? '' : initial.attachment
    const text = attachment === '' ? draft : (draft === '' ? attachment : `${attachment}\n\n${draft}`)
    void serializeImages(initial.attachments).then((imageParts) => {
      const latest = props.store.getSnapshot().panel
      if (props.store.getSnapshot().accessPending || latest.activeChildId !== initial.activeChildId || latest.parentSessionId !== initial.parentSessionId) return
      const content: PromptContentPart[] = [...imageParts, ...(text === '' ? [] : [{ type: 'text', text }] as PromptContentPart[])]
      if (content.length === 0) return
      const toRelease = latest.attachments
      props.store.patch({ draft: '', attachment: null, attachments: [] })
      toRelease.forEach(releaseDraftImage)

      if (latest.activeChildId === null) {
        void api.start({
          parentSessionId: latest.parentSessionId,
          content,
          lookupEnabled: latest.lookup,
          syncEnabled: latest.sync,
          ...(latest.provider !== '' ? { provider: latest.provider } : {}),
          ...(latest.model !== '' ? { model: latest.model } : {}),
          ...(latest.effort !== '' ? { reasoningEffort: latest.effort } : {}),
          ...(latest.preset !== '' ? { preset: latest.preset } : {}),
        }).then((result) => {
          if (!result.ok) {
            props.store.patch({ error: result.error.message })
            return
          }
          const after = props.store.getSnapshot().panel
          if (after.parentSessionId !== latest.parentSessionId || after.activeChildId !== initial.activeChildId) return
          props.store.setActive(result.value.childId)
          props.store.patch({
            provider: result.value.provider,
            model: result.value.model,
            effort: result.value.reasoningEffort ?? '',
            lookup: result.value.lookupEnabled,
            sync: result.value.syncEnabled,
          })
          void refreshList(props.store, latest.parentSessionId)
          void refreshDirectory(props.store)
        })
        return
      }

      const childId = latest.activeChildId
      setItemRunning(props.store, childId, true)
      void api.followup({ childId, content, lookupEnabled: latest.lookup, syncEnabled: latest.sync }).then((result) => {
        if (!result.ok) {
          setItemRunning(props.store, childId, false)
          props.store.patch({ error: result.error.message })
        }
        void refreshList(props.store, latest.parentSessionId)
        void refreshHistory(props.store, childId)
      })
    }).catch((error: unknown) => {
      props.store.patch({ error: error instanceof Error ? error.message : String(error) })
    })
  }, [props.store])

  const stop = useCallback(() => {
    if (panel.activeChildId === null) return
    const childId = panel.activeChildId
    setItemRunning(props.store, childId, false)
    void api.stop({ childId }).then(() => {
      void refreshList(props.store, panel.parentSessionId)
      void refreshHistory(props.store, childId)
    })
  }, [panel, props.store])

  const updateParentAccess = useCallback((lookupEnabled: boolean, syncEnabled: boolean) => {
    if (props.store.getSnapshot().accessPending) return
    const childId = panel.activeChildId
    const nextSync = lookupEnabled && syncEnabled
    if (childId === null) {
      props.store.patch({ lookup: lookupEnabled, sync: nextSync })
      return
    }
    const revision = ++accessMutationRevision
    props.store.patch({ lookup: lookupEnabled, sync: nextSync })
    props.store.setAccessPending(true)
    void api.setParentAccess({ childId, lookupEnabled, syncEnabled: nextSync }).then((result) => {
      if (accessMutationRevision !== revision) return
      accessMutationRevision += 1
      if (result.ok) props.store.unconfirmedAccess.delete(childId)
      else props.store.unconfirmedAccess.add(childId)
      const access = result.ok ? result.value : { lookupEnabled: false, syncEnabled: false }
      props.store.updatePanelForSession(panel.parentSessionId, (target) => {
        const patch: Partial<PanelState> = {}
        if (target.activeChildId === childId) {
          Object.assign(patch, { lookup: access.lookupEnabled, sync: access.syncEnabled })
          patch.error = result.ok ? null : props.t('panel.accessUnconfirmed') + ' ' + result.error.message
        }
        patch.items = target.items.map((item) => item.childId === childId
          ? { ...item, lookupEnabled: access.lookupEnabled, syncEnabled: access.syncEnabled }
          : item)
        return patch
      })
      props.store.setAccessPending(false)
      if (result.ok) void refreshList(props.store, panel.parentSessionId)
    })
  }, [panel.activeChildId, panel.parentSessionId, props.store, props.t])

  const onModelSelect = useCallback((provider: string, model: string, effort?: string) => {
    // Always update the panel selection; only a live child can receive the
    // selection immediately (staged mode applies it at creation instead).
    props.store.patch({ provider, model, effort: effort ?? '' })
    if (panel.activeChildId !== null) {
      void api.selectModel({ childId: panel.activeChildId, provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
    }
  }, [panel.activeChildId, props.store])

  const onPresetChange = useCallback((value: string) => {
    if (value === 'custom' || value === '') return
    props.store.patch({ preset: value })
    if (panel.activeChildId !== null) {
      void api.selectPermission({ childId: panel.activeChildId, presetName: value }).then((result) => {
        if (!result.ok) props.store.patch({ error: result.error.message })
      })
    }
  }, [panel.activeChildId, props.store])

  const dispose = useCallback(() => {
    if (panel.activeChildId === null) return
    const childId = panel.activeChildId
    void api.dispose({ childId }).then(() => {
      void refreshList(props.store, panel.parentSessionId)
      props.store.patch({ activeChildId: null, messages: [] })
    })
  }, [panel, props.store])

  /** Delete one side chat from the list. */
  const disposeItem = useCallback((childId: string) => {
    void api.dispose({ childId }).then(() => {
      void refreshList(props.store, panel.parentSessionId)
      if (panel.activeChildId === childId) {
        props.store.patch({ activeChildId: null, messages: [] })
      }
    })
  }, [panel.activeChildId, panel.parentSessionId, props.store])

  /** Delete every side chat of this conversation at once. */
  const disposeAll = useCallback(() => {
    const ids = panel.items.map((i) => i.childId)
    if (ids.length === 0) return
    void Promise.all(ids.map((id) => api.dispose({ childId: id }))).then(() => {
      void refreshList(props.store, panel.parentSessionId)
      props.store.patch({ activeChildId: null, messages: [] })
    })
  }, [panel.items, panel.parentSessionId, props.store])

  const startResize = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = width
    const onMove = (ev: globalThis.MouseEvent): void => {
      setWidth(Math.max(PANEL_MIN_WIDTH, Math.min(panelCap(), startWidth + (startX - ev.clientX))))
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [width])

  const intakeImages = useCallback((files: File[]) => {
    if (files.length === 0) return
    const images = files.filter((f) => f.type.startsWith('image/'))
    if (images.length === 0) {
      props.store.patch({ error: props.t('image.unsupported') })
      return
    }
    void (async () => {
      try {
        if (limits !== null) {
          if (images.some((f) => !limits.mediaTypes.includes(f.type))) {
            props.store.patch({ error: props.t('image.unsupported') })
            return
          }
          if (panel.attachments.length + images.length > limits.maxImagesPerMessage) {
            props.store.patch({ error: props.t('image.tooMany') })
            return
          }
          if (images.some((f) => f.size > limits.maxImageBytes)) {
            props.store.patch({ error: props.t('image.fileTooLarge') })
            return
          }
          // DSH 0.1.6 added a per-image intrinsic width/height ceiling; older
          // lines omit it. Decoding is async, so this check is awaited rather
          // than folded into the size-type ones above.
          const maxDimension = limits.maxImageDimension
          if (typeof maxDimension === 'number' && maxDimension > 0) {
            for (const file of images) {
              const size = await imageSize(file)
              if (size !== null && (size.width > maxDimension || size.height > maxDimension)) {
                props.store.patch({ error: props.t('image.dimensionTooLarge') })
                return
              }
            }
          }
        }
        const created = createDraftImages(images)
        props.store.patch({ attachments: [...panel.attachments, ...created], error: null })
      } catch (error) {
        props.store.patch({ error: error instanceof Error ? error.message : String(error) })
      }
    })()
  }, [limits, panel.attachments, props.store, props.t])

  // Load the deployment image policy once (fast-path checks mirror the host).
  useEffect(() => {
    void api.limits().then((result) => {
      if (result.ok) setLimits(result.value)
    })
  }, [])

  // Full-page file drag: track enter/leave depth and accept image drops.
  useEffect(() => {
    if (!panel.open || collapsed) return
    const dragDepth = { value: 0 }
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false
    const reset = (): void => { dragDepth.value = 0; setDragActive(false) }
    const onDragEnter = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      event.preventDefault()
      dragDepth.value += 1
      setDragActive(true)
    }
    const onDragOver = (event: DragEvent): void => {
      if (!hasFiles(event) || event.dataTransfer === null) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      dragDepth.value = Math.max(0, dragDepth.value - 1)
      if (dragDepth.value === 0) setDragActive(false)
    }
    const onDrop = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      event.preventDefault()
      reset()
      intakeImages([...event.dataTransfer?.files ?? []])
    }
    document.addEventListener('dragenter', onDragEnter)
    document.addEventListener('dragover', onDragOver)
    document.addEventListener('dragleave', onDragLeave)
    document.addEventListener('drop', onDrop)
    window.addEventListener('dragend', reset)
    return () => {
      document.removeEventListener('dragenter', onDragEnter)
      document.removeEventListener('dragover', onDragOver)
      document.removeEventListener('dragleave', onDragLeave)
      document.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', reset)
    }
  }, [panel.open, collapsed, intakeImages])

  const onPaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.items).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((f): f is File => f !== null)
    if (files.length === 0) return
    e.preventDefault()
    intakeImages(files)
  }, [intakeImages])

  const removeImage = useCallback((id: string) => {
    const target = panel.attachments.find((a) => a.id === id)
    if (target !== undefined) releaseDraftImage(target)
    props.store.patch({ attachments: panel.attachments.filter((a) => a.id !== id) })
  }, [panel.attachments, props.store])

  // Load one durable image's bytes → object URL for history rendering.
  const imageLoader: ImageLoader = useCallback(async (ref) => {
    const result = await api.attachment({ childId: panel.activeChildId ?? '', attachmentId: ref.attachmentId })
    if (!result.ok) throw new Error(result.error.message)
    return base64ObjectUrl(result.value.mediaType, result.value.data)
  }, [panel.activeChildId])

  // The pending-question entry floats in the portal (SideChatShell), where it is
  // mounted in both modes; only the floating-mode collapsed handle still lives
  // here, next to the collapsed state it belongs to.
  if (!props.embedded) {
    if (!panel.open) return null

    if (collapsed) {
      // Collapsed but a question dialog is pending: keep the floating entry so it
      // can still be opened from beside the dialog (not just the collapsed handle).
      if (mainQuestion !== null) {
        return <QuestionFab store={props.store} t={props.t} onOpen={openQuestionPanel} />
      }
      // Collapsed handle: a floating round button on the right edge.
      return (
        <Tooltip label={props.t('panel.expand')} side="bottom">
          <button type="button" className={css.collapsedHandle} onClick={() => { setCollapsed(false) }}>
            <IconPanelLeftOutlineRegular size={16} />
          </button>
        </Tooltip>
      )
    }
  }

  const elapsedMs = anchor === null ? 0 : Math.max(0, now - anchor)
  const showClock = elapsedMs >= 15000

  const panelClass = props.embedded
    ? `${css.panel} ${css.panelEmbedded}`
    : `${css.panel}${props.conflictHidden ? ` ${css.panelConflictHidden}` : ''}`

  return (
    <div
      className={panelClass}
      style={props.embedded ? undefined : { width }}
      data-sidechat-panel={props.embedded ? 'embedded' : 'floating'}
    >
      {!props.embedded && <div className={css.panelResize} onMouseDown={startResize} />}
      {!props.embedded && (
        <div className={css.panelHeader}>
          <span className={css.panelTitle}>{props.t('panel.title')}</span>
          <div className={css.panelHeaderActions}>
            <Tooltip label={props.t('panel.collapse')} side="bottom">
              <button type="button" className={css.panelIconButton} onClick={() => { setCollapsed(true) }}>
                <IconPanelLeftOutlineRegular size={16} />
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      {mainQuestion !== null && (() => {
        const visible = mainQuestion.filter((q) => !dismissedQuestionIds.includes(q.id))
        if (visible.length === 0) return null
        return (
          <div className={css.questionBlock}>
            <div className={css.questionBlockActions}>
              <button
                type="button"
                className={css.questionToggle}
                onClick={() => { setQuestionCollapsed(!questionCollapsed) }}
              >
                {questionCollapsed ? props.t('question.expand') : props.t('question.collapse')}
              </button>
              <button
                type="button"
                className={css.questionDeleteAll}
                onClick={() => { props.store.dismissAllQuestions(visible.map((q) => q.id)) }}
              >
                {props.t('question.deleteAll')}
              </button>
            </div>
            {visible.map((q) => {
              if (questionCollapsed) {
                return (
                  <div key={q.id} className={`${css.questionItem} ${css.questionItemCollapsed}`}>
                    <span className={css.questionHeaderText}>{q.header ?? q.question}</span>
                  </div>
                )
              }
              const options = q.options ?? []
              return (
                <div key={q.id} className={css.questionItem}>
                  <div className={css.questionHeader}>
                    <span className={css.questionHeaderText}>{q.header ?? q.question}</span>
                    <div className={css.questionHeaderActions}>
                      <button
                        type="button"
                        className={css.questionBringButton}
                        disabled={bringingKey !== null}
                        onClick={() => { bringQuestionText(buildAllText(q), `newall:${q.id}`, true) }}
                      >
                        {bringingKey === `newall:${q.id}` ? props.t('question.bringing') : props.t('question.bringAllNew')}
                      </button>
                      <button
                        type="button"
                        className={css.questionBringButton}
                        disabled={bringingKey !== null}
                        onClick={() => { bringQuestionText(buildAllText(q), `all:${q.id}`, false) }}
                      >
                        {bringingKey === `all:${q.id}` ? props.t('question.bringing') : props.t('question.bringAll')}
                      </button>
                      <button
                        type="button"
                        className={css.questionDelete}
                        aria-label={props.t('question.delete')}
                        title={props.t('question.delete')}
                        onClick={() => { props.store.dismissQuestion(q.id) }}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                  <div className={css.questionBody}>{q.question}</div>
                  {q.detail !== undefined && q.detail !== '' && <div className={css.questionDetail}>{q.detail}</div>}
                  {options.map((o) => {
                    const key = `${q.id}:${o.label}`
                    return (
                      <div key={o.label} className={css.questionOption}>
                        <span className={css.questionOptionText}>
                          <span className={css.questionOptionLabel}>{o.label}</span>
                          {o.description !== undefined && o.description !== '' && <span className={css.questionOptionDesc}> — {o.description}</span>}
                        </span>
                        <button
                          type="button"
                          className={css.questionBringButton}
                          disabled={bringingKey !== null}
                          onClick={() => { bringQuestionText(buildOneText(q, o), `new:${key}`, true) }}
                        >
                          {bringingKey === `new:${key}` ? props.t('question.bringing') : props.t('question.bringOneNew')}
                        </button>
                        <button
                          type="button"
                          className={css.questionBringButton}
                          disabled={bringingKey !== null}
                          onClick={() => { bringQuestionText(buildOneText(q, o), key, false) }}
                        >
                          {bringingKey === key ? props.t('question.bringing') : props.t('question.bringOne')}
                        </button>
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>
        )
      })()}

      <div className={css.panelList}>
        {panel.items.length === 0
          ? <div className={css.panelEmpty}>{props.t('panel.empty')}</div>
          : (
              <>
                <div className={css.panelListActions}>
                  <button type="button" className={css.panelListDeleteAll} onClick={disposeAll}>
                    {props.t('panel.deleteAll')}
                  </button>
                </div>
                {panel.items.map((item) => (
                  <div key={item.childId} className={css.panelListItemRow}>
                    <button
                      type="button"
                      className={`${css.panelListItem} ${item.childId === panel.activeChildId ? css.panelListItemActive : ''}`}
                      onClick={() => { props.store.setActive(item.childId); void refreshHistory(props.store, item.childId) }}
                    >
                      <span className={css.panelListItemDot} data-running={item.running ? '1' : undefined} />
                      <span className={css.panelListItemLabel}>{item.childId}</span>
                    </button>
                    <button
                      type="button"
                      className={css.panelListItemRemove}
                      aria-label={props.t('panel.delete')}
                      title={props.t('panel.delete')}
                      onClick={() => { disposeItem(item.childId) }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </>
            )}
      </div>

      <div className={css.panelTranscript} ref={scrollRef}>
        {panel.messages.map((message, index) => {
          const textBlocks = message.blocks.filter((b) => b.type === 'text')
          const imageBlocks = message.blocks.filter((b) => b.type === 'image')
          const reasoningBlocks = message.blocks.filter((b) => b.type === 'reasoning')
          const text = textBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
          const images = imageBlocks.map((b) => (b.type === 'image' ? { attachment: b.ref } : null)).filter((x): x is { attachment: SidechatImageRef } => x !== null)
          if (message.role === 'user') {
            return (
              <div key={index} className={css.messageUser}>
                {text !== '' && <span className={css.messageUserText}>{text}</span>}
                {images.length > 0 && (
                  <ImageGallery images={images.map((image) => image.attachment)} load={imageLoader} align="end" labels={messageImageLabels} />
                )}
              </div>
            )
          }
          return (
            <div key={index} className={css.messageAssistant} data-sidechat-role="assistant">
              {reasoningBlocks.map((block, rIndex) => (
                <ReasoningRow key={rIndex} text={block.type === 'reasoning' ? block.text : ''} t={props.t} />
              ))}
              {text !== '' && <MarkdownText text={text} labels={markdownLabels} />}
              {text !== '' && (
                <div className={css.messageActions}>
                  <button
                    type="button"
                    className={css.messageInsertButton}
                    onClick={() => {
                      void props.bringToMain(text).then((ok) => {
                        if (!ok) props.store.patch({ error: props.t('insert.failed') })
                      })
                    }}
                  >
                    {props.t('insert.direct')}
                  </button>
                  <button
                    type="button"
                    className={css.messageInsertButton}
                    disabled={summarizingIndex === index}
                    onClick={() => {
                      setSummarizingIndex(index)
                      void props.summarizeBring(text).then((ok) => {
                        setSummarizingIndex(null)
                        if (!ok) props.store.patch({ error: props.t('insert.summarizeFailed') })
                      })
                    }}
                  >
                    {summarizingIndex === index ? props.t('insert.summarizing') : props.t('insert.summarize')}
                  </button>
                </div>
              )}
            </div>
          )
        })}
        {activeRunning && (
          <div className={css.panelRunning} role="status" aria-live="polite">
            <span className={css.panelRunningDot} />
            <span>{props.t('panel.running')}</span>
            {showClock && <span className={css.panelRunningClock}>{props.formatDuration(elapsedMs)}</span>}
          </div>
        )}
        {panel.error !== null && <div className={css.panelError}>{props.t('panel.error')}: {panel.error}</div>}
      </div>

      <div className={css.panelComposer}>
        {panel.attachment !== null && (
          <div className={css.panelAttachment}>
            <span className={css.panelAttachmentText}>{panel.attachment}</span>
            <button type="button" className={css.panelAttachmentRemove} onClick={() => { props.store.patch({ attachment: null }) }}>×</button>
          </div>
        )}
        {panel.attachments.length > 0 && (
          <div className={css.panelAttachmentRail}>
            <AttachmentRail
              items={panel.attachments.map((a) => ({ id: a.id, previewUrl: a.previewUrl, alt: a.file.name || props.t('image.label'), removeLabel: props.t('image.remove') }))}
              labels={attachmentRailLabels}
              onOpen={(item) => { const a = panel.attachments.find((x) => x.id === item.id); if (a !== undefined) setLightbox(a) }}
              onRemove={(item) => { removeImage(item.id) }}
            />
          </div>
        )}
        <textarea
          className={css.panelTextarea}
          placeholder={props.t('panel.input.placeholder')}
          value={panel.draft}
          onChange={(e) => { props.store.patch({ draft: e.target.value }) }}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        <div className={css.panelToolbar}>
          <ModelSelect
            directory={panel.directory}
            selection={{ provider: panel.provider, model: panel.model, effort: panel.effort }}
            onSelect={onModelSelect}
            t={props.t}
          />
          <PermissionSelect
            permissions={panel.permissions}
            preset={panel.preset}
            onSelect={onPresetChange}
            t={props.t}
          />
          <Tooltip label={activeRunning ? props.t('panel.stop') : props.t('panel.send')} side="top" delayMs={500}>
            <button
              type="button"
              className={css.primary}
              aria-label={activeRunning ? props.t('panel.stop') : props.t('panel.send')}
              disabled={accessPending && !activeRunning}
              onClick={activeRunning ? stop : send}
            >
              {activeRunning ? <IconStopFillRegular size={16} /> : <IconSendOutlineRegular size={16} />}
            </button>
          </Tooltip>
        </div>

        <label className={css.panelLookup}>
          <input
            type="checkbox"
            checked={panel.lookup}
            disabled={accessPending}
            onChange={(e) => { updateParentAccess(e.target.checked, e.target.checked && panel.sync) }}
          />
          <span>{props.t('panel.lookup')}</span>
        </label>
        <label className={css.panelLookup} title={props.t('panel.syncDesc')}>
          <input
            type="checkbox"
            checked={panel.sync}
            disabled={accessPending || !panel.lookup}
            onChange={(e) => { updateParentAccess(panel.lookup, e.target.checked) }}
          />
          <span>{props.t('panel.sync')}</span>
        </label>
      </div>

      <div className={css.panelFooter}>
        <button type="button" className={css.panelDispose} onClick={dispose}>{props.t('panel.dispose')}</button>
      </div>

      {dragActive && <DropOverlay disabled={false} labels={dropOverlayLabels} />}
      {lightbox !== null && (
        <ImageLightbox
          src={lightbox.previewUrl}
          alt={lightbox.file.name || props.t('image.label')}
          labels={{ dialog: props.t('image.lightboxDialog'), close: props.t('image.close') }}
          onClose={() => { setLightbox(null) }}
        />
      )}
    </div>
  )
}

/** The "Side chat" settings section (two switches + a prompt textarea). */
/** Dock-mode body: the side-chat panel embedded in the built-in right sidebar's tab pane. */
function EmbeddedSidechatPanel(props: {
  store: SidechatStore
  t: (key: SidechatLocaleKey) => string
  formatDuration: (ms: number) => string
  bringToMain: (text: string) => Promise<boolean>
  summarizeBring: (text: string) => Promise<boolean>
  askSidechat: (text: string) => Promise<boolean>
  askSidechatNew: (text: string) => Promise<boolean>
}) {
  // The tab seat only mounts for the current session, so the shared store's
  // current-conversation state is the right one to draw.
  return (
    <SidechatPanel
      embedded
      store={props.store}
      t={props.t}
      formatDuration={props.formatDuration}
      bringToMain={props.bringToMain}
      summarizeBring={props.summarizeBring}
      askSidechat={props.askSidechat}
      askSidechatNew={props.askSidechatNew}
    />
  )
}

/** The portalled shell: floating menus + the panel, switching on prefs.panelHome. */
/**
 * The dock surface, guarded independently: it renders inside the host's
 * right-sidebar tab, so a drifted platform module must not take that sidebar
 * down with it.
 */
function DockPanel(props: Parameters<typeof EmbeddedSidechatPanel>[0]) {
  return (
    <SidechatErrorBoundary label="dock">
      <EmbeddedSidechatPanel {...props} />
    </SidechatErrorBoundary>
  )
}

function SideChatShell(props: {
  store: SidechatStore
  t: (key: SidechatLocaleKey) => string
  formatDuration: (ms: number) => string
  bringToMain: (text: string) => Promise<boolean>
  summarizeBring: (text: string) => Promise<boolean>
  askSidechat: (text: string) => Promise<boolean>
  askSidechatNew: (text: string) => Promise<boolean>
}) {
  const snap = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  const [builtinOverlay, setBuiltinOverlay] = useState(false)

  // While the built-in right sidebar actually shows its panel (docked, fullscreen
  // or a floated pane), the floating side-chat panel would sit on top of it: yield
  // — slide the side chat away and drop its layout margin until the built-in panel
  // is closed again. Docked mode shares the sidebar instead, so it never needs
  // this guard.
  useEffect(() => {
    const probe = (): boolean => {
      if (document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]') !== null) return true
      const floatHost = document.querySelector('[data-sidebar-right-float-host]')
      if (floatHost !== null && floatHost.childElementCount > 0) return true
      return false
    }
    let active = probe()
    const apply = (): void => {
      const next = probe()
      if (next !== active) {
        active = next
        setBuiltinOverlay(next)
      }
    }
    apply()
    const observer = new MutationObserver(apply)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-sidebar-right-open', 'data-sidebar-right-panel', 'data-sidebar-right-float-host'],
    })
    window.addEventListener('resize', apply)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', apply)
    }
  }, [])

  return (
    <>
      <SelectionMenu store={props.store} t={props.t} />
      <BringBackMenu store={props.store} t={props.t} bringToMain={props.bringToMain} summarizeBring={props.summarizeBring} />
      {/* The pending-question entry floats in the portal, not inside the panel:
          in dock mode the panel (and its tab body) does not exist until the tab
          was opened at least once, but the entry must appear regardless. */}
      {snap.mainQuestion !== null && !snap.panel.open && (
        <QuestionFab
          store={props.store}
          t={props.t}
          onOpen={() => { props.store.openPanel(snap.panel.parentSessionId) }}
        />
      )}
      {(snap.prefs.panelHome === 'floating' || !snap.dockAvailable) && (
        <SidechatPanel
          store={props.store}
          t={props.t}
          formatDuration={props.formatDuration}
          bringToMain={props.bringToMain}
          summarizeBring={props.summarizeBring}
          askSidechat={props.askSidechat}
          askSidechatNew={props.askSidechatNew}
          conflictHidden={builtinOverlay}
        />
      )}
    </>
  )
}

function SettingsSection(props: { store: SidechatStore; t: (key: SidechatLocaleKey) => string }) {
  const { store, t } = props
  const { prefs } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [promptDraft, setPromptDraft] = useState(prefs.defaultPrompt)

  // Keep the local textarea in sync with the persisted value.
  useEffect(() => { setPromptDraft(prefs.defaultPrompt) }, [prefs.defaultPrompt])

  const toggle = useCallback((patch: Partial<SubchatPrefs>) => {
    const previous = prefs
    const next = { ...previous, ...patch }
    store.setPrefs(next)
    void api.settingsUpdate(patch).then((result) => {
      if (!result.ok) store.setPrefs(previous)
    })
  }, [prefs, store])

  const commitPrompt = useCallback(() => {
    const value = promptDraft.trim()
    if (value !== prefs.defaultPrompt) toggle({ defaultPrompt: value })
  }, [promptDraft, prefs.defaultPrompt, toggle])

  return (
    <div className={css.settingsSection}>
      <label className={css.settingsRow}>
        <span className={css.settingsRowText}>
          <span className={css.settingsRowTitle}>{t('settings.lookupTitle')}</span>
          <span className={css.settingsRowDesc}>{t('settings.lookupDesc')}</span>
        </span>
        <input
          type="checkbox"
          className={css.settingsToggle}
          checked={prefs.lookupDefault}
          aria-label={t('settings.lookupTitle')}
          onChange={(e) => { toggle({ lookupDefault: e.currentTarget.checked }) }}
        />
      </label>
      <label className={css.settingsRow}>
        <span className={css.settingsRowText}>
          <span className={css.settingsRowTitle}>{t('settings.sendImmediatelyTitle')}</span>
          <span className={css.settingsRowDesc}>{t('settings.sendImmediatelyDesc')}</span>
        </span>
        <input
          type="checkbox"
          className={css.settingsToggle}
          checked={prefs.sendImmediately}
          aria-label={t('settings.sendImmediatelyTitle')}
          onChange={(e) => { toggle({ sendImmediately: e.currentTarget.checked }) }}
        />
      </label>
      <div className={css.settingsRow}>
        <span className={css.settingsRowText}>
          <span className={css.settingsRowTitle}>{t('settings.bringModeTitle')}</span>
          <span className={css.settingsRowDesc}>{t('settings.bringModeDesc')}</span>
        </span>
      </div>
      <div className={css.settingsBringMode}>
        <label className={`${css.settingsBringOption} ${prefs.bringMode === 'draft' ? css.settingsBringOptionActive : ''}`}>
          <input
            type="radio"
            name="dsh-side-chat-bring-mode"
            className={css.settingsToggle}
            checked={prefs.bringMode === 'draft'}
            onChange={() => { toggle({ bringMode: 'draft' }) }}
          />
          <span className={css.settingsRowText}>
            <span className={css.settingsRowTitle}>{t('settings.bringModeDraftTitle')}</span>
            <span className={css.settingsRowDesc}>{t('settings.bringModeDraftDesc')}</span>
          </span>
        </label>
        <label className={`${css.settingsBringOption} ${prefs.bringMode === 'context' ? css.settingsBringOptionActive : ''}`}>
          <input
            type="radio"
            name="dsh-side-chat-bring-mode"
            className={css.settingsToggle}
            checked={prefs.bringMode === 'context'}
            onChange={() => { toggle({ bringMode: 'context' }) }}
          />
          <span className={css.settingsRowText}>
            <span className={css.settingsRowTitle}>{t('settings.bringModeContextTitle')}</span>
            <span className={css.settingsRowDesc}>{t('settings.bringModeContextDesc')}</span>
          </span>
        </label>
      </div>
      <div className={css.settingsRow}>
        <span className={css.settingsRowText}>
          <span className={css.settingsRowTitle}>{t('settings.panelHomeTitle')}</span>
          <span className={css.settingsRowDesc}>{t('settings.panelHomeDesc')}</span>
        </span>
      </div>
      <div className={css.settingsBringMode}>
        <label className={`${css.settingsBringOption} ${prefs.panelHome === 'floating' ? css.settingsBringOptionActive : ''}`}>
          <input
            type="radio"
            name="dsh-side-chat-panel-home"
            className={css.settingsToggle}
            checked={prefs.panelHome === 'floating'}
            onChange={() => { toggle({ panelHome: 'floating' }) }}
          />
          <span className={css.settingsRowText}>
            <span className={css.settingsRowTitle}>{t('settings.panelHomeFloatingTitle')}</span>
            <span className={css.settingsRowDesc}>{t('settings.panelHomeFloatingDesc')}</span>
          </span>
        </label>
        <label className={`${css.settingsBringOption} ${prefs.panelHome === 'sidebar-right' ? css.settingsBringOptionActive : ''}`}>
          <input
            type="radio"
            name="dsh-side-chat-panel-home"
            className={css.settingsToggle}
            checked={prefs.panelHome === 'sidebar-right'}
            onChange={() => { toggle({ panelHome: 'sidebar-right' }) }}
          />
          <span className={css.settingsRowText}>
            <span className={css.settingsRowTitle}>{t('settings.panelHomeDockTitle')}</span>
            <span className={css.settingsRowDesc}>{t('settings.panelHomeDockDesc')}</span>
          </span>
        </label>
      </div>
      <div className={css.settingsRow}>
        <span className={css.settingsRowText}>
          <span className={css.settingsRowTitle}>{t('settings.defaultPromptTitle')}</span>
          <span className={css.settingsRowDesc}>{t('settings.defaultPromptDesc')}</span>
        </span>
      </div>
      <textarea
        className={css.settingsPromptInput}
        value={promptDraft}
        placeholder={t('settings.defaultPromptPlaceholder')}
        aria-label={t('settings.defaultPromptTitle')}
        onChange={(e) => { setPromptDraft(e.currentTarget.value) }}
        onBlur={commitPrompt}
      />
    </div>
  )
}

/** Client plugin body. */
export function apply(ctx: Context): void {
  const store = createStore()

  // Localized copy follows the DSH locale (module-level mirror for callbacks).
  let activeLocale = ctx.locale.getSnapshot().active

  /**
   * The selected main-view Session. DSH 0.1.6-alpha.2 reworked Client Sessions
   * into independent instances and moved the selection off the list snapshot
   * (`sessions.list.current`, dropped) onto the ui-session scope binding;
   * older lines keep it on the list. Read the binding first, then fall back.
   */
  const currentSessionId = (): string | undefined =>
    ctx.uiSession.adapter?.current.getSnapshot().key ?? ctx.sessions.list.getSnapshot().current

  /** Subscribe to current-Session changes on whichever face this DSH exposes. */
  const subscribeCurrentSession = (fn: () => void): (() => void) => {
    const offList = ctx.sessions.list.subscribe(fn)
    const offAdapter = ctx.uiSession.adapter?.current.subscribe(fn)
    if (offAdapter === undefined) return offList
    return () => { offList(); offAdapter() }
  }

  /**
   * The pending interaction for one Session — DSH 0.1.6-alpha.2 moved it from
   * `uiSession.pendingInteractions` onto `uiSession.sessionStatus`; read
   * whichever face this build exposes.
   */
  const pendingInteractionFor = (sessionId: string): SidePendingInteraction | undefined => {
    if (ctx.uiSession.sessionStatus !== undefined) {
      return ctx.uiSession.sessionStatus.getSnapshot().get(sessionId)?.pendingInteraction
    }
    return ctx.uiSession.pendingInteractions?.getSnapshot().get(sessionId)
  }

  /** Subscribe to pending-interaction changes on whichever face this DSH exposes. */
  const subscribePendingInteractions = (fn: () => void): (() => void) => {
    if (ctx.uiSession.sessionStatus !== undefined) return ctx.uiSession.sessionStatus.subscribe(fn)
    if (ctx.uiSession.pendingInteractions !== undefined) return ctx.uiSession.pendingInteractions.subscribe(fn)
    return () => {}
  }

  /** Append text to the main composer draft (draft bring mode). */
  const draftBring = (text: string): boolean => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    const sessionId = currentSessionId()
    if (sessionId === undefined) return false
    try {
      const actx = ctx.sessions.scope(sessionId)
      if (actx === undefined) return false
      const input = ctx.conversation.input.for(actx)
      const draft = input.state.getSnapshot().draft
      input.setDraft(draft === '' ? trimmed : `${draft}\n\n${trimmed}`)
      return true
    } catch {
      return false
    }
  }

  /** Inject text into the main conversation as a collapsed, source-tagged context row. */
  const injectBring = async (text: string, summary: string): Promise<boolean> => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    const sessionId = currentSessionId()
    if (sessionId === undefined) return false
    const result = await api.inject({ parentSessionId: sessionId, text: trimmed, summary })
    return result.ok
  }

  /** Land text in the main conversation per the configured bring mode. */
  const landText = async (text: string, summaryKey: SidechatLocaleKey): Promise<boolean> => {
    const mode = store.getSnapshot().prefs.bringMode
    if (mode === 'context') {
      return injectBring(text, translate(activeLocale, summaryKey))
    }
    return draftBring(text)
  }

  /** Bring a reply back directly (routed through the configured mode). */
  const bringToMain = (text: string): Promise<boolean> => landText(text, 'insert.contextSummary')

  /** Summarize text with the side chat's inherited model, then bring the summary back. */
  const summarizeBring = async (text: string): Promise<boolean> => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    const snap = store.getSnapshot().panel
    if (snap.parentSessionId === '') return false
    const result = await api.summarize({
      parentSessionId: snap.parentSessionId,
      text: trimmed,
      ...(snap.provider !== '' ? { provider: snap.provider } : {}),
      ...(snap.model !== '' ? { model: snap.model } : {}),
      ...(snap.effort !== '' ? { reasoningEffort: snap.effort } : {}),
      locale: activeLocale,
    })
    if (!result.ok) return false
    return landText(result.value.summary, 'insert.summarizeContextSummary')
  }

  /** Ask a piece of text in the side chat (start a new one, or continue the active one). */
  const askSidechat = async (text: string): Promise<boolean> => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    const parentSessionId = currentSessionId()
    const { panel, accessPending } = store.getSnapshot()
    if (parentSessionId === undefined || accessPending || panel.parentSessionId !== parentSessionId) return false
    const content: PromptContentPart[] = [{ type: 'text', text: trimmed }]

    // Reuse the active side chat, else the first existing one, else create one —
    // so bringing dialog questions in doesn't pile up a new side chat per ask.
    const target = panel.activeChildId ?? panel.items[0]?.childId ?? null

    if (target === null) {
      const result = await api.start({
        parentSessionId,
        content,
        lookupEnabled: panel.lookup,
        syncEnabled: panel.sync,
        ...(panel.provider !== '' ? { provider: panel.provider } : {}),
        ...(panel.model !== '' ? { model: panel.model } : {}),
        ...(panel.effort !== '' ? { reasoningEffort: panel.effort } : {}),
      })
      if (result.ok) {
        const after = store.getSnapshot().panel
        if (after.parentSessionId !== parentSessionId) return false
        store.openPanel(parentSessionId)
        store.setActive(result.value.childId)
        store.patch({ provider: result.value.provider, model: result.value.model, effort: result.value.reasoningEffort ?? '', lookup: result.value.lookupEnabled, sync: result.value.syncEnabled })
        void refreshList(store, parentSessionId)
        void refreshDirectory(store)
        return true
      }
      return false
    }

    const childId = target
    if (childId !== panel.activeChildId) store.setActive(childId)
    setItemRunning(store, childId, true)
    const selected = store.getSnapshot().panel
    const result = await api.followup({ childId, content, lookupEnabled: selected.lookup, syncEnabled: selected.sync })
    if (!result.ok) {
      setItemRunning(store, childId, false)
      store.patch({ error: result.error.message })
    }
    void refreshList(store, parentSessionId)
    void refreshHistory(store, childId)
    return result.ok
  }

  /** Ask a piece of text in a brand-new side chat (never reuses an existing one). */
  const askSidechatNew = async (text: string): Promise<boolean> => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    const parentSessionId = currentSessionId()
    const { panel, accessPending } = store.getSnapshot()
    if (parentSessionId === undefined || accessPending || panel.parentSessionId !== parentSessionId) return false
    const content: PromptContentPart[] = [{ type: 'text', text: trimmed }]
    const result = await api.start({
      parentSessionId,
      content,
      lookupEnabled: panel.lookup,
      syncEnabled: panel.sync,
      ...(panel.provider !== '' ? { provider: panel.provider } : {}),
      ...(panel.model !== '' ? { model: panel.model } : {}),
      ...(panel.effort !== '' ? { reasoningEffort: panel.effort } : {}),
    })
    if (result.ok) {
      const after = store.getSnapshot().panel
      if (after.parentSessionId !== parentSessionId) return false
      store.openPanel(parentSessionId)
      store.setActive(result.value.childId)
      store.patch({ provider: result.value.provider, model: result.value.model, effort: result.value.reasoningEffort ?? '', lookup: result.value.lookupEnabled, sync: result.value.syncEnabled })
      void refreshList(store, parentSessionId)
      void refreshDirectory(store)
      return true
    }
    return false
  }

  ctx.effect(() => {
    const offZh = ctx.locale.register(LOCALE_NS, 'zh', zh)
    const offEn = ctx.locale.register(LOCALE_NS, 'en', en)
    const offSub = ctx.locale.subscribe(() => {
      activeLocale = ctx.locale.getSnapshot().active
      store.patch({})
    })
    return () => { offZh(); offEn(); offSub() }
  }, 'dsh-side-chat: dictionaries')

  // Load the persisted preferences once.
  void api.settingsGet().then((result) => {
    if (!result.ok) return
    const raw = result.value.value as Partial<SubchatPrefs> | null | undefined
    if (raw === null || raw === undefined) return
    store.setPrefs({
      lookupDefault: typeof raw.lookupDefault === 'boolean' ? raw.lookupDefault : SUBCHAT_PREFS_DEFAULTS.lookupDefault,
      sendImmediately: typeof raw.sendImmediately === 'boolean' ? raw.sendImmediately : SUBCHAT_PREFS_DEFAULTS.sendImmediately,
      defaultPrompt: typeof raw.defaultPrompt === 'string' ? raw.defaultPrompt : SUBCHAT_PREFS_DEFAULTS.defaultPrompt,
      bringMode: raw.bringMode === 'context' ? 'context' : 'draft',
      panelHome: raw.panelHome === 'floating' ? 'floating' : 'sidebar-right',
    })
  })

  // Track the current conversation (per-conversation panel state).
  ctx.effect(() => {
    let lastId: string | undefined
    const sync = (): void => {
      const next = currentSessionId()
      if (next === lastId) return
      lastId = next
      store.setCurrent(next)
      if (next === undefined) return
      void refreshList(store, next)
      const panel = store.getSnapshot().panel
      if (panel.open && panel.activeChildId !== null) {
        void refreshHistory(store, panel.activeChildId)
      }
    }
    sync()
    return subscribeCurrentSession(sync)
  }, 'dsh-side-chat: follow current conversation')

  // Track the main conversation's pending user-question dialog so the panel can
  // list its questions/options with per-item bring-back buttons. DSH surfaces
  // the pending interaction per Session: `uiSession.pendingInteractions`
  // through 0.1.6-alpha.1, and `uiSession.sessionStatus` (`.pendingInteraction`)
  // from 0.1.6-alpha.2 — `pendingInteractionFor` reads whichever is present.
  // Only re-publishes when the question object identity changes.
  ctx.effect(() => {
    let lastQuestion: unknown = undefined
    const read = (): void => {
      const sessionId = currentSessionId()
      if (sessionId === undefined) {
        store.setMainQuestion(null)
        return
      }
      const interaction = pendingInteractionFor(sessionId)
      const isQuestion = interaction !== undefined && (interaction.kind === 'question' || interaction.kind === 'plan-review')
      const question = isQuestion ? interaction : undefined
      if (question === lastQuestion) return
      lastQuestion = question
      const questions = question?.questions ?? null
      store.setMainQuestion(questions === null ? null : [...questions])
    }
    read()
    const offPending = subscribePendingInteractions(read)
    const offList = subscribeCurrentSession(read)
    return () => { offPending(); offList() }
  }, 'dsh-side-chat: track main question dialog')

  // Safety net: once the main conversation no longer has a pending question
  // dialog, clear the tracked question so the side-panel list disappears too
  // (covers cases where the subscription misses the settlement edge).
  ctx.effect(() => {
    const timer = window.setInterval(() => {
      if (store.getSnapshot().mainQuestion === null) return
      const sessionId = currentSessionId()
      if (sessionId === undefined) return
      const interaction = pendingInteractionFor(sessionId)
      const hasQuestion = interaction !== undefined && (interaction.kind === 'question' || interaction.kind === 'plan-review')
      if (!hasQuestion) store.setMainQuestion(null)
    }, 1200)
    return () => { window.clearInterval(timer) }
  }, 'dsh-side-chat: clear stale question dialog')

  // Optional dock mode: live inside the new built-in right sidebar
  // (dsh-client-ui-sidebar-right) as a "Side chat" tab instead of the floating
  // panel. Registered on demand; falls back to floating when the service is
  // absent (older deployments) without ever failing to mount.
  ctx.effect(() => {
    let cleanup: (() => void) | undefined
    // Explicit phase machine: sync() runs on every store notify, and patching
    // the store from inside sync() must never re-enter registration work.
    let phase: 'idle' | 'docked' | 'unavailable' = 'idle'

    const sync = (): void => {
      const docked = store.getSnapshot().prefs.panelHome === 'sidebar-right'
      if (docked) {
        if (phase === 'docked' || phase === 'unavailable') return
        const sidebarRight = ctx.get('sidebarRight') as SideSidebarRight | undefined
        // Use the public registry shared by official Sidebar conversations.
        const sidebarRightTabs = (ctx.get('sidebarRightTabs') as SideSidebarRightTabs | undefined)
          ?? sidebarRight?.tabs
        if (sidebarRight === undefined || sidebarRightTabs === undefined) {
          phase = 'unavailable'
          // The floating container takes over (SideChatShell renders it while
          // `dockAvailable` is false); the notice only explains why the dock
          // preference is not in effect.
          store.setDockAvailable(false)
          store.patch({ error: translate(activeLocale, 'dock.unavailable') })
          return
        }
        store.setDockAvailable(true)
        const dockT = (key: SidechatLocaleKey): string => translate(activeLocale, key)

        const disposeType = sidebarRightTabs.register({
          id: SIDEBAR_TAB_ID,
          kind: SIDEBAR_TAB_KIND,
          priority: 'extension',
          title: () => dockT('dock.title'),
        })
        // Body seat: rendered for the committed tab whose type id matches `key`.
        const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: SIDEBAR_TAB_ID,
          inject: () => ({
            store,
            t: dockT,
            formatDuration,
            bringToMain,
            summarizeBring,
            askSidechat,
            askSidechatNew,
          }),
        }, DockPanel))
        const launch = (): void => {
          try {
            sidebarRight.openTab(SIDEBAR_TAB_KIND, { revealIfOpened: true })
          } catch (error) {
            store.patch({ error: `${translate(activeLocale, 'dock.openFailed')}: ${error instanceof Error ? error.message : String(error)}` })
          }
        }
        store.setDockLaunch(launch)
        cleanup = () => {
          store.setDockLaunch(null)
          disposeBody()
          disposeType()
        }
        phase = 'docked'
        return
      }
      if (phase === 'idle') return
      phase = 'idle'
      store.setDockLaunch(null)
      cleanup?.()
      cleanup = undefined
    }

    sync()
    const off = store.subscribe(sync)
    return () => {
      off()
      cleanup?.()
    }
  }, 'dsh-side-chat: right-sidebar dock')

  // The "Side chat" settings section.
  const settingsT = (key: SidechatLocaleKey): string => translate(activeLocale, key)
  const formatDuration = (ms: number): string => formatRunDuration(ms, activeLocale)
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'dsh-side-chat',
    order: 110,
    label: () => settingsT('settingsNav'),
    inject: () => ({ store, t: settingsT }),
  }, SettingsSection))

  // Mount the portalled tree onto document.body.
  ctx.effect(() => {
    // DSH 0.2.1-rc.1 reloads a replaceable plugin in place, so this factory can
    // run again in the same document; drop any host a previous mount left
    // behind before mounting, or the panel would be rendered twice.
    for (const stale of document.querySelectorAll('[data-dsh-side-chat]')) stale.remove()
    const host = document.createElement('div')
    host.setAttribute('data-dsh-side-chat', '')
    document.body.appendChild(host)
    const root = createRoot(host)

    const t = (key: SidechatLocaleKey): string => translate(activeLocale, key)
    root.render(
      <SidechatErrorBoundary label="panel">
        <SideChatShell
          store={store}
          t={t}
          formatDuration={formatDuration}
          bringToMain={bringToMain}
          summarizeBring={summarizeBring}
          askSidechat={askSidechat}
          askSidechatNew={askSidechatNew}
        />
      </SidechatErrorBoundary>,
    )

    return () => {
      root.unmount()
      host.remove()
    }
  }, 'dsh-side-chat: panel mount')
}
