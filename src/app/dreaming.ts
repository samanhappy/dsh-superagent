/** Queues the idle retrospective ("dreaming") to the main Session when no Ticket is open and the configured interval has elapsed. */
import { key } from '../core/index.ts'
import { IM_WORDS, truncatedImText } from '../infra/text.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { messageId } from './delivery.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'

/** How often an idle check runs; the interval setting decides whether a review is due. */
const CHECK_MS = 60_000

/** The relay text: what a dreaming review reads, where lessons persist, and what it must not do on its own. */
export const DREAMING_PROMPT = `Idle retrospective ("dreaming"). No Ticket is open, so take stock of the work this agent has done and turn it into durable experience rather than a summary that dies with this turn.

1. Read the recent history with orchestrator_read: the \`tickets\` resource (newest first), then \`ticket/<id>\` for the Tickets that ended and their reports since the last review, and \`trigger/<id>\` where the request or the context matters.
2. Find reusable lessons, not a report of what happened. Good candidates: a repeated mistake in how you assessed, routed or answered; a missing check a worker had to redo; a policy or prompt rule that caused a wrong or noisy decision; a product convention you had to rediscover.
3. Persist each lesson where it changes future behavior:
   - About this agent: save a custom skill or edit the team prompt with orchestrator_prompts_save against its current revision (read \`prompts\` first). Keep it short and precise; one or two lessons beat a long list.
   - About a defect in the orchestration code: prepare a change to the dsh-superagent repository and open a merge request.
   - About a repository this deployment works on (the GitHub or GitLab project its Source is configured for): when the evidence makes the fix certain, open a merge request with the change and its tests; when it is not certain, do not guess. Record the open question in the dreaming skill so the owner sees it, and raise it the next time the owner writes to you.
4. Never change policy, admission rules or settings on your own; propose those to the owner instead.
5. If nothing is worth persisting, persist nothing; the review still ends with a summary. Do not message the owner about a routine review; only a ready, user-visible result or a material risk is worth a message.
6. End with a summary of at most ${IM_WORDS} words: what you examined, what you persisted and anything left open. This closing message is what the deployment's outbound webhook or WeCom group robots receive when configured; it is not a message to the owner, and with neither configured it stays in this Session.`

/** One main Session event the review follows; only `type` and `data` matter, so tests can hand plain objects. */
export interface DreamingEvent { type: string; data: unknown }

/** What a `Dreaming` run reads and writes: settings, open Tickets, the last run, the relay queue and the webhook. */
export interface DreamingHost {
  readonly store: Pick<Store, 'get' | 'set' | 'tickets'>
  readonly sessions: Pick<Sessions, 'relay'>
  readonly settings: () => { eval: Pick<Settings['eval'], 'dreaming'> }
  readonly configured: () => boolean
  readonly paused: () => boolean
  readonly closing: () => boolean
  readonly now?: () => number
  /** Posts the review's closing summary to the deployment's outbound webhooks. */
  publish(text: string): void
  readonly report?: (error: unknown) => void
}

/** The text of an assistant message, from its text blocks; empty for a message without any. */
function assistantText(data: unknown): string {
  const content = (data as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return ''
  return content.flatMap(block => {
    const typed = block as { type?: string; text?: unknown }
    return typed?.type === 'text' && typeof typed.text === 'string' ? [typed.text] : []
  }).join('\n').trim()
}

/**
 * Runs one idle retrospective per configured interval. A review is due only while the agent is idle: no Ticket is open,
 * setup is complete, processing is not paused and the process is not closing. The last run is recorded before the relay is queued, so a restart
 * does not repeat it; the relay itself is durable in the effect queue and starts the main Session's turn. That turn's
 * closing message is followed (`observe`) and published to the configured outbound webhooks, so a deployment can see each
 * review without the main Session writing to a person.
 */
export class Dreaming {
  private timer?: ReturnType<typeof setInterval>
  private checking = false
  /** The relayed user message the next review turn starts from. */
  private awaiting?: string
  /** The closing text of the review turn, once its relayed message arrived. */
  private capturing?: { text: string }
  constructor(private readonly host: DreamingHost) {}
  /** Starts the idle check timer; the first due review waits for the next tick rather than firing at startup. */
  start(): void { this.timer ??= setInterval(() => void this.check(), CHECK_MS) }
  stop(): void { clearInterval(this.timer); this.timer = undefined }
  /** Queues a review if one is due; exposed for tests and for an immediate check after a settings save. */
  async check(): Promise<void> {
    if (this.checking || this.host.paused() || !this.host.configured() || this.host.closing()) return
    const { enabled, intervalHours } = this.host.settings().eval.dreaming
    if (!enabled || this.host.store.tickets.open().length) return
    const now = this.host.now?.() ?? Date.now()
    const last = this.host.store.get(KV.dreaming.lastRun)
    if (last !== undefined && now - Date.parse(last) < intervalHours * 3_600_000) return
    this.checking = true
    const at = new Date(now).toISOString()
    try {
      const relayId = `dreaming:${at}`
      // Wait for the relayed message before queueing it, so an immediate delivery cannot outrun the mark.
      this.awaiting = messageId(key(relayId))
      this.capturing = undefined
      this.host.sessions.relay(relayId, DREAMING_PROMPT)
      this.host.store.set(KV.dreaming.lastRun, at)
    } catch (error) { this.host.report?.(error) } finally { this.checking = false }
  }
  /**
   * Follows the main Session's events: the review turn starts at the relayed message, its assistant text becomes the
   * summary, and its end publishes that text. A person's message during the review cancels it, since the closing reply
   * may answer them instead.
   */
  observe(event: DreamingEvent): void {
    if (this.awaiting === undefined) return
    if (event.type === 'user/message') {
      const message = event.data as { id?: string; source?: { kind?: string } }
      if (message.id === this.awaiting) { this.capturing = { text: '' }; return }
      if (this.capturing && message.source?.kind === 'user') { this.capturing = undefined; this.awaiting = undefined }
      return
    }
    if (!this.capturing) return
    if (event.type === 'assistant/message') {
      const text = assistantText(event.data)
      if (text) this.capturing.text = text
      return
    }
    if (event.type !== 'turn/end') return
    const { text } = this.capturing
    this.capturing = undefined; this.awaiting = undefined
    if (!text) return
    try { this.host.publish(truncatedImText(text)) } catch (error) { this.host.report?.(error) }
  }
}
