import type { AudioSource } from './audioCapture';

export function audioSourceFailureMessage(
  failedSource: AudioSource,
  remainingSources: AudioSource[],
  label: string,
  message: string,
): string {
  const explanation = /^error starting capture$/i.test(message.trim())
    ? 'Не удалось начать захват звука. Проверьте разрешение на запись экрана и системного звука, затем перезапустите SkillCue.'
    : message;
  const partialCapture = failedSource === 'system' && remainingSources.includes('mic')
    ? ' Собеседник с компьютера не записывается. Микрофон продолжает запись; остановите и снова начните запись после проверки источника звука.'
    : '';
  return `${label}: ${explanation}${partialCapture}`;
}
