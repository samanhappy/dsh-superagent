/** The provider-grouped model catalog behind the `models` resources and the panel's model fields. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { buildModelCatalog } from '../src/app/models.ts'
import { inject } from '../src/index.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
/** A Host LLM registry whose providers list what `catalog` says, and whose exact-model lookups add reasoning to the models of `one`. */
function fixture(catalog: Record<string, { id: string; name: string; description?: string }[] | Error>) {
  const ctx = new Context(); contexts.push(ctx)
  const llm = {
    listProviders: vi.fn(() => Object.keys(catalog).map(id => ({ id, name: id.toUpperCase() }))),
    listModels: vi.fn(async (provider: string) => {
      const models = catalog[provider]!
      if (models instanceof Error) throw models
      return models.map(model => ({ provider, ...model }))
    }),
    resolveModelInfo: vi.fn(async (provider: string, model: string) => ({ provider, id: model, name: model,
      ...provider === 'one' ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: 'Slow' }], defaultEffort: 'low' } } : {} })),
  }
  ctx.reflect.provide('llm', llm)
  ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'two', model: 'm2', reasoningEffort: 'high' }) })
  return { ctx, llm }
}

it('groups each provider\'s models with their reasoning efforts, and names the DSH default and the routable providers', async () => {
  const { ctx, llm } = fixture({ one: [{ id: 'm1', name: 'Model one', description: 'Fast' }], two: [{ id: 'm2', name: 'Model two' }] })
  expect(await buildModelCatalog(ctx)).toEqual({
    default: { provider: 'two', model: 'm2', reasoningEffort: 'high' },
    routableProviders: ['one', 'two'],
    groups: [
      { id: 'one', name: 'ONE', models: [{ id: 'm1', name: 'Model one', description: 'Fast', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: 'Slow' }],
        defaultEffort: 'low' } }] },
      { id: 'two', name: 'TWO', models: [{ id: 'm2', name: 'Model two' }] },
    ],
    failures: [],
  })
  expect(llm.resolveModelInfo).toHaveBeenCalledWith('one', 'm1')
})

it('isolates a provider whose catalog lookup fails, and drops one that lists no model', async () => {
  const { ctx } = fixture({ one: [{ id: 'm1', name: 'Model one' }], empty: [], broken: new Error('catalog offline') })
  expect(await buildModelCatalog(ctx)).toMatchObject({ routableProviders: ['one'], groups: [{ id: 'one' }],
    failures: [{ id: 'broken', name: 'BROKEN', message: 'catalog offline' }] })
})

it('declares the default-model service so Cordis lets the catalog read it from the plugin fiber', async () => {
  const ctx = new Context(); contexts.push(ctx)
  const services: Record<string, unknown> = Object.fromEntries(inject.map(name => [name, {}]))
  services.llm = {
    listProviders: () => [{ id: 'two', name: 'TWO' }],
    listModels: async () => [{ id: 'm2', name: 'Model two', provider: 'two' }],
    resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
  }
  services.agentDefaultModel = { currentSelection: () => ({ provider: 'two', model: 'm2' }) }
  // A sibling plugin provides the Host services, so Cordis only admits a plugin's declared injects.
  await ctx.plugin({ name: 'host', apply(host) {
    for (const [name, service] of Object.entries(services)) host.provide(name, service)
  } }).await()
  let catalog: Awaited<ReturnType<typeof buildModelCatalog>> | undefined
  await ctx.plugin({ name: 'superagent-models', inject: [...inject], async apply(plugin) {
    catalog = await buildModelCatalog(plugin)
  } }).await()
  expect(catalog?.default).toEqual({ provider: 'two', model: 'm2' })
})
