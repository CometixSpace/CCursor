import { afterEach, describe, expect, it } from 'vitest'
import {
  lookupModel,
  mergeProvidersByTargetIds,
  resetProvidersCacheForTests,
  setProvidersForTests,
} from '../config/providersStore'
import { buildByokAvailableModels } from '../handlers/models/byokModelBuilder'
import { resolveModel } from '../handlers/models/mapper'
import {
  deriveProviderSlug,
  deriveSemanticModelId,
  isLegacyRandomModelId,
  normalizeAliases,
  sanitizeModelIdSegment,
  stripVariantSuffix,
  validateModelIdValue,
} from '../handlers/models/modelId'

describe('semantic model id helpers', () => {
  it('detects legacy random model IDs accurately', () => {
    expect(isLegacyRandomModelId('model-4vauvz')).toBe(true)
    expect(isLegacyRandomModelId('model-a1b2c3')).toBe(true)
    expect(isLegacyRandomModelId('gpt-5.4')).toBe(false)
    expect(isLegacyRandomModelId('wendavid/gpt-5.4')).toBe(false)
    expect(isLegacyRandomModelId('model-custom-name')).toBe(false)
  })

  it('derives clean ASCII provider slugs from names, URLs, and types', () => {
    expect(deriveProviderSlug({ name: 'WenDavid', type: 'openai-responses' })).toBe('wendavid')
    expect(deriveProviderSlug({ name: 'OpenRouter Pro', type: 'openai-chat' })).toBe('openrouter-pro')
    expect(deriveProviderSlug({ name: '中转A', baseUrl: 'https://api.coreloop.cool:50001/v1', type: 'openai-responses' })).toBe('coreloop')
    expect(deriveProviderSlug({ name: '本地代理', baseUrl: 'http://127.0.0.1:8080/v1', type: 'anthropic' })).toBe('local')
    expect(deriveProviderSlug({ name: '中文供应商', baseUrl: '', type: 'openai-responses' })).toBe('openai')
  })

  it('uses bare apiModel when unique, namespaces on cross-provider conflict, and suffixes on same-provider duplicate', () => {
    const providerA = { name: 'WenDavid', baseUrl: 'https://api.coreloop.cool/v1', type: 'openai-responses' }
    const providerB = { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', type: 'openai-chat' }

    // 1. Unique globally -> bare apiModel
    expect(deriveSemanticModelId('gpt-5.4', providerA, { usedIds: new Set(), otherProviderIds: new Set() })).toBe('gpt-5.4')

    // 2. Cross-provider conflict -> <provider-slug>/<apiModel>
    expect(
      deriveSemanticModelId('gpt-5.4', providerB, {
        usedIds: new Set(['gpt-5.4']),
        otherProviderIds: new Set(['gpt-5.4']),
      }),
    ).toBe('openrouter/gpt-5.4')

    // 3. Cross-provider conflict when namespaced is already taken -> -2
    expect(
      deriveSemanticModelId('gpt-5.4', providerB, {
        usedIds: new Set(['gpt-5.4', 'openrouter/gpt-5.4']),
        otherProviderIds: new Set(['gpt-5.4']),
      }),
    ).toBe('openrouter/gpt-5.4-2')

    // 4. Same-provider duplicate only -> <apiModel>-2
    expect(
      deriveSemanticModelId('gpt-5.4', providerA, {
        usedIds: new Set(['gpt-5.4']),
        otherProviderIds: new Set(),
      }),
    ).toBe('gpt-5.4-2')
  })

  it('sanitizes disallowed characters, validates IDs, strips variant suffixes, and normalizes aliases', () => {
    expect(sanitizeModelIdSegment(' /gpt-5.4 [fast] ')).toBe('gpt-5.4-fast')
    expect(validateModelIdValue('gpt-5.4')).toBeNull()
    expect(validateModelIdValue('wendavid/gpt-5.4')).toBeNull()
    expect(validateModelIdValue('gpt-5.4[high]')).toBeTruthy()
    expect(validateModelIdValue('gpt 5.4')).toBeTruthy()
    expect(stripVariantSuffix('gpt-5.4[reasoning=high]')).toBe('gpt-5.4')
    expect(stripVariantSuffix('gpt-5.4')).toBe('gpt-5.4')
    expect(normalizeAliases(['model-4vauvz', 'gpt-5.4', 'model-4vauvz', ' '], 'gpt-5.4')).toEqual(['model-4vauvz'])
    expect(normalizeAliases(['gpt-5.4'], 'gpt-5.4')).toBeUndefined()
  })
})

describe('providersStore aliases, AvailableModel.idAliases, mapper variant fallback & partial merge', () => {
  afterEach(() => {
    resetProvidersCacheForTests()
  })

  it('resolves legacy aliases in providersStore, exposes idAliases to Cursor, and strips variant suffixes', () => {
    setProvidersForTests({
      $schemaVersion: 1,
      providers: [
        {
          id: 'p1',
          name: 'WenDavid',
          type: 'openai-responses',
          baseUrl: 'https://api.coreloop.cool/v1',
          auth: { kind: 'apiKey', value: 'sk-test' },
          models: [
            {
              id: 'gpt-5.4',
              aliases: ['model-4vauvz'],
              apiModel: 'gpt-5.4',
              displayName: 'GPT-5.4',
              thinking: true,
              thinkingLevel: 'high',
              contextTokenLimit: 272_000,
              maxOutputTokens: 128_000,
              defaultOn: true,
            },
          ],
        },
      ],
    })

    // Primary ID & legacy alias both resolve to the same entry
    expect(lookupModel('gpt-5.4')?.model.apiModel).toBe('gpt-5.4')
    expect(lookupModel('model-4vauvz')?.model.id).toBe('gpt-5.4')

    // Variant suffix fallback in resolveModel
    expect(resolveModel('gpt-5.4[reasoning=high]').apiModel).toBe('gpt-5.4')
    expect(resolveModel('model-4vauvz[reasoning=high]').apiModel).toBe('gpt-5.4')

    // AvailableModel emits native idAliases for Cursor client history matching
    const avail = buildByokAvailableModels()
    expect(avail).toHaveLength(1)
    expect(avail[0]?.name).toBe('gpt-5.4')
    expect(avail[0]?.serverModelName).toBe('gpt-5.4')
    expect(avail[0]?.idAliases).toEqual(['model-4vauvz'])
  })

  it('merges single-provider saves by targetIds without clobbering concurrent edits to other providers', () => {
    const p1Old = { id: 'p1', name: 'P1', type: 'anthropic' as const, baseUrl: '', auth: { kind: 'apiKey' as const, value: 'k1' }, models: [] }
    const p2Disk = { id: 'p2', name: 'P2 Fresh', type: 'openai-chat' as const, baseUrl: '', auth: { kind: 'apiKey' as const, value: 'k2' }, models: [] }
    const p1New = { ...p1Old, name: 'P1 Updated' }
    const p2Stale = { ...p2Disk, name: 'P2 Stale' }

    const merged = mergeProvidersByTargetIds([p1Old, p2Disk], [p1New, p2Stale], ['p1'])
    expect(merged.map(p => p.name)).toEqual(['P1 Updated', 'P2 Fresh'])
  })
})
