import { record } from './gateway';

function positive(value: string | undefined, fallback: number): number {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 && n <= 86400 ? n : fallback;
}

function rateLimited(error: unknown): boolean {
    const { codexErrorInfo, message } = record(error);
    for (const detail of Object.values(record(codexErrorInfo))) {
        const status = record(detail).httpStatusCode;
        if (typeof status === 'number') return status === 429;
    }
    return typeof message === 'string' && /\b429\s+Too Many Requests\b/i.test(message);
}

/** Per live shared root. Only a submission we made can inherit its retry budget. */
export class CodexRetry {
    private readonly enabled = !/^(false|0|off)$/i.test(process.env.HAMLET_CODEX_AUTO_RETRY ?? '');
    private readonly max = positive(process.env.HAMLET_CODEX_RETRY_MAX, 5);
    private readonly initial = positive(process.env.HAMLET_CODEX_RETRY_INITIAL_SECONDS, 30);
    private readonly cap = positive(process.env.HAMLET_CODEX_RETRY_MAX_SECONDS, 300);
    private timer?: ReturnType<typeof setTimeout>;
    private revision = 0;
    private attempt = 0;
    private submitted?: string;

    cancel(): void {
        clearTimeout(this.timer);
        this.revision++;
        this.attempt = 0;
        this.submitted = undefined;
    }

    started(): void {
        if (!this.submitted) this.cancel();
    }

    input(id: unknown): void {
        if (!this.submitted || id !== this.submitted) this.cancel();
    }

    finish(turn: Record<string, unknown>, submit: (id: string, valid: () => boolean) => Promise<void>,
           notice: (text: string) => void): void {
        this.submitted = undefined;
        if (!this.enabled || turn.status !== 'failed' || !rateLimited(turn.error) || this.attempt >= this.max) {
            this.cancel();
            return;
        }
        const revision = ++this.revision;
        const attempt = ++this.attempt;
        const seconds = Math.min(this.cap, this.initial * 2 ** (attempt - 1));
        const delay = Math.round(seconds * 1000 * (1 + Math.random() * 0.2));
        const id = `codex-retry:${turn.id}`;
        const valid = () => revision === this.revision;
        notice(`Codex HTTP 429: retry ${attempt}/${this.max} in ${Math.ceil(delay / 1000)}s (继续).`);
        this.timer = setTimeout(() => {
            this.submitted = id;
            void submit(id, valid).catch(() => {
                if (valid()) {
                    this.cancel();
                    notice('Codex retry not confirmed. Check the queue before continuing.');
                }
            });
        }, delay);
    }
}
