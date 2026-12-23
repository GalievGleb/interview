import type { StreamInterviewCorrectionMeta } from './api';

export type InterviewDeliveryContract = {
  type: 'delivery_contract';
  version: 1;
  required: 'code' | 'text';
  allow_partial: boolean;
};

export type StreamInterviewEvent =
  | InterviewDeliveryContract
  | { type: 'invalid_delivery_contract' }
  | { type: 'chunk'; text: string }
  | {
      type: 'done';
      id?: string;
      spoken?: string;
      model?: string;
      modelSource?: string;
      correction?: StreamInterviewCorrectionMeta;
    }
  | { type: 'error'; message: string; reason?: string };

export function parseInterviewStreamEvent(raw: string): StreamInterviewEvent | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value.type === 'delivery_contract') {
      if (value.version !== 1 || (value.required !== 'code' && value.required !== 'text')
        || typeof value.allow_partial !== 'boolean'
        || (value.required === 'code' && value.allow_partial)) {
        return { type: 'invalid_delivery_contract' };
      }
      return { type: 'delivery_contract', version: 1, required: value.required, allow_partial: value.allow_partial };
    }
    if (value.type === 'chunk' && typeof value.text === 'string') {
      return { type: 'chunk', text: value.text };
    }
    if (value.type === 'error' && typeof value.message === 'string') {
      return { type: 'error', message: value.message };
    }
    if (value.type === 'stream_failed') {
      return {
        type: 'error',
        ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
        message:
          typeof value.message === 'string' && value.message.trim()
            ? value.message
            : 'Модели временно недоступны. Повторите вопрос.',
      };
    }
    if (value.type !== 'done') return null;
    return {
      type: 'done',
      ...(typeof value.id === 'string' ? { id: value.id } : {}),
      ...(typeof value.spoken === 'string' ? { spoken: value.spoken } : {}),
      ...(typeof value.model === 'string' ? { model: value.model } : {}),
      ...(typeof value.model_source === 'string' ? { modelSource: value.model_source } : {}),
      ...(value.correction && typeof value.correction === 'object'
        ? { correction: value.correction as StreamInterviewCorrectionMeta }
        : {}),
    };
  } catch {
    return null;
  }
}
