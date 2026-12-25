/**
 * @jest-environment jsdom
 */

import { buildMainPrompt, buildSingleQuestionPrompt, buildQuestionFormat } from '../../public/js/ai/prompts.js';

const params = {
    content: 'A text in English', questionCount: 2, difficulty: 'easy', selectedTypes: ['multiple-choice', 'ordering'],
    contentInfo: { type: 'general' }, isFormattingExistingQuestions: false, cognitiveLevel: 'mixed'
};

// No language is loaded here, so the app default applies: Spanish
test('the prompt ends with the language to write in', () => {
    expect(buildMainPrompt(params).slice(-400)).toMatch(/in Spanish, even if/);
    expect(buildSingleQuestionPrompt('numeric', 'A text in English', 'easy')).toMatch(/in Spanish, even if/);
});

test('questions that are only converted keep their language', () => {
    expect(buildMainPrompt({ ...params, isFormattingExistingQuestions: true })).not.toMatch(/even if/);
});

test('the format puts the answer after the explanation and has no order indices', () => {
    const [choice, ordering] = buildQuestionFormat(['multiple-choice', 'ordering'], 2).items.anyOf;

    const keys = Object.keys(choice.properties);
    expect(keys.indexOf('correctAnswer')).toBeGreaterThan(keys.indexOf('explanation'));
    expect(ordering.properties).not.toHaveProperty('correctOrder');
    expect(choice.required).toEqual(keys);
});
