import { describe, expect, it, vi } from 'vitest'
import { createAIRuntimeHarness } from '@test/harness/ai-runtime-harness'
import { enqueueUserSubmission } from '~/ai/chat/runtime/master-turn-scheduler'
import { RuntimeStates } from '~/ai/chat/runtime/runtime-state'
import { MessageFactory } from './message-factory'
import { MessageOps } from './message-ops'

describe('MessageOps', () => {
	it('protects the timeline and draft while the next submission is queued', async () => {
		const { app, state, store, session, master, persistSession } =
			createAIRuntimeHarness()
		const runtimes = new RuntimeStates(state)
		const runtime = runtimes.get(session.id)
		const notify = vi.fn()
		const ops = new MessageOps(
			app,
			state,
			runtimes,
			store,
			notify,
			vi.fn(),
			new MessageFactory(app, notify),
			() => true,
			vi.fn(),
		)
		const id = '记录 🌿'
		master.timeline.push({
			id,
			role: 'user',
			metadata: { createdAt: 1 },
			parts: [{ type: 'text', text: '前一条消息 📘' }],
		})
		runtime.draft.text = '草稿 ✍️'
		enqueueUserSubmission(runtime, { text: '下一条消息 📨', userContext: [] })

		ops.deleteMessage(id)
		await ops.recallMessage(id)

		expect(master.timeline.map((message) => message.id)).toEqual([id])
		expect(runtime.draft.text).toBe('草稿 ✍️')
		expect(persistSession).not.toHaveBeenCalled()
	})
})
