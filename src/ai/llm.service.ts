import { HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

/** The newest DeepSeek model on OpenRouter when this was written. Override with OPENROUTER_MODEL. */
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export interface ChatMessage {
  role: ChatRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}
export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ChatOptions {
  feature: 'ask' | 'remarks' | 'brief';
  userId: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** Ask for a JSON object back. */
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
}
export interface ChatResult {
  message: ChatMessage;
  usage: { promptTokens: number; completionTokens: number; costUsd: number };
}

class AiLimitException extends HttpException {
  constructor(message: string) {
    super({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message, code: 'AI_LIMIT' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/**
 * Talks to a language model through OpenRouter (https://openrouter.ai), by default DeepSeek.
 *
 * Privacy: every request asks OpenRouter to use only providers that do not store or train on prompts
 * (data_collection: deny), and optionally only zero-data-retention endpoints (OPENROUTER_ZDR=on). Callers must not
 * put names, learner IDs, phone numbers or other identifiers in prompts; the services in this folder send totals,
 * anonymous labels and subject scores only.
 *
 * Cost control: a per-user daily request limit and a monthly spending cap across the whole system, both enforced
 * before each call from the AiUsage table.
 */
@Injectable()
export class LlmService {
  private readonly log = new Logger('AI');

  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  get enabled() {
    return !!this.config.get<string>('OPENROUTER_API_KEY');
  }
  get model() {
    return this.config.get<string>('OPENROUTER_MODEL') || DEFAULT_MODEL;
  }
  get limits() {
    return {
      dailyRequestsPerUser: num(this.config.get('AI_DAILY_REQUESTS_PER_USER'), 60),
      monthlyBudgetUsd: num(this.config.get('AI_MONTHLY_BUDGET_USD'), 50),
    };
  }

  /** Spending and use so far this month, for the status endpoint. */
  async usageThisMonth() {
    const from = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const agg = await this.prisma.aiUsage.aggregate({ where: { createdAt: { gte: from } }, _sum: { costUsd: true }, _count: true });
    return { requests: agg._count, costUsd: Math.round((agg._sum.costUsd ?? 0) * 100) / 100 };
  }

  private async checkLimits(userId: string) {
    const { dailyRequestsPerUser, monthlyBudgetUsd } = this.limits;
    const dayStart = new Date(Date.now() - 24 * 3_600_000);
    const used = await this.prisma.aiUsage.count({ where: { userId, createdAt: { gte: dayStart } } });
    if (used >= dailyRequestsPerUser) throw new AiLimitException(`You have used your ${dailyRequestsPerUser} AI requests for today. Try again tomorrow.`);
    const month = await this.usageThisMonth();
    if (month.costUsd >= monthlyBudgetUsd) throw new AiLimitException('The monthly AI budget has been reached. Ask a Ministry administrator to raise it.');
  }

  async chat(o: ChatOptions): Promise<ChatResult> {
    const key = this.config.get<string>('OPENROUTER_API_KEY');
    if (!key) throw new ServiceUnavailableException({ message: 'AI features are not switched on. A Ministry administrator needs to add an OpenRouter key.', code: 'AI_OFF' });
    await this.checkLimits(o.userId);

    const base = (this.config.get<string>('OPENROUTER_BASE_URL') || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
    const body: Record<string, unknown> = {
      model: this.model,
      messages: o.messages,
      temperature: o.temperature ?? 0.2,
      max_tokens: o.maxTokens ?? 1500,
      usage: { include: true },
      provider: {
        data_collection: 'deny',
        ...(this.config.get('OPENROUTER_ZDR') === 'on' ? { zdr: true } : {}),
      },
    };
    if (o.tools?.length) body.tools = o.tools;
    if (o.json) body.response_format = { type: 'json_object' };
    const timeoutMs = num(this.config.get('AI_TIMEOUT_MS'), 60_000);

    let lastError = 'no response';
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          signal: ctrl.signal,
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': (this.config.get<string>('WEB_ORIGIN') ?? 'https://osun-eduos-app.pages.dev').split(',')[0].trim(),
            'X-Title': 'Osun EduOS',
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        if (!res.ok) {
          lastError = `HTTP ${res.status}: ${text.slice(0, 200)}`;
          if (res.status === 429 || res.status >= 500) {
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
            continue;
          }
          break;
        }
        const data = JSON.parse(text) as {
          choices?: { message?: ChatMessage }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
          error?: { message?: string };
        };
        const message = data.choices?.[0]?.message;
        if (!message) {
          lastError = data.error?.message ?? 'empty reply';
          continue;
        }
        const usage = { promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: data.usage?.completion_tokens ?? 0, costUsd: data.usage?.cost ?? 0 };
        await this.prisma.aiUsage.create({ data: { userId: o.userId, feature: o.feature, model: this.model, ...usage, ok: true } });
        return { message: { role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls }, usage };
      } catch (e) {
        lastError = (e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message;
      } finally {
        clearTimeout(timer);
      }
    }
    await this.prisma.aiUsage.create({ data: { userId: o.userId, feature: o.feature, model: this.model, ok: false } }).catch(() => undefined);
    this.log.warn(`OpenRouter call failed: ${lastError}`);
    throw new ServiceUnavailableException({ message: 'The AI service did not answer. Try again in a minute.', code: 'AI_UNAVAILABLE' });
  }
}

/** Pulls the first JSON object out of a model reply, tolerating code fences and text around it. */
export function parseJsonReply<T>(text: string | null): T | null {
  if (!text) return null;
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}
