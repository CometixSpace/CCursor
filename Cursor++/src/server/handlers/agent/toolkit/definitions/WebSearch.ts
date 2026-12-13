import type { LLMTool } from '../../../llm/types'
import type { ToolRegistryEntry } from '../types'
import { MAX_QUERIES, searchQueries, TIME_RANGES } from '../../webSearch'

function buildWebSearch(gemini = false): LLMTool {
  const today = new Date()
  const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  const string = gemini ? 'STRING' : 'string'
  const array = { type: gemini ? 'ARRAY' : 'array', items: { type: string } }
  return {
    name: 'WebSearch',
    description: `Today's date is ${date}. Proactively search the web to verify current facts, news, changing APIs, documentation, and release information. Use the current year for recent information unless the user specifies another period. Supply search_term or up to ${MAX_QUERIES} focused queries. Use source URLs to cite evidence and WebFetch to check important details in the original pages.`,
    inputSchema: {
      type: gemini ? 'OBJECT' : 'object',
      properties: {
        search_term: { type: string, description: 'One specific query. Include relevant versions or dates.' },
        queries: { ...array, minItems: 1, maxItems: MAX_QUERIES, description: 'Alternative to search_term. Searches run in parallel and results are combined.' },
        time_range: { type: string, enum: [...TIME_RANGES], description: 'Prefer recent results within the past day, week, month or year.' },
        include_domains: { ...array, description: 'Restrict results to these domains and their subdomains.' },
        exclude_domains: { ...array, description: 'Omit these domains and their subdomains.' },
        topic: { type: string, enum: ['general', 'news'] },
        depth: { type: string, enum: ['fast', 'deep'], description: 'Use deep for more thorough research when supported.' },
        max_results: { type: gemini ? 'NUMBER' : 'number', minimum: 1, maximum: 25, description: 'Total results across all queries.' },
        explanation: { type: string, description: 'Briefly explain why this search helps with the task.' },
      },
    },
  }
}

export const WebSearchTool: ToolRegistryEntry = {
  canonicalName: 'WebSearch',
  aliases: ['WebSearch'],
  cursorToolType: 'webSearchToolCall',
  execArgsType: null,
  // The registry is a singleton. Build descriptions on catalog lookup so an
  // extension host running overnight uses the new local date on the next turn.
  llmToolByProvider: {
    get anthropic() { return buildWebSearch() },
    get openai() { return buildWebSearch() },
    get gemini() { return buildWebSearch(true) },
  },
  buildStartedArgs: (input, callId) => ({
    searchTerm: searchQueries(input).join(' | '),
    ...(typeof input.explanation === 'string' ? { explanation: input.explanation } : {}),
    toolCallId: callId,
  }),
}
