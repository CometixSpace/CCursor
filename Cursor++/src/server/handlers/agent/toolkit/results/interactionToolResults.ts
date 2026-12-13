import { getFetchConfig, getSearchConfig } from '../../../../config/searchConfigStore';
import { clipText, searchQueries } from '../../webSearch';
import {
    arr,
    bool,
    enumLike,
    envelope,
    obj,
    resultCase,
    str,
    truncate,
    type ToolResultEnvelope,
} from './shared';

export function buildLocalInteractionToolResult(cursorToolType: string, input: Record<string, unknown>): ToolResultEnvelope | null {
    switch (cursorToolType) {
        case 'updateTodosToolCall': {
            const todos = arr<Record<string, unknown>>(input.todos);
            return {
                result: {
                    case: 'success',
                    value: {
                        todos,
                        totalCount: todos.length,
                        wasMerge: bool(input.merge),
                    },
                },
            };
        }
        case 'webSearchToolCall':
            return { result: { case: 'error', value: { error: 'missing web search result' } } };
        case 'webFetchToolCall':
            return { result: { case: 'error', value: { error: 'missing web fetch result', url: str(input.url) } } };
        case 'askQuestionToolCall':
            return { result: { case: 'error', value: { errorMessage: 'ask question response missing' } } };
        default:
            return null;
    }
}

export function buildAskQuestionResultFromInteractionResponse(response: Record<string, unknown> | null): ToolResultEnvelope {
    const result = obj(obj(response).askQuestionInteractionResponse).result;
    const rc = resultCase(result);
    return rc ? { result: rc } : { result: { case: 'error', value: { errorMessage: 'missing ask question response' } } };
}

export function buildWebSearchApprovalResultFromInteractionResponse(
    response: Record<string, unknown> | null,
): { approved: boolean; result?: ToolResultEnvelope } {
    const payload = obj(obj(response).webSearchRequestResponse);
    if (payload.approved) return { approved: true };
    if (payload.rejected) return { approved: false, result: { result: { case: 'rejected', value: { reason: str(obj(payload.rejected).reason, 'rejected') } } } };
    return { approved: false, result: { result: { case: 'error', value: { error: 'missing approval response' } } } };
}

export function buildWebFetchApprovalResultFromInteractionResponse(
    response: Record<string, unknown> | null,
): { approved: boolean; result?: ToolResultEnvelope } {
    const payload = obj(obj(response).webFetchRequestResponse);
    if (payload.approved) return { approved: true };
    if (payload.rejected) return { approved: false, result: { result: { case: 'rejected', value: { reason: str(obj(payload.rejected).reason, 'rejected') } } } };
    return { approved: false, result: { result: { case: 'error', value: { error: 'missing approval response', url: '' } } } };
}

export function normalizeInteractionToolResult(
    cursorToolType: string,
    resultCaseName: string,
    value: Record<string, unknown>,
    input: Record<string, unknown>,
): ToolResultEnvelope | null {
    switch (cursorToolType) {
        case 'webSearchToolCall':
            if (resultCaseName === 'success') {
                return envelope('success', {
                    references: arr<Record<string, unknown>>(value.references).map(reference => ({
                        title: str(reference.title),
                        url: str(reference.url),
                        chunk: str(reference.chunk),
                    })),
                });
            }
            return envelope(resultCaseName || 'error', value);
        case 'webFetchToolCall':
            if (resultCaseName === 'success') {
                return envelope('success', {
                    url: str(value.url, str(input.url)),
                    markdown: str(value.markdown),
                });
            }
            if (resultCaseName === 'error') {
                return envelope('error', {
                    url: str(value.url, str(input.url)),
                    error: str(value.error, 'web fetch error'),
                });
            }
            return envelope(resultCaseName || 'error', value);
        case 'updateTodosToolCall':
            if (resultCaseName === 'success') {
                const todos = arr<Record<string, unknown>>(value.todos).map(todo => ({
                    ...todo,
                    id: str(todo.id),
                    content: str(todo.content),
                    status: enumLike(todo.status, 0),
                }));
                return envelope('success', {
                    todos,
                    totalCount: value.totalCount ?? todos.length,
                    wasMerge: bool(value.wasMerge),
                });
            }
            return envelope(resultCaseName || 'error', value);
        default:
            return null;
    }
}

function searchDigest(value: Record<string, unknown>, input: Record<string, unknown>): string {
    const { maxOutputChars, maxSnippetChars } = getSearchConfig();
    const references = arr<Record<string, unknown>>(value.references);
    const query = str(value.query) || searchQueries(input).join(' | ');
    const providers = arr<string>(value.providers).join(', ');
    const summary = [
        `Query: ${clipText(query, Math.floor(maxOutputChars / 8))}`,
        `Results: ${references.length}${providers ? ` | Providers: ${providers}` : ''}`,
        ...arr<string>(value.warnings).map(warning => `Warning: ${warning}`),
    ].join('\n');
    const answer = str(value.answer);
    const header = clipText(
        answer ? `${summary}\n\n### Answer\n${answer}` : summary,
        references.length ? Math.floor(maxOutputChars / 3) : maxOutputChars,
    );
    if (!references.length) return header;

    // Reserve every citation before allocating excerpts. Limit pathological
    // titles/URLs too, so one oversized result cannot displace later sources.
    const available = maxOutputChars - header.length;
    const share = Math.max(0, Math.floor(available / references.length) - 2);
    const items = references.map((ref, index) => {
        const sources = arr<string>(ref.sources).join(', ');
        const date = str(ref.publishedDate);
        const metadata = [sources && `Sources: ${sources}`, date && `Date: ${date}`].filter(Boolean).join(' | ');
        const title = `[${index + 1}] ${str(ref.title).replace(/\s+/g, ' ')}`;
        const citation = [clipText(title, Math.floor(share / 2)), str(ref.url), metadata].filter(Boolean).join('\n');
        return { prefix: `\n\n${clipText(citation, share)}`, chunk: str(ref.chunk) };
    });
    let remaining = available - items.reduce((sum, item) => sum + item.prefix.length, 0);
    const body = items.map(({ prefix, chunk }, index) => {
        const budget = Math.floor(remaining / (items.length - index)) - 1;
        const excerpt = clipText(chunk, Math.min(maxSnippetChars, budget));
        if (!excerpt) return prefix;
        remaining -= excerpt.length + 1;
        return `${prefix}\n${excerpt}`;
    });
    return clipText(header + body.join(''), maxOutputChars);
}

export function buildInteractionToolResultText(
    cursorToolType: string,
    toolResult: ToolResultEnvelope,
    resultCaseName: string,
    value: Record<string, unknown>,
    input: Record<string, unknown>,
): string | null {
    switch (cursorToolType) {
        case 'updateTodosToolCall': {
            if (resultCaseName === 'success') {
                const todos = arr<Record<string, unknown>>(value.todos);
                return truncate(todos.map(todo => `- [${String(enumLike(todo.status, ''))}] ${str(todo.content)} (${str(todo.id)})`).join('\n') || 'Updated todos');
            }
            return `Update todos ${resultCaseName || 'error'}: ${JSON.stringify(value)}`;
        }
        case 'webSearchToolCall':
            if (resultCaseName === 'success')
                return searchDigest(value, input);
            return `WebSearch ${resultCaseName}: ${str(value.error) || str(value.reason) || 'Search failed'}`;
        case 'webFetchToolCall':
            if (resultCaseName === 'success')
                return clipText(`URL: ${str(value.url, str(input.url))}\n\n${str(value.markdown)}`, getFetchConfig().maxOutputChars);
            return `WebFetch ${resultCaseName}: ${str(value.error) || str(value.reason) || 'Fetch failed'}`;
        case 'askQuestionToolCall':
            return truncate(JSON.stringify(toolResult, null, 2), 12000);
        default:
            return null;
    }
}
