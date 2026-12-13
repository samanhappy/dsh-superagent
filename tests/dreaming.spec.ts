import { describe, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { DREAMING_PROMPT, Dreaming } from '../src/app/dreaming.ts'
import { messageId } from '../src/app/delivery.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { IM_WORDS, wordCount } from '../src/infra/text.ts'

const DAY = 24 * 3_600_000

function harness(overrides: { enabled?: boolean; intervalHours?: number; open?: boolean; configured?: boolean; paused?: boolean
  closing?: boolean; lastRun?: string; now?: number } = {}) {
  const values = new Map<string, unknown>()
  if (overrides.lastRun !== undefined) values.set(KV.dreaming.lastRun, overrides.lastRun)
  const relay = vi.fn()
  const publish = vi.fn()
  const host = {
    store: { get: (key: string) => values.get(key), set: (key: string, value: unknown) => { values.set(key, value) },
      tickets: { open: () => overrides.open ? [{ id: 't1' }] : [] } },
    sessions: { relay },
    settings: () => ({ eval: { dreaming: { enabled: overrides.enabled ?? true, intervalHours: overrides.intervalHours ?? 24 } } }),
    configured: () => overrides.configured ?? true,
    paused: () => overrides.paused ?? false,
    closing: () => overrides.closing ?? false,
    now: () => overrides.now ?? Date.parse('2026-11-25T00:00:00.000Z'),
    publish,
  }
  return { dreaming: new Dreaming(host as never), relay, publish, values }
}

describe('Dreaming', () => {
  it('relays the review to the main Session and records the run while the agent is idle', async () => {
    const { dreaming, relay, values } = harness()
    await dreaming.check()
    expect(relay).toHaveBeenCalledWith('dreaming:2026-11-25T00:00:00.000Z', DREAMING_PROMPT)
    expect(values.get(KV.dreaming.lastRun)).toBe('2026-11-25T00:00:00.000Z')
  })

  it('waits while a Ticket is open, and runs once it is idle again', async () => {
    const busy = harness({ open: true })
    await busy.dreaming.check()
    expect(busy.relay).not.toHaveBeenCalled()
    const idle = harness({ lastRun: new Date(Date.parse('2026-11-25T00:00:00.000Z') - DAY).toISOString() })
    await idle.dreaming.check()
    expect(idle.relay).toHaveBeenCalledTimes(1)
  })

  it('does not repeat a review within the configured interval, and runs it again after', async () => {
    const recent = harness({ lastRun: new Date(Date.parse('2026-11-25T00:00:00.000Z') - 3_600_000).toISOString() })
    await recent.dreaming.check()
    expect(recent.relay).not.toHaveBeenCalled()
    const due = harness({ lastRun: new Date(Date.parse('2026-11-25T00:00:00.000Z') - DAY).toISOString() })
    await due.dreaming.check()
    expect(due.relay).toHaveBeenCalledTimes(1)
  })

  it('stays quiet while processing is paused, and runs once it resumes', async () => {
    const paused = harness({ paused: true })
    await paused.dreaming.check()
    expect(paused.relay).not.toHaveBeenCalled()
    const resumed = harness({ lastRun: new Date(Date.parse('2026-11-25T00:00:00.000Z') - DAY).toISOString() })
    await resumed.dreaming.check()
    expect(resumed.relay).toHaveBeenCalledTimes(1)
  })

  it('stays quiet while disabled, unconfigured or closing', async () => {
    for (const options of [{ enabled: false }, { configured: false }, { closing: true }]) {
      const { dreaming, relay } = harness(options)
      await dreaming.check()
      expect(relay).not.toHaveBeenCalled()
    }
  })

  it('records one run when two checks overlap', async () => {
    const { dreaming, relay } = harness()
    await Promise.all([dreaming.check(), dreaming.check()])
    expect(relay).toHaveBeenCalledTimes(1)
  })

  it('persists lessons in prompts or merge requests, and never rewrites policy on its own', () => {
    expect(DREAMING_PROMPT).toContain('orchestrator_prompts_save')
    expect(DREAMING_PROMPT).toContain('merge request')
    expect(DREAMING_PROMPT).toContain('Never change policy')
    expect(DREAMING_PROMPT).toContain('Source is configured for')
    expect(DREAMING_PROMPT).toContain('outbound webhook')
    expect(DREAMING_PROMPT).toContain('closing message')
    expect(DREAMING_PROMPT).not.toMatch(/智能问数|ai-data|sunmeng/)
  })

  it('publishes the review turn\'s closing message to the outbound webhook when the turn ends', async () => {
    const { dreaming, publish } = harness()
    await dreaming.check()
    const relay = messageId(key('dreaming:2026-11-25T00:00:00.000Z'))
    dreaming.observe({ type: 'user/message', data: { id: relay } })
    dreaming.observe({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Checked 3 tickets; saved one lesson.' }] } } })
    dreaming.observe({ type: 'turn/end', data: { turn: 1 } })
    expect(publish).toHaveBeenCalledWith('Checked 3 tickets; saved one lesson.')
  })

  it('does not publish a review turn a person\'s message interrupted', async () => {
    const { dreaming, publish } = harness()
    await dreaming.check()
    dreaming.observe({ type: 'user/message', data: { id: messageId(key('dreaming:2026-11-25T00:00:00.000Z')) } })
    dreaming.observe({ type: 'user/message', data: { id: 'dsh-superagent:human', source: { kind: 'user' } } })
    dreaming.observe({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Sure.' }] } } })
    dreaming.observe({ type: 'turn/end', data: { turn: 1 } })
    expect(publish).not.toHaveBeenCalled()
  })

  it('cuts a closing message over the IM word limit before publishing', async () => {
    const { dreaming, publish } = harness()
    await dreaming.check()
    dreaming.observe({ type: 'user/message', data: { id: messageId(key('dreaming:2026-11-25T00:00:00.000Z')) } })
    const long = Array.from({ length: IM_WORDS + 20 }, () => 'word').join(' ')
    dreaming.observe({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: long }] } } })
    dreaming.observe({ type: 'turn/end', data: { turn: 1 } })
    const [text] = publish.mock.calls[0] as [string]
    expect(wordCount(text)).toBeLessThanOrEqual(IM_WORDS)
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('Dreaming settings', () => {
  it('defaults to off, once a day, with no summary target', () => {
    expect(SettingsSchema.parse({}).eval.dreaming).toEqual({ enabled: false, intervalHours: 24,
      webhookUrl: '', webhookHeaders: [], wecomGroupUrls: [], wecomChatId: '' })
  })

  it('accepts an interval from 1 to 168 hours', () => {
    expect(SettingsSchema.parse({ eval: { dreaming: { enabled: true, intervalHours: 6 } } }).eval.dreaming)
      .toEqual({ enabled: true, intervalHours: 6, webhookUrl: '', webhookHeaders: [], wecomGroupUrls: [], wecomChatId: '' })
    expect(() => SettingsSchema.parse({ eval: { dreaming: { intervalHours: 0 } } })).toThrow()
    expect(() => SettingsSchema.parse({ eval: { dreaming: { intervalHours: 169 } } })).toThrow()
  })

  it('accepts a JSON webhook with headers, WeCom group robots, and a conversation chatId', () => {
    const dreaming = SettingsSchema.parse({ eval: { dreaming: { webhookUrl: 'https://example.com/out',
      webhookHeaders: [{ name: 'Authorization', value: 'Bearer x' }], wecomGroupUrls: ['https://example.com/wecom'],
      wecomChatId: 'wecom:wrOBB' } } }).eval.dreaming
    expect(dreaming.webhookHeaders).toEqual([{ name: 'Authorization', value: 'Bearer x' }])
    expect(dreaming.wecomChatId).toBe('wrOBB')
    expect(() => SettingsSchema.parse({ eval: { dreaming: { webhookUrl: 'ftp://example.com/out' } } })).toThrow('http')
    expect(() => SettingsSchema.parse({ eval: { dreaming: { wecomGroupUrls: ['not-a-url'] } } })).toThrow('http')
  })
})
