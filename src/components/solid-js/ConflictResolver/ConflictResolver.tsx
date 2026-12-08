import { format as formatBytes } from 'bytes-iec'
import { setIcon } from 'obsidian'
import {
	createComputed,
	createEffect,
	createMemo,
	createSignal,
	For,
	Match,
	on,
	onCleanup,
	onMount,
	Show,
	Switch,
	untrack,
} from 'solid-js'
import {
	assembleConflictDocument,
	diffInlineRuns,
	resolveHunkLines,
	type ConflictHunkSegment,
	type ConflictSegment,
	type HunkChoice,
} from '~/sync/core/conflict-document'
import { t } from '../i18n'
import type {
	ConflictDetailState,
	ConflictListItem,
	ConflictResolverProps,
	CopyTabItem,
	FileMetaInfo,
} from './types'

const COMPACT_BREAKPOINT_PX = 720
const COLLAPSE_THRESHOLD_LINES = 6
const COLLAPSE_CONTEXT_LINES = 2
const SIDEBAR_WIDTH_STORAGE_KEY = 'nutstore-conflict-resolver-sidebar-width'
const DEFAULT_SIDEBAR_WIDTH = 260
const MIN_SIDEBAR_WIDTH = 180
const MAX_SIDEBAR_WIDTH = 520

interface HunkDraftState {
	choices: Record<string, HunkChoice>
	commonEdits: Record<number, string>
	expandedCommon: Record<number, boolean>
	expandedBase: Record<string, boolean>
}

function readStoredSidebarWidth(): number {
	try {
		const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
		if (!raw) return DEFAULT_SIDEBAR_WIDTH
		const parsed = Number(raw)
		if (Number.isFinite(parsed)) {
			return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, parsed))
		}
	} catch {
		// Ignore restricted storage environments.
	}
	return DEFAULT_SIDEBAR_WIDTH
}

function writeStoredSidebarWidth(width: number): void {
	try {
		window.localStorage.setItem(
			SIDEBAR_WIDTH_STORAGE_KEY,
			String(Math.round(width)),
		)
	} catch {
		// Ignore restricted storage environments.
	}
}

function splitDisplayPath(path: string): { folder: string; name: string } {
	const slash = path.lastIndexOf('/')
	if (slash < 0) return { folder: '', name: path }
	return {
		folder: path.slice(0, slash + 1),
		name: path.slice(slash + 1),
	}
}

function hasActiveTextSelection(el: HTMLElement): boolean {
	const sel = el.ownerDocument.defaultView?.getSelection?.()
	return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0)
}

function pad2(value: number): string {
	return value < 10 ? `0${value}` : String(value)
}

function formatShortTime(mtime: number): string {
	if (!Number.isFinite(mtime) || mtime <= 0) return ''
	const d = new Date(mtime)
	if (Number.isNaN(d.getTime())) return ''
	return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatByteSize(size: number): string {
	if (!Number.isFinite(size) || size < 0) return '0 B'
	return formatBytes(size) ?? `${size} B`
}

function ObsidianIcon(props: { name: string; class?: string }) {
	let iconEl: HTMLSpanElement | undefined
	createEffect(() => {
		if (!iconEl) return
		iconEl.textContent = ''
		setIcon(iconEl, props.name)
	})
	return <span ref={iconEl} class={props.class} aria-hidden="true" />
}

function CopyTabs(props: {
	copies: readonly CopyTabItem[]
	selectedCopyPath: string
	disabled: boolean
	onSelectCopy: (copyPath: string) => void
}) {
	return (
		<Show when={props.copies.length > 1}>
			<div class="ncr-copy-tabs" role="tablist">
				<For each={props.copies}>
					{(copy, index) => (
						<button
							type="button"
							role="tab"
							class={
								copy.path === props.selectedCopyPath
									? 'ncr-copy-tab is-active'
									: 'ncr-copy-tab'
							}
							aria-selected={copy.path === props.selectedCopyPath}
							disabled={props.disabled}
							onClick={() => props.onSelectCopy(copy.path)}
						>
							<span>
								{t('conflictResolver.copyTab', {
									index: index() + 1,
									hash: copy.hash.slice(0, 8),
								})}
							</span>
							<Show when={copy.mtime > 0}>
								<span class="ncr-copy-tab-time">
									{formatShortTime(copy.mtime)}
								</span>
							</Show>
						</button>
					)}
				</For>
			</div>
		</Show>
	)
}

function getCopyTabs(
	detail: ConflictDetailState,
): { copies: readonly CopyTabItem[]; selectedCopyPath: string } | null {
	switch (detail.kind) {
		case 'text':
			return detail.copies && detail.selectedCopyPath
				? { copies: detail.copies, selectedCopyPath: detail.selectedCopyPath }
				: null
		case 'identical':
		case 'image':
		case 'binary':
		case 'orphan-text':
		case 'orphan-image':
		case 'orphan-binary':
		case 'unverified-copy':
			return {
				copies: detail.copies,
				selectedCopyPath: detail.selectedCopyPath,
			}
		case 'loading':
		case 'error':
			return null
	}
}

function MetaRows(props: { meta: FileMetaInfo; dimensions?: string }) {
	return (
		<div class="ncr-meta-grid">
			<Show when={props.dimensions}>
				<div class="ncr-meta-item">
					<span class="ncr-meta-label">
						{t('conflictResolver.metaDimensions')}
					</span>
					<span class="ncr-meta-value">{props.dimensions}</span>
				</div>
			</Show>
			<div class="ncr-meta-item">
				<span class="ncr-meta-label">{t('conflictResolver.metaSize')}</span>
				<span class="ncr-meta-value">{formatByteSize(props.meta.size)}</span>
			</div>
			<Show when={props.meta.mtime > 0}>
				<div class="ncr-meta-item">
					<span class="ncr-meta-label">
						{t('conflictResolver.metaModified')}
					</span>
					<span class="ncr-meta-value">
						{formatShortTime(props.meta.mtime)}
					</span>
				</div>
			</Show>
		</div>
	)
}

function badgeLabel(item: ConflictListItem): string {
	switch (item.badgeKind) {
		case 'copies':
			return item.copyCount > 1
				? t('conflictResolver.badges.copies', { count: item.copyCount })
				: t('conflictResolver.badges.copy')
		case 'markers':
			return t('conflictResolver.badges.markers')
		case 'orphan':
			return t('conflictResolver.badges.orphan')
		case 'image':
			return t('conflictResolver.badges.image')
		case 'binary':
			return t('conflictResolver.badges.binary')
	}
}

function LinesBlock(props: { lines: readonly string[] }) {
	return (
		<div class="ncr-lines">
			<For each={props.lines}>
				{(line) => <div class="ncr-line">{line === '' ? <br /> : line}</div>}
			</For>
		</div>
	)
}

function LiveCellEditor(props: {
	value: string
	disabled: boolean
	placeholder?: string
	autoFocus?: boolean
	textareaClass?: string
	onInput: (value: string) => void
}) {
	let textareaEl: HTMLTextAreaElement | undefined

	onMount(() => {
		if (props.autoFocus) {
			queueMicrotask(() => textareaEl?.focus())
		}
	})

	return (
		<div class="ncr-live-cell" data-replicated-value={props.value}>
			<textarea
				ref={textareaEl}
				class={
					props.textareaClass
						? `ncr-live-textarea ${props.textareaClass}`
						: 'ncr-live-textarea'
				}
				rows={1}
				spellcheck={false}
				value={props.value}
				placeholder={props.placeholder}
				disabled={props.disabled}
				onInput={(e) => props.onInput(e.currentTarget.value)}
			/>
		</div>
	)
}

function CommonSegmentView(props: {
	segment: Extract<ConflictSegment, { kind: 'common' }>
	editedText: string | undefined
	expanded: boolean
	busy: boolean
	onToggle: () => void
	onChangeText: (text: string) => void
	onRevert: () => void
}) {
	const isModified = () => props.editedText !== undefined
	const currentText = () =>
		props.editedText !== undefined
			? props.editedText
			: props.segment.lines.join('\n')
	const collapsible = () =>
		!isModified() && props.segment.lines.length > COLLAPSE_THRESHOLD_LINES
	const isCollapsed = () => collapsible() && !props.expanded
	const hiddenCount = () =>
		props.segment.lines.length - COLLAPSE_CONTEXT_LINES * 2
	const [focusAfterExpand, setFocusAfterExpand] = createSignal(false)

	return (
		<div
			class={isModified() ? 'ncr-common-block is-modified' : 'ncr-common-block'}
		>
			<div class="ncr-common-body">
				<Show
					when={isCollapsed()}
					fallback={
						<>
							<LiveCellEditor
								value={currentText()}
								disabled={props.busy}
								placeholder={t('conflictResolver.removedHunk')}
								autoFocus={focusAfterExpand()}
								onInput={(next) => {
									setFocusAfterExpand(false)
									props.onChangeText(next)
								}}
							/>
							<Show when={collapsible()}>
								<button
									type="button"
									class="ncr-collapse-toggle"
									onClick={() => {
										setFocusAfterExpand(false)
										props.onToggle()
									}}
								>
									<span class="ncr-collapse-line" />
									<span class="ncr-collapse-label">
										{t('conflictResolver.hideUnchanged')}
									</span>
									<span class="ncr-collapse-line" />
								</button>
							</Show>
						</>
					}
				>
					<div
						class="ncr-collapsed-preview"
						onClick={(e) => {
							if (hasActiveTextSelection(e.currentTarget)) return
							setFocusAfterExpand(true)
							props.onToggle()
						}}
					>
						<LinesBlock
							lines={props.segment.lines.slice(0, COLLAPSE_CONTEXT_LINES)}
						/>
					</div>
					<button
						type="button"
						class="ncr-collapse-toggle"
						onClick={() => {
							setFocusAfterExpand(false)
							props.onToggle()
						}}
					>
						<span class="ncr-collapse-line" />
						<span class="ncr-collapse-label">
							{t('conflictResolver.showUnchanged', { count: hiddenCount() })}
						</span>
						<span class="ncr-collapse-line" />
					</button>
					<div
						class="ncr-collapsed-preview"
						onClick={(e) => {
							if (hasActiveTextSelection(e.currentTarget)) return
							setFocusAfterExpand(true)
							props.onToggle()
						}}
					>
						<LinesBlock
							lines={props.segment.lines.slice(-COLLAPSE_CONTEXT_LINES)}
						/>
					</div>
				</Show>
			</div>

			<Show when={isModified()}>
				<div class="ncr-cell-actions is-visible">
					<span class="ncr-choice-pill">
						{t('conflictResolver.choiceTags.custom')}
					</span>
					<button
						type="button"
						class="ncr-link-btn"
						disabled={props.busy}
						onClick={() => props.onRevert()}
					>
						{t('conflictResolver.revert')}
					</button>
				</div>
			</Show>
		</div>
	)
}

function HunkSegmentView(props: {
	hunk: ConflictHunkSegment
	source: 'copy' | 'markers'
	choice: HunkChoice | undefined
	autoFocusEditor: boolean
	showReference: boolean
	baseExpanded: boolean
	currentMtime?: number
	copyMtime?: number
	busy: boolean
	onRegisterEl: (el: HTMLDivElement) => void
	onUnregisterEl: (el: HTMLDivElement) => void
	onSelectChoice: (choice: HunkChoice) => void
	onStartDirectEdit: () => void
	onToggleReference: () => void
	onReopen: () => void
	onToggleBase: () => void
}) {
	const inlineDiff = createMemo(() =>
		diffInlineRuns(
			props.hunk.leftLines.join('\n'),
			props.hunk.rightLines.join('\n'),
		),
	)

	const leftTitle = () =>
		props.hunk.leftLabel ?? t('conflictResolver.currentLabel')
	const rightTitle = () =>
		props.hunk.rightLabel ??
		(props.source === 'copy'
			? t('conflictResolver.copyLabel')
			: t('conflictResolver.incomingLabel'))

	const leftMetaTime = () =>
		props.currentMtime ? formatShortTime(props.currentMtime) : ''
	const rightMetaTime = () =>
		props.copyMtime ? formatShortTime(props.copyMtime) : ''

	const resolvedText = createMemo(() => {
		const c = props.choice
		if (!c) return null
		if (c.kind === 'custom') return c.text
		return resolveHunkLines(props.hunk, c).join('\n')
	})

	const choiceLabel = () => {
		const c = props.choice
		if (!c) return ''
		switch (c.kind) {
			case 'left':
				return props.hunk.leftLabel ?? t('conflictResolver.choiceTags.left')
			case 'right':
				return (
					props.hunk.rightLabel ??
					(props.source === 'copy'
						? t('conflictResolver.choiceTags.rightCopy')
						: t('conflictResolver.choiceTags.rightIncoming'))
				)
			case 'both':
				return t('conflictResolver.choiceTags.both')
			case 'base':
				return t('conflictResolver.choiceTags.base')
			case 'none':
				return t('conflictResolver.choiceTags.none')
			case 'custom':
				return t('conflictResolver.choiceTags.custom')
		}
	}

	const resolvedVariantClass = () => {
		const c = props.choice
		if (!c) return ''
		return `ncr-hunk-resolved--${c.kind}`
	}

	let hunkEl: HTMLDivElement | undefined
	onCleanup(() => {
		if (hunkEl) props.onUnregisterEl(hunkEl)
	})

	const isBlankLinesOnly = (lines: readonly string[]) =>
		lines.length > 0 && lines.every((line) => line === '')

	return (
		<div
			class="ncr-hunk"
			data-hunk-id={props.hunk.id}
			ref={(el) => {
				hunkEl = el
				props.onRegisterEl(el)
			}}
		>
			<Switch>
				<Match when={props.choice !== undefined && resolvedText() !== null}>
					<div class={`ncr-hunk-resolved ${resolvedVariantClass()}`}>
						<div class="ncr-hunk-resolved-main">
							<div class="ncr-hunk-resolved-body">
								<Show
									when={props.choice?.kind !== 'none'}
									fallback={
										<span class="ncr-empty-hint">
											{t('conflictResolver.removedHunk')}
										</span>
									}
								>
									<LiveCellEditor
										value={resolvedText() ?? ''}
										disabled={props.busy}
										placeholder={t('conflictResolver.removedHunk')}
										autoFocus={props.autoFocusEditor}
										textareaClass="ncr-hunk-textarea"
										onInput={(next) =>
											props.onSelectChoice({ kind: 'custom', text: next })
										}
									/>
								</Show>
							</div>
							<div class="ncr-hunk-resolved-bar">
								<span class="ncr-choice-pill">{choiceLabel()}</span>
								<button
									type="button"
									class="ncr-link-btn"
									disabled={props.busy}
									onClick={() => props.onToggleReference()}
								>
									{props.showReference
										? t('conflictResolver.hideReference')
										: t('conflictResolver.showReference')}
								</button>
								<button
									type="button"
									class="ncr-link-btn"
									disabled={props.busy}
									onClick={() => props.onReopen()}
								>
									{t('conflictResolver.change')}
								</button>
							</div>
						</div>
						<Show when={props.showReference}>
							<div class="ncr-editor-ref-grid">
								<div class="ncr-editor-ref-card ncr-editor-ref-card--left">
									<div class="ncr-card-label">{leftTitle()}</div>
									<pre class="ncr-code-pre">
										{props.hunk.leftLines.length > 0
											? props.hunk.leftLines.join('\n')
											: t('conflictResolver.emptySide')}
									</pre>
								</div>
								<div class="ncr-editor-ref-card ncr-editor-ref-card--right">
									<div class="ncr-card-label">{rightTitle()}</div>
									<pre class="ncr-code-pre">
										{props.hunk.rightLines.length > 0
											? props.hunk.rightLines.join('\n')
											: t('conflictResolver.emptySide')}
									</pre>
								</div>
							</div>
						</Show>
					</div>
				</Match>
				<Match when={true}>
					<div class="ncr-hunk-undecided">
						<div class="ncr-cards-grid">
							<div
								class="ncr-choice-card ncr-choice-card--left"
								onClick={(e) => {
									if (props.busy || hasActiveTextSelection(e.currentTarget)) {
										return
									}
									props.onSelectChoice({ kind: 'left' })
								}}
							>
								<div class="ncr-card-header">
									<div class="ncr-card-meta">
										<span class="ncr-card-dot ncr-card-dot--left" />
										<span class="ncr-card-title">{leftTitle()}</span>
										<Show when={leftMetaTime()}>
											<span class="ncr-card-time">{leftMetaTime()}</span>
										</Show>
									</div>
									<button
										type="button"
										class="ncr-pane-accept-btn ncr-pane-accept-btn--left"
										disabled={props.busy}
										onClick={(e) => {
											e.stopPropagation()
											props.onSelectChoice({ kind: 'left' })
										}}
									>
										{t('conflictResolver.useThis')}
									</button>
								</div>
								<div class="ncr-card-body">
									<Show
										when={props.hunk.leftLines.length > 0}
										fallback={
											<span class="ncr-empty-hint">
												{t('conflictResolver.emptySide')}
											</span>
										}
									>
										<Show
											when={!isBlankLinesOnly(props.hunk.leftLines)}
											fallback={
												<span class="ncr-empty-hint">
													{t('conflictResolver.blankLines', {
														count: props.hunk.leftLines.length,
													})}
												</span>
											}
										>
											<div class="ncr-code-flow">
												<For each={inlineDiff().left}>
													{(run) => (
														<span
															class={
																run.changed
																	? 'ncr-diff-hl ncr-diff-hl--left'
																	: undefined
															}
														>
															{run.text}
														</span>
													)}
												</For>
											</div>
										</Show>
									</Show>
								</div>
							</div>

							<div
								class="ncr-choice-card ncr-choice-card--right"
								onClick={(e) => {
									if (props.busy || hasActiveTextSelection(e.currentTarget)) {
										return
									}
									props.onSelectChoice({ kind: 'right' })
								}}
							>
								<div class="ncr-card-header">
									<div class="ncr-card-meta">
										<span class="ncr-card-dot ncr-card-dot--right" />
										<span class="ncr-card-title">{rightTitle()}</span>
										<Show when={rightMetaTime()}>
											<span class="ncr-card-time">{rightMetaTime()}</span>
										</Show>
									</div>
									<button
										type="button"
										class="ncr-pane-accept-btn ncr-pane-accept-btn--right"
										disabled={props.busy}
										onClick={(e) => {
											e.stopPropagation()
											props.onSelectChoice({ kind: 'right' })
										}}
									>
										{t('conflictResolver.useThis')}
									</button>
								</div>
								<div class="ncr-card-body">
									<Show
										when={props.hunk.rightLines.length > 0}
										fallback={
											<span class="ncr-empty-hint">
												{t('conflictResolver.emptySide')}
											</span>
										}
									>
										<Show
											when={!isBlankLinesOnly(props.hunk.rightLines)}
											fallback={
												<span class="ncr-empty-hint">
													{t('conflictResolver.blankLines', {
														count: props.hunk.rightLines.length,
													})}
												</span>
											}
										>
											<div class="ncr-code-flow">
												<For each={inlineDiff().right}>
													{(run) => (
														<span
															class={
																run.changed
																	? 'ncr-diff-hl ncr-diff-hl--right'
																	: undefined
															}
														>
															{run.text}
														</span>
													)}
												</For>
											</div>
										</Show>
									</Show>
								</div>
							</div>
						</div>

						<Show
							when={props.hunk.baseLines !== undefined && props.baseExpanded}
						>
							<div class="ncr-base-box">
								<div class="ncr-base-box-header">
									<span class="ncr-card-label">
										{t('conflictResolver.baseLabel')}
									</span>
									<button
										type="button"
										class="ncr-footer-btn"
										disabled={props.busy}
										onClick={() => props.onSelectChoice({ kind: 'base' })}
									>
										{t('conflictResolver.useThis')}
									</button>
								</div>
								<div class="ncr-base-box-body">
									<Show
										when={(props.hunk.baseLines?.length ?? 0) > 0}
										fallback={
											<span class="ncr-empty-hint">
												{t('conflictResolver.emptySide')}
											</span>
										}
									>
										<pre class="ncr-code-pre">
											{props.hunk.baseLines?.join('\n')}
										</pre>
									</Show>
								</div>
							</div>
						</Show>

						<div class="ncr-hunk-footer">
							<div class="ncr-hunk-footer-left">
								<Show when={props.hunk.baseLines !== undefined}>
									<button
										type="button"
										class="ncr-footer-btn ncr-footer-btn--subtle"
										onClick={() => props.onToggleBase()}
									>
										{t('conflictResolver.baseLabel')}
									</button>
								</Show>
							</div>
							<div class="ncr-hunk-footer-right">
								<button
									type="button"
									class="ncr-footer-btn"
									disabled={props.busy}
									onClick={() =>
										props.onSelectChoice({ kind: 'both', order: 'left-first' })
									}
								>
									{props.source === 'copy'
										? t('conflictResolver.bothLeftFirst')
										: t('conflictResolver.bothCurrentIncoming')}
								</button>
								<button
									type="button"
									class="ncr-footer-btn"
									disabled={props.busy}
									onClick={() =>
										props.onSelectChoice({ kind: 'both', order: 'right-first' })
									}
								>
									{props.source === 'copy'
										? t('conflictResolver.bothRightFirst')
										: t('conflictResolver.bothIncomingCurrent')}
								</button>
								<button
									type="button"
									class="ncr-footer-btn ncr-footer-btn--danger"
									disabled={props.busy}
									onClick={() => props.onSelectChoice({ kind: 'none' })}
								>
									{t('conflictResolver.dropBoth')}
								</button>
								<span class="ncr-footer-divider" aria-hidden="true" />
								<button
									type="button"
									class="ncr-footer-btn"
									disabled={props.busy}
									onClick={() => props.onStartDirectEdit()}
								>
									{t('conflictResolver.edit')}
								</button>
							</div>
						</div>
					</div>
				</Match>
			</Switch>
		</div>
	)
}

type BinaryChoice = 'current' | 'copy'

function MediaVersionCard(props: {
	side: 'left' | 'right'
	title: string
	meta: FileMetaInfo
	imageUrl?: string
	alt?: string
	dimensions: string
	onImageLoad?: (dimensions: string) => void
	selected: boolean
	disabled: boolean
	onSelect: () => void
}) {
	return (
		<div
			class={`ncr-media-card ncr-media-card--${props.side}${
				props.selected ? ' is-selected' : ''
			}`}
		>
			<div class="ncr-card-header">
				<div class="ncr-card-meta">
					<span class={`ncr-card-dot ncr-card-dot--${props.side}`} />
					<span class="ncr-card-title">{props.title}</span>
				</div>
			</div>
			<Show when={props.imageUrl}>
				<div class="ncr-image-frame">
					<img
						src={props.imageUrl}
						alt={props.alt ?? props.title}
						onLoad={(e) => {
							const img = e.currentTarget
							if (img.naturalWidth > 0 && img.naturalHeight > 0) {
								props.onImageLoad?.(
									`${img.naturalWidth} × ${img.naturalHeight}`,
								)
							}
						}}
					/>
				</div>
			</Show>
			<MetaRows meta={props.meta} dimensions={props.dimensions} />
			<div class="ncr-media-card-footer">
				<button
					type="button"
					class={`ncr-media-keep-btn ncr-media-keep-btn--${props.side}`}
					disabled={props.disabled}
					aria-pressed={props.selected}
					onClick={() => props.onSelect()}
				>
					{t('conflictResolver.useThis')}
				</button>
			</div>
		</div>
	)
}

function ImageComparisonView(props: {
	detail: Extract<ConflictDetailState, { kind: 'image' }>
	busy: boolean
	choice: BinaryChoice | null
	onSelect: (choice: BinaryChoice) => void
}) {
	const [leftDims, setLeftDims] = createSignal('')
	const [rightDims, setRightDims] = createSignal('')

	createEffect(
		on(
			() => [props.detail.currentUrl, props.detail.copyUrl],
			() => {
				setLeftDims('')
				setRightDims('')
			},
		),
	)

	return (
		<div class="ncr-binary-stage">
			<div class="ncr-image-grid">
				<MediaVersionCard
					side="left"
					title={t('conflictResolver.currentLabel')}
					meta={props.detail.currentMeta}
					imageUrl={props.detail.currentUrl}
					alt={props.detail.path}
					dimensions={leftDims()}
					onImageLoad={setLeftDims}
					selected={props.choice === 'current'}
					disabled={props.busy}
					onSelect={() => props.onSelect('current')}
				/>
				<MediaVersionCard
					side="right"
					title={t('conflictResolver.copyLabel')}
					meta={props.detail.copyMeta}
					imageUrl={props.detail.copyUrl}
					alt={props.detail.selectedCopyPath}
					dimensions={rightDims()}
					onImageLoad={setRightDims}
					selected={props.choice === 'copy'}
					disabled={props.busy}
					onSelect={() => props.onSelect('copy')}
				/>
			</div>
		</div>
	)
}

function OrphanImageView(props: {
	detail: Extract<ConflictDetailState, { kind: 'orphan-image' }>
}) {
	const [dims, setDims] = createSignal('')

	createEffect(
		on(
			() => props.detail.copyUrl,
			() => setDims(''),
		),
	)

	return (
		<div class="ncr-binary-stage">
			<div class="ncr-media-card ncr-media-card--single">
				<div class="ncr-image-frame">
					<img
						src={props.detail.copyUrl}
						alt={props.detail.selectedCopyPath}
						onLoad={(e) => {
							const img = e.currentTarget
							if (img.naturalWidth > 0 && img.naturalHeight > 0) {
								setDims(`${img.naturalWidth} × ${img.naturalHeight}`)
							}
						}}
					/>
				</div>
				<MetaRows meta={props.detail.copyMeta} dimensions={dims()} />
			</div>
		</div>
	)
}

export default function ConflictResolver(props: ConflictResolverProps) {
	let rootEl: HTMLDivElement | undefined
	const [isCompact, setIsCompact] = createSignal(false)
	const [listOpen, setListOpen] = createSignal(
		// Started from an explicit request (e.g. the note icon)? Begin on the
		// conflict instead of flashing the list drawer first.
		untrack(() => (props.openRequestSeq ?? 0) === 0),
	)
	const [sidebarWidth, setSidebarWidth] = createSignal(readStoredSidebarWidth())
	const [isResizing, setIsResizing] = createSignal(false)

	const [choices, setChoices] = createSignal<Record<string, HunkChoice>>({})
	const [commonEdits, setCommonEdits] = createSignal<Record<number, string>>({})
	const [autoFocusHunkId, setAutoFocusHunkId] = createSignal<string | null>(
		null,
	)
	const [expandedRef, setExpandedRef] = createSignal<Record<string, boolean>>(
		{},
	)
	const [expandedCommon, setExpandedCommon] = createSignal<
		Record<number, boolean>
	>({})
	const [expandedBase, setExpandedBase] = createSignal<Record<string, boolean>>(
		{},
	)
	const [hunkCursor, setHunkCursor] = createSignal(0)

	const hunkEls = new Map<string, HTMLDivElement>()
	const draftStore = new Map<string, HunkDraftState>()
	let stopResizeDrag: (() => void) | undefined

	const clampSidebarWidth = (candidate: number): number => {
		const containerWidth = rootEl?.clientWidth ?? 0
		const maxByContainer =
			containerWidth > 0
				? Math.max(MIN_SIDEBAR_WIDTH, Math.floor(containerWidth * 0.55))
				: MAX_SIDEBAR_WIDTH
		const upper = Math.min(MAX_SIDEBAR_WIDTH, maxByContainer)
		return Math.round(Math.min(upper, Math.max(MIN_SIDEBAR_WIDTH, candidate)))
	}

	createEffect(() => {
		if (!rootEl) return
		rootEl.setCssProps({ '--ncr-sidebar-width': `${sidebarWidth()}px` })
	})

	onMount(() => {
		let hasMeasuredWidth = false
		const updateCompact = () => {
			if (!rootEl) return
			const width = rootEl.clientWidth
			if (width > 0) {
				hasMeasuredWidth = true
				const nextCompact = width < COMPACT_BREAKPOINT_PX
				setIsCompact(nextCompact)
				if (!nextCompact) {
					setSidebarWidth((prev) => clampSidebarWidth(prev))
				}
			} else if (!hasMeasuredWidth) {
				const winWidth = rootEl.ownerDocument.defaultView?.innerWidth ?? 1024
				setIsCompact(winWidth < COMPACT_BREAKPOINT_PX)
			}
		}
		updateCompact()
		if (typeof ResizeObserver === 'function' && rootEl) {
			const observer = new ResizeObserver(updateCompact)
			observer.observe(rootEl)
			onCleanup(() => observer.disconnect())
		}
		onCleanup(() => {
			stopResizeDrag?.()
			stopResizeDrag = undefined
		})
	})

	const startSidebarResize = (e: PointerEvent) => {
		if (isCompact()) return
		e.preventDefault()
		stopResizeDrag?.()
		const target = e.currentTarget as HTMLElement
		const win = target.ownerDocument.defaultView ?? window
		const startX = e.clientX
		const startWidth = sidebarWidth()
		let latestWidth = startWidth
		setIsResizing(true)

		const onMove = (ev: PointerEvent) => {
			latestWidth = clampSidebarWidth(startWidth + (ev.clientX - startX))
			setSidebarWidth(latestWidth)
		}
		const finish = () => {
			win.removeEventListener('pointermove', onMove)
			win.removeEventListener('pointerup', finish)
			win.removeEventListener('pointercancel', finish)
			stopResizeDrag = undefined
			setIsResizing(false)
			writeStoredSidebarWidth(latestWidth)
		}
		stopResizeDrag = finish
		win.addEventListener('pointermove', onMove)
		win.addEventListener('pointerup', finish)
		win.addEventListener('pointercancel', finish)
	}

	const handleResizerKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'ArrowLeft') {
			e.preventDefault()
			const next = clampSidebarWidth(sidebarWidth() - 16)
			setSidebarWidth(next)
			writeStoredSidebarWidth(next)
		} else if (e.key === 'ArrowRight') {
			e.preventDefault()
			const next = clampSidebarWidth(sidebarWidth() + 16)
			setSidebarWidth(next)
			writeStoredSidebarWidth(next)
		} else if (e.key === 'Home') {
			e.preventDefault()
			const next = clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
			setSidebarWidth(next)
			writeStoredSidebarWidth(next)
		}
	}

	// The list is an auxiliary drawer on compact screens, never a navigation
	// state: background scans may change the selection at any moment, and only an
	// explicit open request (note icon, command or a list tap, all surfaced as an
	// openRequestSeq bump) closes the drawer to reveal a conflict.
	createEffect(
		on(
			() => props.openRequestSeq ?? 0,
			(seq, prev) => {
				if (seq > 0 && seq !== prev) setListOpen(false)
			},
		),
	)

	createEffect(
		on(
			() => props.selectedId,
			(next) => {
				if (!next) setListOpen(true)
			},
			// The initial null selection is just "not resolved yet" for an explicit
			// open request; only a later change to empty should reveal the list.
			{ defer: true },
		),
	)

	const textDetailIdentity = createMemo(
		() => {
			const d = props.detail
			if (!d || d.kind !== 'text') return null
			return {
				id: d.id,
				copyPath: d.selectedCopyPath ?? '',
				draftKey: d.draftKey ?? `${d.id}|${d.selectedCopyPath ?? ''}`,
				doc: d.document,
			}
		},
		undefined,
		{
			equals: (prev, next) =>
				prev === next ||
				(prev !== null &&
					next !== null &&
					prev.id === next.id &&
					prev.copyPath === next.copyPath &&
					prev.draftKey === next.draftKey &&
					prev.doc === next.doc),
		},
	)

	createComputed(
		on(textDetailIdentity, (identity) => {
			const saved = identity ? draftStore.get(identity.draftKey) : undefined
			setChoices(saved ? { ...saved.choices } : {})
			setCommonEdits(saved ? { ...saved.commonEdits } : {})
			setAutoFocusHunkId(null)
			setExpandedRef({})
			setExpandedCommon(saved ? { ...saved.expandedCommon } : {})
			setExpandedBase(saved ? { ...saved.expandedBase } : {})
			setHunkCursor(0)
		}),
	)

	const syncDraft = (
		nextChoices: Record<string, HunkChoice>,
		nextCommonEdits: Record<number, string>,
		nextCommon: Record<number, boolean>,
		nextBase: Record<string, boolean>,
	) => {
		const identity = textDetailIdentity()
		if (!identity) return
		draftStore.set(identity.draftKey, {
			choices: { ...nextChoices },
			commonEdits: { ...nextCommonEdits },
			expandedCommon: { ...nextCommon },
			expandedBase: { ...nextBase },
		})
	}

	const textDetail = () => (props.detail?.kind === 'text' ? props.detail : null)

	const hunkSegments = createMemo(() => {
		const d = textDetail()
		if (!d) return []
		return d.document.segments.filter(
			(seg): seg is ConflictHunkSegment => seg.kind === 'hunk',
		)
	})

	const resolvedCount = createMemo(() => {
		const map = choices()
		let count = 0
		for (const hunk of hunkSegments()) {
			if (map[hunk.id] !== undefined) count += 1
		}
		return count
	})

	const canSave = createMemo(() => {
		const d = textDetail()
		if (!d || props.busy) return false
		return resolvedCount() === d.document.hunkCount
	})

	const [binaryChoice, setBinaryChoice] = createSignal<BinaryChoice | null>(
		null,
	)
	const binaryDraftStore = new Map<string, BinaryChoice>()

	const binaryDetailIdentity = createMemo(() => {
		const d = props.detail
		if (!d || (d.kind !== 'image' && d.kind !== 'binary')) return null
		return d.draftKey ?? `${d.id}|${d.selectedCopyPath}`
	})

	createComputed(
		on(binaryDetailIdentity, (key) => {
			setBinaryChoice(key ? (binaryDraftStore.get(key) ?? null) : null)
		}),
	)

	const selectBinaryVersion = (next: BinaryChoice) => {
		const key = binaryDetailIdentity()
		setBinaryChoice(next)
		if (key) binaryDraftStore.set(key, next)
	}

	const canSaveBinary = createMemo(() => !props.busy && binaryChoice() !== null)

	const handleBinarySave = () => {
		const key = binaryDetailIdentity()
		const choice = binaryChoice()
		if (!key || !choice || props.busy) return
		binaryDraftStore.delete(key)
		if (choice === 'current') {
			props.onKeepCurrent()
		} else {
			props.onKeepCopy()
		}
	}

	const setHunkChoice = (hunkId: string, choice: HunkChoice) => {
		setChoices((prev) => {
			const next = { ...prev, [hunkId]: choice }
			syncDraft(next, commonEdits(), expandedCommon(), expandedBase())
			return next
		})
	}

	const clearHunkChoice = (hunkId: string) => {
		setChoices((prev) => {
			const next = { ...prev }
			delete next[hunkId]
			syncDraft(next, commonEdits(), expandedCommon(), expandedBase())
			return next
		})
		setAutoFocusHunkId((cur) => (cur === hunkId ? null : cur))
		setExpandedRef((prev) => {
			if (!prev[hunkId]) return prev
			const next = { ...prev }
			delete next[hunkId]
			return next
		})
	}

	const setCommonEdit = (
		segIndex: number,
		originalText: string,
		nextText: string,
	) => {
		setCommonEdits((prev) => {
			const next = { ...prev }
			if (nextText === originalText) {
				delete next[segIndex]
			} else {
				next[segIndex] = nextText
			}
			syncDraft(choices(), next, expandedCommon(), expandedBase())
			return next
		})
	}

	const revertCommonEdit = (segIndex: number) => {
		setCommonEdits((prev) => {
			const next = { ...prev }
			delete next[segIndex]
			syncDraft(choices(), next, expandedCommon(), expandedBase())
			return next
		})
	}

	const acceptAllMarkers = (side: 'left' | 'right') => {
		const hunks = hunkSegments()
		const next: Record<string, HunkChoice> = {}
		for (const hunk of hunks) {
			next[hunk.id] = { kind: side }
		}
		setChoices(next)
		syncDraft(next, commonEdits(), expandedCommon(), expandedBase())
		setAutoFocusHunkId(null)
	}

	const jumpToHunk = (direction: -1 | 1) => {
		const hunks = hunkSegments()
		if (hunks.length === 0) return
		const currentChoices = choices()
		const undecidedIndices: number[] = []
		for (let i = 0; i < hunks.length; i += 1) {
			if (currentChoices[hunks[i].id] === undefined) {
				undecidedIndices.push(i)
			}
		}
		const pool =
			undecidedIndices.length > 0
				? undecidedIndices
				: hunks.map((_, idx) => idx)

		const cur = hunkCursor()
		let targetIndex: number
		if (direction === 1) {
			const next = pool.find((idx) => idx > cur)
			targetIndex = next !== undefined ? next : pool[0]
		} else {
			const prevList = pool.filter((idx) => idx < cur)
			targetIndex =
				prevList.length > 0
					? prevList[prevList.length - 1]
					: pool[pool.length - 1]
		}
		setHunkCursor(targetIndex)
		const targetHunk = hunks[targetIndex]
		const el = hunkEls.get(targetHunk.id)
		el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
	}

	const handleSave = () => {
		const d = textDetail()
		if (!d || !canSave()) return
		const assembled = assembleConflictDocument(
			d.document,
			choices(),
			commonEdits(),
		)
		if (assembled !== null) {
			const identity = textDetailIdentity()
			if (identity) draftStore.delete(identity.draftKey)
			props.onSaveMerged(assembled)
		}
	}

	// The list is the conflict set's navigator: with no conflicts it has nothing
	// to show, so the whole sidebar (and the compact drawer) stays absent.
	const hasItems = () => props.items.length > 0

	const rootClass = () => {
		const classes = ['nutstore-conflict-resolver']
		if (isCompact()) classes.push('is-compact')
		if (isResizing()) classes.push('is-resizing')
		return classes.join(' ')
	}

	const closeList = () => setListOpen(false)

	return (
		<div
			ref={rootEl}
			class={rootClass()}
			onKeyDown={(e) => {
				if (e.key === 'Escape' && isCompact() && listOpen()) {
					e.stopPropagation()
					closeList()
				}
			}}
		>
			<Show when={isCompact() && hasItems()}>
				<div
					class={listOpen() ? 'ncr-drawer-scrim is-open' : 'ncr-drawer-scrim'}
					aria-hidden="true"
					onClick={closeList}
				/>
			</Show>
			<Show when={hasItems()}>
				<aside
					class={listOpen() ? 'ncr-sidebar is-open' : 'ncr-sidebar'}
					aria-hidden={isCompact() && !listOpen() ? 'true' : undefined}
				>
					<div class="ncr-sidebar-header">
						<div class="ncr-sidebar-title">
							<span>{t('conflictResolver.title')}</span>
							<span class="ncr-count-pill">{props.items.length}</span>
						</div>
						<button
							type="button"
							class="clickable-icon ncr-refresh-btn"
							aria-label={t('conflictResolver.refresh')}
							title={t('conflictResolver.refresh')}
							disabled={props.busy}
							onClick={() => props.onRefresh()}
						>
							<ObsidianIcon
								name="refresh-cw"
								class={props.scanning ? 'nutstore-sync-spinning' : undefined}
							/>
						</button>
					</div>

					<div class="ncr-list" role="list">
						<For each={props.items}>
							{(item) => (
								<button
									type="button"
									role="listitem"
									class={
										item.id === props.selectedId
											? 'ncr-list-item is-selected'
											: 'ncr-list-item'
									}
									disabled={props.busy}
									onClick={() => {
										props.onSelectItem(item.id)
										closeList()
									}}
								>
									<div class="ncr-list-item-main">
										<span class="ncr-list-item-name">{item.displayName}</span>
										<span class={`ncr-badge ncr-badge--${item.badgeKind}`}>
											{badgeLabel(item)}
										</span>
									</div>
									<Show when={item.folderPath}>
										<div class="ncr-list-item-path">{item.folderPath}</div>
									</Show>
								</button>
							)}
						</For>
					</div>
				</aside>
			</Show>

			<Show when={!isCompact() && hasItems()}>
				<div
					class={isResizing() ? 'ncr-resizer is-dragging' : 'ncr-resizer'}
					role="separator"
					aria-orientation="vertical"
					aria-label={t('conflictResolver.resizeSidebar')}
					aria-valuenow={sidebarWidth()}
					aria-valuemin={MIN_SIDEBAR_WIDTH}
					aria-valuemax={MAX_SIDEBAR_WIDTH}
					tabIndex={0}
					onPointerDown={startSidebarResize}
					onDblClick={() => {
						const next = clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
						setSidebarWidth(next)
						writeStoredSidebarWidth(next)
					}}
					onKeyDown={handleResizerKeyDown}
				/>
			</Show>

			<main class="ncr-workspace">
				<Show
					when={props.detail}
					fallback={
						<div class="ncr-empty-state">
							<Show when={isCompact() && hasItems()}>
								<button
									type="button"
									class="ncr-back-btn"
									onClick={() => setListOpen(true)}
								>
									<ObsidianIcon name="panel-left" />
									<span>{t('conflictResolver.openList')}</span>
								</button>
							</Show>
							<ObsidianIcon
								name={hasItems() ? 'git-merge' : 'check-circle-2'}
								class="ncr-empty-icon"
							/>
							<div class="ncr-empty-label">
								{hasItems()
									? t('conflictResolver.selectConflict')
									: t('conflictResolver.empty')}
							</div>
							<Show when={!hasItems()}>
								<button
									type="button"
									class="ncr-cmd-btn ncr-empty-refresh"
									disabled={props.busy}
									onClick={() => props.onRefresh()}
								>
									<ObsidianIcon
										name="refresh-cw"
										class={
											props.scanning ? 'nutstore-sync-spinning' : undefined
										}
									/>
									<span>{t('conflictResolver.refresh')}</span>
								</button>
							</Show>
						</div>
					}
				>
					{(detail) => {
						const pathParts = () => splitDisplayPath(detail().path)
						return (
							<>
								<header class="ncr-detail-header">
									<div class="ncr-command-bar">
										<div class="ncr-detail-title-row">
											<Show when={isCompact()}>
												<button
													type="button"
													class="clickable-icon ncr-list-toggle-btn"
													aria-label={t('conflictResolver.openList')}
													title={t('conflictResolver.openList')}
													aria-expanded={listOpen()}
													onClick={() => setListOpen(true)}
												>
													<ObsidianIcon name="panel-left" />
												</button>
											</Show>
											<div class="ncr-detail-path" title={detail().path}>
												<Show when={pathParts().folder}>
													<span class="ncr-detail-folder">
														{pathParts().folder}
													</span>
												</Show>
												<span class="ncr-detail-filename">
													{pathParts().name}
												</span>
											</div>
											<Show
												when={
													detail().kind !== 'orphan-text' &&
													detail().kind !== 'orphan-image' &&
													detail().kind !== 'orphan-binary'
												}
											>
												<button
													type="button"
													class="clickable-icon ncr-open-btn"
													aria-label={t('conflictResolver.openFile')}
													title={t('conflictResolver.openFile')}
													onClick={() => props.onOpenFile(detail().path)}
												>
													<ObsidianIcon name="external-link" />
												</button>
											</Show>
										</div>

										<div class="ncr-detail-toolbar">
											<Switch>
												<Match when={detail().kind === 'text'}>
													{(() => {
														const d = () =>
															detail() as Extract<
																ConflictDetailState,
																{ kind: 'text' }
															>
														return (
															<>
																<div class="ncr-progress-group">
																	<span class="ncr-progress-text">
																		{t('conflictResolver.progress', {
																			resolved: resolvedCount(),
																			total: d().document.hunkCount,
																		})}
																	</span>
																	<Show when={d().document.hunkCount > 0}>
																		<div class="ncr-jump-group">
																			<button
																				type="button"
																				class="clickable-icon ncr-jump-btn"
																				aria-label={t(
																					'conflictResolver.prevHunk',
																				)}
																				title={t('conflictResolver.prevHunk')}
																				onClick={() => jumpToHunk(-1)}
																			>
																				<ObsidianIcon name="chevron-up" />
																			</button>
																			<button
																				type="button"
																				class="clickable-icon ncr-jump-btn"
																				aria-label={t(
																					'conflictResolver.nextHunk',
																				)}
																				title={t('conflictResolver.nextHunk')}
																				onClick={() => jumpToHunk(1)}
																			>
																				<ObsidianIcon name="chevron-down" />
																			</button>
																		</div>
																	</Show>
																</div>

																<div class="ncr-toolbar-actions">
																	<Show
																		when={d().source === 'copy'}
																		fallback={
																			<>
																				<button
																					type="button"
																					class="ncr-cmd-btn"
																					disabled={props.busy}
																					onClick={() =>
																						acceptAllMarkers('left')
																					}
																				>
																					{t(
																						'conflictResolver.acceptAllCurrent',
																					)}
																				</button>
																				<button
																					type="button"
																					class="ncr-cmd-btn"
																					disabled={props.busy}
																					onClick={() =>
																						acceptAllMarkers('right')
																					}
																				>
																					{t(
																						'conflictResolver.acceptAllIncoming',
																					)}
																				</button>
																			</>
																		}
																	>
																		<button
																			type="button"
																			class="ncr-cmd-btn"
																			disabled={props.busy}
																			onClick={() => props.onKeepCurrent()}
																		>
																			{t('conflictResolver.keepCurrent')}
																		</button>
																		<button
																			type="button"
																			class="ncr-cmd-btn"
																			disabled={props.busy}
																			onClick={() => props.onKeepCopy()}
																		>
																			{t('conflictResolver.keepCopy')}
																		</button>
																	</Show>
																	<button
																		type="button"
																		class="mod-cta ncr-cmd-btn"
																		disabled={!canSave()}
																		onClick={handleSave}
																	>
																		{t('conflictResolver.save')}
																	</button>
																</div>
															</>
														)
													})()}
												</Match>

												<Match when={detail().kind === 'identical'}>
													<div class="ncr-toolbar-actions">
														<button
															type="button"
															class="mod-cta ncr-cmd-btn"
															disabled={props.busy}
															onClick={() => props.onTrashCopy()}
														>
															{t('conflictResolver.trashCopy')}
														</button>
													</div>
												</Match>

												<Match
													when={
														detail().kind === 'image' ||
														detail().kind === 'binary'
													}
												>
													<div class="ncr-toolbar-actions">
														<button
															type="button"
															class="mod-cta ncr-cmd-btn"
															disabled={!canSaveBinary()}
															onClick={handleBinarySave}
														>
															{t('conflictResolver.save')}
														</button>
													</div>
												</Match>

												<Match
													when={
														detail().kind === 'orphan-text' ||
														detail().kind === 'orphan-image' ||
														detail().kind === 'orphan-binary'
													}
												>
													<div class="ncr-toolbar-actions">
														<button
															type="button"
															class="mod-warning ncr-cmd-btn"
															disabled={props.busy}
															onClick={() => props.onTrashCopy()}
														>
															{t('conflictResolver.trashOrphan')}
														</button>
														<button
															type="button"
															class="mod-cta ncr-cmd-btn"
															disabled={props.busy}
															onClick={() => props.onRestoreOrphan()}
														>
															{t('conflictResolver.restoreOrphan')}
														</button>
													</div>
												</Match>
											</Switch>
										</div>
									</div>

									<Show when={getCopyTabs(detail())}>
										{(tabs) => (
											<CopyTabs
												copies={tabs().copies}
												selectedCopyPath={tabs().selectedCopyPath}
												disabled={props.busy}
												onSelectCopy={props.onSelectCopy}
											/>
										)}
									</Show>
								</header>

								<div class="ncr-detail-scroll">
									<Switch>
										<Match when={detail().kind === 'loading'}>
											<div class="ncr-empty-state">
												<div class="ncr-empty-label">
													{t('conflictResolver.loading')}
												</div>
											</div>
										</Match>

										<Match when={detail().kind === 'error'}>
											<div class="ncr-empty-state">
												<div class="ncr-empty-label">
													{(
														detail() as Extract<
															ConflictDetailState,
															{ kind: 'error' }
														>
													).message || t('conflictResolver.loadFailed')}
												</div>
											</div>
										</Match>
										<Match when={detail().kind === 'unverified-copy'}>
											<div class="ncr-empty-state">
												<div class="ncr-empty-label">
													{t('conflictResolver.unverifiedCopy')}
												</div>
											</div>
										</Match>

										<Match when={detail().kind === 'text'}>
											{(() => {
												const d = () =>
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'text' }
													>
												return (
													<div class="ncr-document">
														<For each={d().document.segments}>
															{(segment, index) => (
																<Show
																	when={segment.kind === 'hunk'}
																	fallback={(() => {
																		const commonSeg = segment as Extract<
																			ConflictSegment,
																			{ kind: 'common' }
																		>
																		return (
																			<CommonSegmentView
																				segment={commonSeg}
																				editedText={commonEdits()[index()]}
																				expanded={Boolean(
																					expandedCommon()[index()],
																				)}
																				busy={props.busy}
																				onToggle={() =>
																					setExpandedCommon((prev) => {
																						const next = {
																							...prev,
																							[index()]: !prev[index()],
																						}
																						syncDraft(
																							choices(),
																							commonEdits(),
																							next,
																							expandedBase(),
																						)
																						return next
																					})
																				}
																				onChangeText={(nextText) =>
																					setCommonEdit(
																						index(),
																						commonSeg.lines.join('\n'),
																						nextText,
																					)
																				}
																				onRevert={() =>
																					revertCommonEdit(index())
																				}
																			/>
																		)
																	})()}
																>
																	{(() => {
																		const hunk = segment as ConflictHunkSegment
																		return (
																			<HunkSegmentView
																				hunk={hunk}
																				source={d().source}
																				choice={choices()[hunk.id]}
																				autoFocusEditor={
																					autoFocusHunkId() === hunk.id
																				}
																				showReference={Boolean(
																					expandedRef()[hunk.id],
																				)}
																				baseExpanded={Boolean(
																					expandedBase()[hunk.id],
																				)}
																				currentMtime={d().currentMeta.mtime}
																				copyMtime={d().copyMeta?.mtime}
																				busy={props.busy}
																				onRegisterEl={(el) =>
																					hunkEls.set(hunk.id, el)
																				}
																				onUnregisterEl={(el) => {
																					if (hunkEls.get(hunk.id) === el) {
																						hunkEls.delete(hunk.id)
																					}
																				}}
																				onSelectChoice={(choice) => {
																					setAutoFocusHunkId(null)
																					setHunkChoice(hunk.id, choice)
																				}}
																				onStartDirectEdit={() => {
																					setAutoFocusHunkId(hunk.id)
																					setExpandedRef((prev) => ({
																						...prev,
																						[hunk.id]: true,
																					}))
																					setHunkChoice(hunk.id, {
																						kind: 'custom',
																						text: hunk.leftLines.join('\n'),
																					})
																				}}
																				onToggleReference={() =>
																					setExpandedRef((prev) => ({
																						...prev,
																						[hunk.id]: !prev[hunk.id],
																					}))
																				}
																				onReopen={() =>
																					clearHunkChoice(hunk.id)
																				}
																				onToggleBase={() =>
																					setExpandedBase((prev) => {
																						const next = {
																							...prev,
																							[hunk.id]: !prev[hunk.id],
																						}
																						syncDraft(
																							choices(),
																							commonEdits(),
																							expandedCommon(),
																							next,
																						)
																						return next
																					})
																				}
																			/>
																		)
																	})()}
																</Show>
															)}
														</For>
													</div>
												)
											})()}
										</Match>

										<Match when={detail().kind === 'identical'}>
											{(() => {
												const d = () =>
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'identical' }
													>
												return (
													<div class="ncr-binary-stage">
														<div class="ncr-notice-card">
															<ObsidianIcon name="check-circle-2" />
															<span>
																{t('conflictResolver.identicalNotice')}
															</span>
														</div>
														<div class="ncr-cards-grid">
															<div class="ncr-media-card">
																<div class="ncr-card-header">
																	<span class="ncr-card-title">
																		{t('conflictResolver.currentLabel')}
																	</span>
																</div>
																<MetaRows meta={d().currentMeta} />
															</div>
															<div class="ncr-media-card">
																<div class="ncr-card-header">
																	<span class="ncr-card-title">
																		{t('conflictResolver.copyLabel')}
																	</span>
																</div>
																<MetaRows meta={d().copyMeta} />
															</div>
														</div>
													</div>
												)
											})()}
										</Match>

										<Match when={detail().kind === 'image'}>
											<ImageComparisonView
												detail={
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'image' }
													>
												}
												busy={props.busy}
												choice={binaryChoice()}
												onSelect={selectBinaryVersion}
											/>
										</Match>

										<Match when={detail().kind === 'binary'}>
											{(() => {
												const d = () =>
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'binary' }
													>
												return (
													<div class="ncr-binary-stage">
														<div class="ncr-image-grid">
															<MediaVersionCard
																side="left"
																title={t('conflictResolver.currentLabel')}
																meta={d().currentMeta}
																dimensions=""
																selected={binaryChoice() === 'current'}
																disabled={props.busy}
																onSelect={() => selectBinaryVersion('current')}
															/>
															<MediaVersionCard
																side="right"
																title={t('conflictResolver.copyLabel')}
																meta={d().copyMeta}
																dimensions=""
																selected={binaryChoice() === 'copy'}
																disabled={props.busy}
																onSelect={() => selectBinaryVersion('copy')}
															/>
														</div>
													</div>
												)
											})()}
										</Match>

										<Match when={detail().kind === 'orphan-text'}>
											{(() => {
												const d = () =>
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'orphan-text' }
													>
												return (
													<div class="ncr-document">
														<div class="ncr-orphan-meta">
															<MetaRows meta={d().copyMeta} />
														</div>
														<pre class="ncr-orphan-preview">{d().text}</pre>
													</div>
												)
											})()}
										</Match>

										<Match when={detail().kind === 'orphan-image'}>
											<OrphanImageView
												detail={
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'orphan-image' }
													>
												}
											/>
										</Match>

										<Match when={detail().kind === 'orphan-binary'}>
											{(() => {
												const d = () =>
													detail() as Extract<
														ConflictDetailState,
														{ kind: 'orphan-binary' }
													>
												return (
													<div class="ncr-binary-stage">
														<div class="ncr-media-card ncr-media-card--single">
															<div class="ncr-card-header">
																<span class="ncr-card-title">
																	{t('conflictResolver.copyLabel')}
																</span>
															</div>
															<MetaRows meta={d().copyMeta} />
														</div>
													</div>
												)
											})()}
										</Match>
									</Switch>
								</div>
							</>
						)
					}}
				</Show>
			</main>
		</div>
	)
}
