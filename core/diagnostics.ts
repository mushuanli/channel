export class ChannelError extends Error {
    constructor(readonly code: string, message: string, readonly retryable = false) {super(message);}
}

export function errorCode(error: unknown, fallback: string): string {
    const code = (error as {code?: unknown} | null)?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}

export function audit(stage: string, operationId: string, started: number, error?: unknown, code?: string): void {
    console.error(JSON.stringify({operation: 'channel', stage, operationId, result: error ? 'failure' : 'success',
        durationMs: Date.now() - started, code: code ?? (error ? errorCode(error, 'CHANNEL_FAILED') : undefined)}));
}

export function userReason(error: unknown, fallback: string): string {
    return error instanceof ChannelError ? error.message : fallback + '（' + errorCode(error, 'CHANNEL_FAILED') + '）';
}
