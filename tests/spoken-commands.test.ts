import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify } from '../src/core/router/classifier.ts';

const commands = [
  ['open Chrome', 'en'],
  ['Chrome kholo', 'hinglish'],
  ['Chrome khol do', 'hinglish'],
  ['music band kar do', 'hinglish'],
  ['kal subah nau baje yaad dila dena', 'hinglish'],
  ['क्रोम खोल दो', 'hi'],
  ['संगीत बंद कर दो', 'hi'],
  ['कल सुबह नौ बजे याद दिला देना', 'hi'],
] as const;

for (const [command, language] of commands) {
  test(command, () => {
    const result = classify(command);
    assert.equal(result.category, 'quick_action');
    assert.equal(result.language, language);
  });
}

test('English conversation containing an ambiguous word stays in English', () => {
  const result = classify('do you like this band?');
  assert.equal(result.language, 'en');
  assert.equal(result.category, 'chat');
});
