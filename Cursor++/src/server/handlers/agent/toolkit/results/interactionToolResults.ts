import type { SearchRef } from '../../web';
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
            return { result: { case: 'error', value: { error: 'web search is not implemented yet' } } };
        case 'webFetchToolCall':
            return { result: { case: 'error', value: { error: 'web fetch is not implemented yet', url: str(input.url) } } };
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
                    ...(value.outputLocation ? { outputLocation: obj(value.outputLocation) } : {}),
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

const MAX_SEARCH_CHARS = 28_000;
const MAX_SNIPPET_CHARS = 1_500;
const MAX_FETCH_CHARS = 32_000;

/** 省略号也计入上限, 切点落在代理对中间时退一位。 */
function clip(text: string, max: number): string {
    if (max <= 0) return '';
    if (text.length <= max) return text;
    return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/** 短的按实际长度扣除, 余下的平分, 与结果顺序无关。 */
function fairLimit(lengths: number[], budget: number): number {
    lengths.sort((a, b) => a - b);
    for (const [i, length] of lengths.entries()) {
        const share = Math.floor(budget / (lengths.length - i));
        if (length > share) return share;
        budget -= length;
    }
    return Infinity;
}

function formatWebSearch(query: string, refs: SearchRef[]): string {
    const heading = `Query: ${clip(query, 1_500)}\nResults: ${refs.length}`;
    const labels = refs.map((_, i) => `\n\n[${i + 1}] `);
    // 先留出所有引用。只有标题和 URL 本身就放不下时才缩短它们。
    const available = MAX_SEARCH_CHARS - heading.length - labels.reduce((n, label) => n + label.length + 1, 0);
    if (available < 0) return heading;
    const fieldLimit = fairLimit(refs.flatMap(r => [r.title.length, r.url.length]), available);
    const headers = refs.map((r, i) => `${labels[i]}${clip(r.title, fieldLimit)}\n${clip(r.url, fieldLimit)}`);
    const remaining = MAX_SEARCH_CHARS - heading.length - headers.reduce((n, header) => n + header.length, 0);
    // 非空摘要前还有一个换行。
    const limit = Math.min(MAX_SNIPPET_CHARS, fairLimit(refs.map(r => r.chunk ? r.chunk.length + 1 : 0), remaining) - 1);
    return heading + headers.map((header, i) => {
        const chunk = clip(refs[i].chunk, limit);
        return chunk ? `${header}\n${chunk}` : header;
    }).join('');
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
        case 'webFetchToolCall': {
            const search = cursorToolType === 'webSearchToolCall';
            if (resultCaseName !== 'success') {
                const reason = resultCaseName === 'rejected' ? str(value.reason) : str(value.error);
                const status = `${search ? 'WebSearch' : 'WebFetch'} ${resultCaseName || 'error'}`;
                return reason ? clip(`${status}: ${reason}`, 1_500) : status;
            }
            if (search) return formatWebSearch(str(input.searchTerm) || str(input.search_term), arr<SearchRef>(value.references));
            return clip(`URL: ${str(value.url)}\n\n${str(value.markdown)}`, MAX_FETCH_CHARS);
        }
        case 'askQuestionToolCall':
            return truncate(JSON.stringify(toolResult, null, 2), 12000);
        default:
            return null;
    }
}
