/**
 * @jest-environment jsdom
 *
 * Reading the reply of a model: text that is not a question must not become one,
 * and LaTeX commands must survive JSON decoding.
 */

import { AIQuestionValidator } from '../../public/js/ai/ai-question-validator.js';

const parse = (text, count = 5) => {
    const validator = new AIQuestionValidator();
    validator.setRequestedCount(count);
    return validator.parseAIResponse(text);
};
const fix = (question) => new AIQuestionValidator().validateAndFixQuestion(question);
const MC = { question: 'Q?', type: 'multiple-choice', options: ['w', 'x', 'y', 'z'], correctAnswer: 1 };

describe('replies that are not questions', () => {
    test('reasoning text is refused instead of turned into questions with invented options', () => {
        // Shortened from a real reply of a local model that wrote its reasoning as text
        const reasoning = `Thinking Process:

1.  **Analyze the Request:**
    *   **Role:** Quiz question generator.
    *   **Types:** Mix of multiple-choice, options: 4 items, correctAnswer: index.
2.  **Draft:**
    *   **Question 1 (Multiple Choice):** Focus on the pole.
        *   Question: Where is the pole?
        *   Options: to be decided. Answer: the second one.
    *   **Question 2 (True/False):** Statement about integral action, options True and False, correct: True.`;

        expect(() => parse(reasoning)).toThrow('Invalid JSON');
    });

    test('a plain-text question with lettered options and an answer is still read', () => {
        const text = 'Question: Which one is prime?\nOptions: A) four B) five C) six D) decade\nAnswer: B';

        expect(parse(text)).toMatchObject([{ options: ['four', 'five', 'six', 'decade'], correctAnswer: 1 }]);
    });

    test('the options of the prompt example are refused', () => {
        expect(fix({ ...MC, options: ['Option A', 'Option B', 'Option C', 'Option D'] }).valid).toBe(false);
        expect(fix({ ...MC, options: ['A', 'B', 'C', 'D'] }).valid).toBe(true); // points in a figure
    });
});

test.each([
    ['bare', JSON.stringify(MC)],
    ['fenced', '```json\n' + JSON.stringify(MC) + '\n```']
])('a single question object is read whole (%s)', (_name, text) => {
    expect(parse(text, 1)).toEqual([MC]);
});

test.each([
    ['bare', JSON.stringify({ questions: [MC, MC] })],
    ['fenced', '```json\n' + JSON.stringify({ questions: [MC, MC] }, null, 2) + '\n```']
])('a list wrapped in an object is unwrapped (%s)', (_name, text) => {
    expect(parse(text)).toEqual([MC, MC]);
});

describe('LaTeX commands decoded as control characters', () => {
    // "\tau" in JSON is a tab followed by "au"
    const decoded = (json) => fix({ ...MC, question: JSON.parse(json) }).question.question;

    test.each([
        [String.raw`"Find $\tau = \frac{1}{a}$"`, String.raw`Find $\tau = \frac{1}{a}$`],
        [String.raw`"$\beta \rho \neq \nu \times \theta$"`, String.raw`$\beta \rho \neq \nu \times \theta$`],
        [String.raw`"$$\nabla f$$"`, String.raw`$$\nabla f$$`]
    ])('%s is restored', (json, expected) => {
        expect(decoded(json)).toBe(expected);
    });

    test('tabs and line breaks outside formulas stay', () => {
        const code = 'What does it print?\n```python\nfor i in x:\n\ttotal = 1\n\ttau = 2\n```';
        expect(fix({ ...MC, question: code }).question.question).toBe(code);
    });

    test('a line break inside a display formula stays', () => {
        for (const text of ['$$\nx = 1\n$$', '$$\nu = K e\n$$']) {
            expect(fix({ ...MC, question: text }).question.question).toBe(text);
        }
    });
});
