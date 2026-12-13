/** The provider-grouped model catalog behind the `models` resources and the panel's model fields, which DSH 0.3 no longer serves. */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}
/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}
/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
}
/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}
/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}
/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/**
 * Describe every currently routable model from the Host LLM registry, as the Session controller did before DSH 0.3.
 * A provider whose catalog lookup fails is isolated as a failure, so the others still list.
 */
export async function buildModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const catalog = await Promise.all(ctx.llm.listProviders().map(async provider => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async model => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning = resolved.reasoning === undefined ? undefined : {
          efforts: resolved.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name,
            ...effort.description === undefined ? {} : { description: effort.description } })),
          ...resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort },
        }
        return { id: model.id, name: model.name, ...model.description === undefined ? {} : { description: model.description },
          ...reasoning === undefined ? {} : { reasoning } }
      }))
      return { group: { id: provider.id, name: provider.name, models: entries } }
    } catch (error) {
      return { failure: { id: provider.id, name: provider.name, message: error instanceof Error ? error.message : String(error) } }
    }
  }))
  const groups = catalog.flatMap(item => item.group ? [item.group] : []).filter(group => group.models.length > 0)
  return { default: { ...ctx.agentDefaultModel.currentSelection() }, routableProviders: groups.map(group => group.id), groups,
    failures: catalog.flatMap(item => item.failure ? [item.failure] : []) }
}
