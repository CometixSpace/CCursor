import { truncateUtf16 } from '../../deterministicSummary';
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

/**
 * WebSearch 单条结果内容的上限 (官方 web-search.js NO_DISK_INLINE_CAP_CHARS)。
 * 官方超过 20KB 的页面另写入 agent-tools 文件; BYOK 在服务端执行, 没有本地文件可写, 只截断。
 */
const WEB_SEARCH_INLINE_CAP_CHARS = 30_000;
/** WebFetch 给模型的 Markdown 上限 (官方 web-fetch.js MAX_CONTENT_SIZE) */
const WEB_FETCH_MAX_CONTENT_CHARS = 100_000;
const WEB_FETCH_TRUNCATION_MARKER = /^\n\n\.\.\.\[[1-9]\d* lines? truncated\]$/;

/** 官方 web-search.js resultToString: 每条 Title / URL / Content, 以 --- 分隔 */
function webSearchResultToString(resultCaseName: string, value: Record<string, unknown>): string {
    switch (resultCaseName) {
        case 'success':
            return arr<Record<string, unknown>>(value.references).map((reference) => {
                const url = str(reference.url);
                return `Title: ${str(reference.title)}${url ? `\nURL: ${url}` : ''}\nContent: ${truncateUtf16(str(reference.chunk), WEB_SEARCH_INLINE_CAP_CHARS)}\n---\n`;
            }).join('\n');
        case 'error':
            return `Error: ${str(value.error)}`;
        case 'rejected':
            return str(value.reason) ? `Web search rejected: ${str(value.reason)}` : 'The web search was rejected by the user.';
        default:
            return 'Unknown error';
    }
}

/** 官方 web-fetch.js truncateContent: 截断处不拆代理对, 末尾注明还剩多少行 */
function truncateWebFetchContent(content: string, maxSize: number): string {
    if (content.length <= maxSize)
        return content;
    const before = content.charCodeAt(maxSize - 1);
    const cut = before >= 0xD800 && before <= 0xDBFF ? maxSize - 1 : maxSize;
    let linesTruncated = 1;
    for (let i = content.indexOf('\n', cut); i !== -1; i = content.indexOf('\n', i + 1))
        linesTruncated += 1;
    return `${content.substring(0, cut)}\n\n...[${linesTruncated} line${linesTruncated === 1 ? '' : 's'} truncated]`;
}

/** 官方 isTruncatedAtLimit: 已按上限截断过 (超出部分正好是截断说明) 的不再截 */
function isTruncatedAtLimit(content: string, maxSize: number): boolean {
    if (content.length <= maxSize)
        return false;
    return WEB_FETCH_TRUNCATION_MARKER.test(content.slice(maxSize)) || WEB_FETCH_TRUNCATION_MARKER.test(content.slice(maxSize - 1));
}

/** 官方 web-fetch.js render */
function webFetchResultToString(resultCaseName: string, value: Record<string, unknown>): string {
    switch (resultCaseName) {
        case 'success': {
            const markdown = str(value.markdown);
            const content = isTruncatedAtLimit(markdown, WEB_FETCH_MAX_CONTENT_CHARS) ? markdown : truncateWebFetchContent(markdown, WEB_FETCH_MAX_CONTENT_CHARS);
            return `# Content from ${str(value.url)}\n\n${content}`;
        }
        case 'error': {
            const url = str(value.url);
            const error = str(value.error);
            return url ? `Error fetching URL ${url}: ${error}` : `Error: ${error}`;
        }
        case 'rejected':
            return str(value.reason) ? `Web fetch rejected: ${str(value.reason)}` : 'The web fetch was rejected by the user.';
        default:
            return 'Unknown error';
    }
}

export function buildInteractionToolResultText(
    cursorToolType: string,
    toolResult: ToolResultEnvelope,
    resultCaseName: string,
    value: Record<string, unknown>,
): string | null {
    switch (cursorToolType) {
        case 'updateTodosToolCall': {
            if (resultCaseName === 'success') {
                const todos = arr<Record<string, unknown>>(value.todos);
                return truncate(todos.map(todo => `- [${String(enumLike(todo.status, ''))}] ${str(todo.content)} (${str(todo.id)})`).join('\n') || 'Updated todos');
            }
            return `Update todos ${resultCaseName || 'error'}: ${JSON.stringify(value)}`;
        }
        // 官方格式 (3.34.23 agent/tools/core): 此前是缩进 JSON 截到 12K, 后面的结果常被切在半截
        case 'webSearchToolCall':
            return webSearchResultToString(resultCaseName, value);
        case 'webFetchToolCall':
            return webFetchResultToString(resultCaseName, value);
        case 'askQuestionToolCall':
            return truncate(JSON.stringify(toolResult, null, 2), 12000);
        default:
            return null;
    }
}
