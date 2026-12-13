/** Role models on new Sessions, routed as DSH 0.3 routes them: the Agent's own selection projection over the Session's events. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition, type Agent, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const events: SessionEvent[] = []
  const record = (event: { type: string; data: unknown }) => { events.push(event as unknown as SessionEvent) }
  const session = {
    snapshotEvents: () => events,
    // The header the next request is compared against, as a Session folds it from its last header event.
    requestHeader: () => events.filter(event => event.type === 'request/header').at(-1)?.data.header,
    append: (type: string, data: unknown) => record({ type, data }),
  }
  const agent = { session } as unknown as Agent
  const host = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  /** What the Agent's next step is routed by, as DSH's loop reads it: the recorded selection, else the Agent's own options. */
  const routed = () => new AgentModel(() => events.reduce<ModelSelectionProjectionState>((state, event) => modelSelectionProjectionDefinition.apply(state, event),
    { lastUsed: null, pending: null }), session as never, host).current()
  return { ctx, agent, resolve, flush, events, record, routed }
}
it('seeds a new Session with its role\'s model, which its selection projection then routes, and saves it', async () => {
  const { ctx, agent, resolve, flush, events, routed } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'low' })
  expect(resolve).toHaveBeenCalledWith({ provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'low' })
  expect(events).toEqual([{ type: 'model/selection', data: { provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'low' } }])
  expect(routed()).toEqual({ provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'low' })
  expect(flush).toHaveBeenCalledOnce()
})
it.each(['header', 'selection'])('preserves a resumed Session with an existing %s', async kind => {
  const { ctx, agent, resolve, events, record } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  record(kind === 'header' ? { type: 'request/header', data: { header: { config: existing } } } : { type: 'model/selection', data: existing })
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(events).toHaveLength(1)
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, events, routed } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(routed()).toEqual({ provider: 'host', model: 'default', reasoningEffort: 'high' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(events).toEqual([])
})
