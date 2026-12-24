/**
 * @jest-environment jsdom
 *
 * The editor and the save schema take up to 6 options (8 for ordering). When the
 * AI returns more, the cut must keep the correct options and remap their indices.
 */

import { AIQuestionValidator } from '../../public/js/ai/ai-question-validator.js';
import { questionSchema } from '../../services/validation-schemas.js';

const validator = new AIQuestionValidator();
const fix = (question) => validator.validateAndFixQuestion({ question: 'Q?', ...question });

describe('AI question option limit', () => {
    test('multiple-choice keeps six options and the correct index', () => {
        const { valid, question } = fix({
            type: 'multiple-choice', options: ['a', 'b', 'c', 'd', 'e', 'f'], correctAnswer: 4
        });

        expect(valid).toBe(true);
        expect(question.options).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
        expect(question.options[question.correctAnswer]).toBe('e');
    });

    test.each([7, 'H'])('multiple-choice with more than six options keeps the correct one (%p)', (correctAnswer) => {
        const { valid, question } = fix({
            type: 'multiple-choice', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], correctAnswer
        });

        expect(valid).toBe(true);
        expect(question.options).toEqual(['a', 'b', 'c', 'd', 'e', 'h']);
        expect(question.options[question.correctAnswer]).toBe('h');
    });

    test('multiple-choice with an out-of-range answer is rejected, not marked as option 1', () => {
        const { valid } = fix({
            type: 'multiple-choice', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], correctAnswer: 9
        });

        expect(valid).toBe(false);
    });

    test('multiple-correct with more than six options keeps every correct one', () => {
        const { valid, question } = fix({
            type: 'multiple-correct', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], correctAnswers: [1, 6, 7]
        });

        expect(valid).toBe(true);
        expect(question.options).toEqual(['a', 'b', 'c', 'd', 'g', 'h']);
        expect(question.correctAnswers.map(i => question.options[i])).toEqual(['b', 'g', 'h']);
        expect(questionSchema.safeParse(question).success).toBe(true);
    });

    test('ordering with more than eight items keeps the relative order of the rest', () => {
        const options = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
        const { valid, question } = fix({
            type: 'ordering', options, correctOrder: [8, 7, 6, 5, 4, 3, 2, 1, 0]
        });

        expect(valid).toBe(true);
        expect(question.correctOrder.map(i => question.options[i])).toEqual(['h', 'g', 'f', 'e', 'd', 'c', 'b', 'a']);
        expect(questionSchema.safeParse(question).success).toBe(true);
    });
});
