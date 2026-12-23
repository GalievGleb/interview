// Mirrors requires_code_delivery in app/services/live_code_contract.py. The
// submitted question owns delivery; broad technical intent and draft text do not.
const REQUEST = /(?:напиши(?:те)?|написать|реализуй(?:те)?|реализовать|покажи(?:те)?)[^.!?\n]{0,120}(?:код|функц|декоратор|скрипт|sql|запрос|класс|тест|pytest|pydantic[- ]?модел)|write\s+(?:(?:a|an|the)\s+)?(?:code|function|class|decorator|sql|query|script)(?![\p{L}\p{N}_])|implement\s+(?:a\s+)?(?:function|class|decorator)(?![\p{L}\p{N}_])|(?:write|implement)\s+(?:(?:a|an|the)\s+)?(?:pytest\s+)?tests?(?![\p{L}\p{N}_])|(?:write|implement)\s+(?:(?:a|an|the)\s+)?pydantic\s+model(?![\p{L}\p{N}_])/iu;
// JavaScript's \b is ASCII-only; use Unicode word boundaries for Russian parity.
const DIRECT_CODE_REQUEST = /^(?:вот\s+сейчас\s+мне|мне\s+нужен|нужен)\s+(?:(?:нормальный|готовый|полный|рабочий|актуальный)\s+){0,2}код(?![\p{L}\p{N}_])/iu;
const NON_PROGRAM_CODE = /^\s+(?:подтверждения|активации|доступа|из\s+письма|ошибки)(?![\p{L}\p{N}_])/iu;
const NO_CODE = /(?<![\p{L}\p{N}_])(?:без\s+кода|не\s+пиши(?:те)?|писать(?![\p{L}\p{N}_]).{0,240}(?<![\p{L}\p{N}_])не\s+надо|не\s+нужен)(?![\p{L}\p{N}_])/iu;
const QUOTED_MENTION = /«[^»]*»|“[^”]*”|„[^“]*“|"[^"]*"|‘[^’]*’|'[^']*'/gu;

export function requiresInterviewCodeDelivery(question: string): boolean {
  const current = question.split('\nУточнение кандидата:\n').at(-1) ?? '';
  if (REQUEST.test(current)) return true; // Preserve the backend's legacy verb priority.
  const nominal = current.replace(QUOTED_MENTION, (match) => '#'.repeat(Array.from(match).length));
  return nominal.split(/[.!?\n]+/u).some((sentence) => {
    const clause = sentence.trim();
    if (Array.from(clause).length > 240) return false;
    const match = DIRECT_CODE_REQUEST.exec(clause);
    return !!match && !NON_PROGRAM_CODE.test(clause.slice(match[0].length)) && !NO_CODE.test(clause);
  });
}
