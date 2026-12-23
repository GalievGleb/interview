import { describe, expect, it } from 'vitest';
import { audioSourceFailureMessage } from './audioSourceFailure';

describe('audio source failure presentation', () => {
  it('explains partial system capture failure while microphone recording continues', () => {
    const message = audioSourceFailureMessage(
      'system',
      ['mic'],
      'Системный звук',
      'Error starting capture',
    );
    expect(message).toContain('Системный звук');
    expect(message).toContain('Микрофон продолжает');
    expect(message).toContain('Не удалось начать захват');
  });

  it('keeps a fatal message when no other source remains', () => {
    expect(audioSourceFailureMessage(
      'system',
      [],
      'Системный звук',
      'Error starting capture',
    )).toBe('Системный звук: Не удалось начать захват звука. Проверьте разрешение на запись экрана и системного звука, затем перезапустите SkillCue.');
  });
});
