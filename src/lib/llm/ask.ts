/**
 * One vision request, checked, with one retry: when the answer is malformed or
 * fails the check, ask again with what was wrong. Transport and HTTP errors
 * are not retried here (the provider already waits out rate limits).
 */
import type { CheckResult } from '../result';
import { LLMResponseError } from './openai-compatible';
import type { ImageAttachment, LLMProvider, OutputSchema } from './provider';

const MAX_ATTEMPTS = 2;

export async function askVisionWithOneRetry<T>(
  provider: LLMProvider,
  prompt: { system: string; user: string },
  images: ImageAttachment[],
  schema: OutputSchema<T>,
  check: (answer: T) => CheckResult<T>
): Promise<CheckResult<T>> {
  let issues: string[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const user =
      issues.length === 0
        ? prompt.user
        : `${prompt.user}\n\nYour previous answer was rejected:\n${issues.map((i) => `- ${i}`).join('\n')}\nReturn a corrected JSON object.`;
    try {
      const checked = check(await provider.chatWithVision({ system: prompt.system, user, images, schema }));
      if (checked.ok) return checked;
      issues = checked.issues;
    } catch (err) {
      if (!(err instanceof LLMResponseError)) throw err;
      issues = [err.message];
    }
  }
  return { ok: false, issues };
}
