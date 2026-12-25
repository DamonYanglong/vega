/**
 * Global settings of Vega (shared by every channel): the auxiliary model of the background work (fastModel) and the delivery policy for a busy session (busyDelivery).
 * Independent of the message channels; a change takes effect in memory at once and is persisted in the storage domain.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { RouteStore } from './contract.js'
import type { BusyDeliveryMode } from './ports.js'

const KEY = 'vega-settings:v1'
const LEGACY_FAST_KEY = 'fast-model:v1'
const revision = z.string().min(1).max(64)
const busyMode = z.enum(['follow-dsh', 'steer', 'wait-idle', 'queue'])
const fastModelSpec = z
  .string()
  .max(160)
  .refine(s => s === '' || (/^[A-Za-z0-9_./:-]+$/.test(s) && !/[\s\p{Cc}\p{Cf}]/u.test(s)))

export interface FastModelOption {
  value: string
  providerId: string
  provider: string
  name: string
  flash?: boolean
}

export interface FastModelCatalog {
  availableModels: FastModelOption[]
  primaryProvider?: string
  primaryModel?: string
  autoResolvedModel?: string
}

export interface SettingsView {
  revision: string
  fastModel: string
  busyDelivery: BusyDeliveryMode
  gitlabEnabled: boolean
  primaryProvider?: string
  primaryModel?: string
  autoResolvedModel?: string
  availableModels: FastModelOption[]
}

export const settingsCommand = z.strictObject({
  action: z.literal('save'),
  revision,
  fastModel: fastModelSpec,
  busyDelivery: busyMode.optional(),
  gitlabEnabled: z.boolean().optional(),
})

const storedSchema = z.strictObject({
  revision,
  fastModel: fastModelSpec.optional(),
  busyDelivery: busyMode.optional(),
  gitlabEnabled: z.boolean().optional(),
})

const legacyFastSchema = z.strictObject({
  revision: revision.optional(),
  fastModel: fastModelSpec,
})

type StoredSettings = z.infer<typeof storedSchema>
export type SettingsCommand = z.infer<typeof settingsCommand>

export interface VegaSettingsOptions {
  meta: RouteStore['meta']
  defaults: {
    fastModel: string
    busyDelivery: BusyDeliveryMode
    gitlabEnabled?: boolean
  }
  listModels(): Promise<FastModelCatalog>
  onChange(value: { fastModel: string; busyDelivery: BusyDeliveryMode; gitlabEnabled: boolean }): Promise<void> | void
}

export class VegaSettings {
  private saved?: StoredSettings
  private changing = false

  constructor(private readonly options: VegaSettingsOptions) {}

  get fastModel(): string {
    return this.saved?.fastModel ?? (this.options.defaults.fastModel.trim() || '')
  }

  get busyDelivery(): BusyDeliveryMode {
    return this.saved?.busyDelivery ?? this.options.defaults.busyDelivery
  }

  get gitlabEnabled(): boolean {
    return this.saved?.gitlabEnabled ?? (this.options.defaults.gitlabEnabled === true)
  }

  private get revision(): string {
    return this.saved?.revision ?? 'first'
  }

  private async readStored(): Promise<StoredSettings | undefined> {
    const row = await this.options.meta.get(KEY)
    if (row) {
      try { return storedSchema.parse(JSON.parse(row.value)) }
      catch { /* A damaged row falls back to the defaults. */ }
    }
    const legacy = await this.options.meta.get(LEGACY_FAST_KEY)
    if (legacy) {
      try {
        const parsed = legacyFastSchema.parse(JSON.parse(legacy.value))
        return { revision: parsed.revision ?? 'legacy', fastModel: parsed.fastModel }
      } catch { /* A damaged key of an older build is ignored. */ }
    }
    return undefined
  }

  private async validateFastModel(spec: string, catalog: FastModelCatalog): Promise<string> {
    const normalized = spec.trim()
    if (normalized === '' || normalized === 'off') return normalized
    if (normalized.toLowerCase() === 'off' || normalized.toLowerCase() === 'none') return 'off'
    if (
      catalog.availableModels.length > 0 &&
      !catalog.availableModels.some(m => m.value === normalized) &&
      normalized !== this.fastModel
    ) {
      throw new Error('INVALID')
    }
    return normalized
  }

  async init(): Promise<void> {
    this.saved = await this.readStored()
    if (this.saved) {
      await this.options.onChange({
        fastModel: this.fastModel,
        busyDelivery: this.busyDelivery,
        gitlabEnabled: this.gitlabEnabled,
      })
    }
  }

  async request(command?: SettingsCommand, signal?: AbortSignal): Promise<SettingsView> {
    signal?.throwIfAborted()
    const catalog = await this.options.listModels().catch((): FastModelCatalog => ({ availableModels: [] }))
    signal?.throwIfAborted()
    if (!command) return this.toView(catalog)
    if (this.changing || command.revision !== this.revision) throw new Error('STALE')
    this.changing = true
    try {
      const diskRev = (await this.readStored())?.revision ?? 'first'
      if (diskRev !== this.revision) throw new Error('STALE')
      const verifiedFast = await this.validateFastModel(command.fastModel, catalog)
      const nextBusy: BusyDeliveryMode = command.busyDelivery ?? this.busyDelivery
      const nextGitlab: boolean = command.gitlabEnabled ?? this.gitlabEnabled
      signal?.throwIfAborted()
      const next: StoredSettings = {
        revision: randomUUID(),
        fastModel: verifiedFast,
        busyDelivery: nextBusy,
        gitlabEnabled: nextGitlab,
      }
      await this.options.meta.put(KEY, { value: JSON.stringify(storedSchema.parse(next)) })
      this.saved = next
      await this.options.onChange({ fastModel: verifiedFast, busyDelivery: nextBusy, gitlabEnabled: nextGitlab })
      return this.toView(catalog)
    } finally {
      this.changing = false
    }
  }

  private toView(catalog: FastModelCatalog): SettingsView {
    return {
      revision: this.revision,
      fastModel: this.fastModel,
      busyDelivery: this.busyDelivery,
      gitlabEnabled: this.gitlabEnabled,
      availableModels: catalog.availableModels,
      ...(catalog.primaryProvider ? { primaryProvider: catalog.primaryProvider } : {}),
      ...(catalog.primaryModel ? { primaryModel: catalog.primaryModel } : {}),
      ...(catalog.autoResolvedModel ? { autoResolvedModel: catalog.autoResolvedModel } : {}),
    }
  }
}
