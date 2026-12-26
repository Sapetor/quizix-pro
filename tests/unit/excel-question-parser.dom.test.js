/**
 * @jest-environment jsdom
 *
 * Excel import: the text sent to the AI must carry every filled option and the
 * index of the option that the sheet marks as correct.
 */

jest.mock('../../public/js/utils/translation-manager.js', () => ({
    showAlert: jest.fn(),
    translationManager: { getTranslationSync: (key) => key, getCurrentLanguage: () => 'en' }
}));

import { ExcelQuestionParser } from '../../public/js/ai/excel-question-parser.js';

const OPTION_HEADER = ['Question', 'Option A', 'Option B', 'Option C', 'Option D', 'Correct'];

/** Parse the generated text back into [{ question, options, correct }]. */
function readQuestions(text) {
    return text.split(/^Question \d+:$/m).slice(1).map(block => {
        const options = [...block.matchAll(/^ {2}Option \d+: (.*)$/gm)].map(m => m[1]);
        const index = block.match(/^ {2}CORRECT_ANSWER_INDEX: (\d+)$/m);
        return {
            question: block.match(/^ {2}Question: (.*)$/m)?.[1],
            options,
            correct: index ? options[Number(index[1])] : null
        };
    });
}

const convert = (rows) => readQuestions(new ExcelQuestionParser().convertToStructuredText(rows, 'f.xlsx', 'claude'));

describe('cells holding 0', () => {
    test('0 is kept as the correct answer and as an option', () => {
        expect(convert([
            ['Question', 'Correct Answer', 'Wrong 1', 'Wrong 2', 'Wrong 3'],
            ['sin(0)?', 0, 1, 2, 3],
            ['cos(0)?', 1, 0, 2, 3]
        ])).toEqual([
            { question: 'sin(0)?', options: ['0', '1', '2', '3'], correct: '0' },
            { question: 'cos(0)?', options: ['1', '0', '2', '3'], correct: '1' }
        ]);
    });

    test('a row whose only filled cells are 0 or FALSE is not blank', () => {
        expect(convert([['Question', 'Correct', 'Wrong 1'], [0, false, 0], [null, '', ' ']])).toEqual([
            { question: '0', options: ['false', '0'], correct: 'false' }
        ]);
    });
});

describe('Correct column after the options', () => {
    test.each([
        ['answer text', 'Paris', 'Paris'],
        ['letter', 'C', 'Lima'],
        ['lower-case letter', 'd', 'Oslo'],
        ['1-based number', 2, 'Paris']
    ])('reads the %s', (_name, value, expected) => {
        expect(convert([OPTION_HEADER, ['Capital?', 'Rome', 'Paris', 'Lima', 'Oslo', value]])).toEqual([
            { question: 'Capital?', options: ['Rome', 'Paris', 'Lima', 'Oslo'], correct: expected }
        ]);
    });

    test('an exact option text wins over the letter and number readings', () => {
        const [number, letter] = convert([
            OPTION_HEADER,
            ['1 + 0?', 3, 1, 2, 4, 1],
            ['First vowel?', 'B', 'A', 'C', 'D', 'A']
        ]);

        expect(number.correct).toBe('1');
        expect(letter.correct).toBe('A');
    });

    test('a letter counts option columns, so a blank option cell does not shift it', () => {
        const [question] = convert([OPTION_HEADER, ['Q?', 'w', '', 'y', 'z', 'C']]);

        expect(question).toEqual({ question: 'Q?', options: ['w', 'y', 'z'], correct: 'y' });
    });

    test.each(['Correct Answer', 'Answer', 'Respuesta correcta'])('is recognised under the header "%s"', (name) => {
        const header = [...OPTION_HEADER.slice(0, 5), name];

        expect(convert([header, ['Q?', 'w', 'x', 'y', 'z', 'B']])[0]).toEqual(
            { question: 'Q?', options: ['w', 'x', 'y', 'z'], correct: 'x' }
        );
    });

    test('works with bare letter headers and six options', () => {
        const header = ['Question', 'A', 'B', 'C', 'D', 'E', 'F', 'Correct'];

        expect(convert([header, ['Q?', 'u', 'v', 'w', 'x', 'y', 'z', 'F']])[0].correct).toBe('z');
    });

    test('is still used in later batches when the header row does not name a question column', () => {
        const parser = new ExcelQuestionParser();
        const rows = [['Statement', ...OPTION_HEADER.slice(1)]];
        for (let i = 1; i <= 12; i++) rows.push([`Q${i}?`, 'w', 'x', 'y', 'z', 'D']);
        parser.convertToStructuredText(rows, 'f.xlsx', 'claude');

        const second = readQuestions(parser.convertToStructuredText(rows, 'f.xlsx', 'claude', 10, 10));

        expect(second.map(q => [q.question, q.correct])).toEqual([['Q11?', 'z'], ['Q12?', 'z']]);
    });
});

describe('correct answer that matches no option', () => {
    test.each([['Berlin'], ['F'], [7], ['']])('value %p leaves the question out and is reported', (value) => {
        const parser = new ExcelQuestionParser();
        const text = parser.convertToStructuredText([
            OPTION_HEADER,
            ['ok?', 'w', 'x', 'y', 'z', 'A'],
            ['bad?', 'w', 'x', 'y', 'z', value]
        ], 'f.xlsx', 'claude');

        expect(readQuestions(text).map(q => q.question)).toEqual(['ok?']);
        expect(parser.getDetectedQuestionCount()).toBe(1);
        expect(parser.unmatchedQuestions).toEqual([2]);
    });

    test('questions outside the first batch are reported at upload', () => {
        const parser = new ExcelQuestionParser();
        const rows = [OPTION_HEADER];
        for (let i = 1; i <= 12; i++) rows.push([`Q${i}?`, 'w', 'x', 'y', 'z', i === 12 ? 'nope' : 'D']);

        parser.convertToStructuredText(rows, 'f.xlsx', 'claude');

        expect(parser.unmatchedQuestions).toEqual([12]);
    });

    test('the batches skip the questions left out', () => {
        const parser = new ExcelQuestionParser();
        const rows = [OPTION_HEADER];
        for (let i = 1; i <= 13; i++) rows.push([`Q${i}?`, 'w', 'x', 'y', 'z', i === 2 ? 'nope' : 'D']);

        const first = parser.convertToStructuredText(rows, 'f.xlsx', 'claude');
        const { originalData, batchSize, totalQuestions } = parser.getBatchInfo();
        const second = parser.convertToStructuredText(originalData, 'f.xlsx', 'claude', batchSize, batchSize);

        expect(totalQuestions).toBe(12);
        expect([...readQuestions(first), ...readQuestions(second)].map(q => q.question))
            .toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(i => `Q${i}?`));
    });

    test('a file without any usable question is refused with the reason', () => {
        const parser = new ExcelQuestionParser();
        expect(() => parser.convertToStructuredText([OPTION_HEADER, ['Q?', 'w', 'x', 'y', 'z', 'nope']], 'f.xlsx', 'claude'))
            .toThrow('ai_excel_unmatched');
    });
});

describe('correct answer in the first column after the question', () => {
    test.each([
        [['Question', 'Correct Answer', 'Wrong Answer 1', 'Wrong Answer 2', 'Wrong Answer 3']],
        [['Question', 'Correct', 'Incorrect 1', 'Incorrect 2', 'Incorrect 3']],
        [['Pregunta', 'Respuesta correcta', 'Respuesta incorrecta 1', 'Respuesta incorrecta 2', 'Respuesta incorrecta 3']],
        [['Question', 'Correct', 'Distractor 1', 'Distractor 2', 'Distractor 3']],
        [['Question', 'Answer 1', 'Answer 2', 'Answer 3', 'Answer 4']]
    ])('stays the correct option under %j', (header) => {
        expect(convert([header, ['1 + 1?', 2, 3, 4, 1]])).toEqual([
            { question: '1 + 1?', options: ['2', '3', '4', '1'], correct: '2' }
        ]);
    });

    test('stays the correct option in a sheet without headers', () => {
        expect(convert([['What is 1 + 1?', 2, 3, 4, 1], ['What is 0 + 0?', 0, 3, 4, 1]]).map(q => q.correct))
            .toEqual(['2', '0']);
    });

    test('refers to one of four following option columns', () => {
        expect(convert([['Question', 'Correct', 'Option A', 'Option B', 'Option C', 'Option D'], ['Q?', 'B', 'w', 'x', 'y', 'z']]))
            .toEqual([{ question: 'Q?', options: ['w', 'x', 'y', 'z'], correct: 'x' }]);
    });
});

describe('a first row that is not a header with a Correct column', () => {
    test.each([
        [['¿Cuál es la opción correcta?', 'a', 'b', 'c', 'd']],
        [['Which statement is correct?', 'a', 'b', 'c', 'd']],
        [['Pick one', 'a', 'b', 'c', 'All are correct']],
        [['Elige una', 'a', 'b', 'c', 'Ninguna es correcta']]
    ])('%j does not move the correct answer of the other rows', (firstRow) => {
        const last = convert([firstRow, ['2 + 2?', 4, 1, 2, 3]]).pop();

        expect(last).toEqual({ question: '2 + 2?', options: ['4', '1', '2', '3'], correct: '4' });
    });
});

describe('Correct column after columns named as wrong answers', () => {
    test.each([
        [['Question', 'Wrong 1', 'Wrong 2', 'Wrong 3', 'Correct']],
        [['Pregunta', 'Incorrecta 1', 'Incorrecta 2', 'Incorrecta 3', 'Correcta']],
        [['Question', 'Wrong Answer 1', 'Wrong Answer 2', 'Wrong Answer 3', 'Answer']]
    ])('holds the correct option under %j', (header) => {
        expect(convert([header, ['Q?', 'w', 'x', 'y', 'z']])[0].correct).toBe('z');
    });
});

test('six options are read when "Opcion" has no accent, and a feedback column is not an option', () => {
    const header = ['Pregunta', 'Opcion A', 'Opcion B', 'Opcion C', 'Opcion D', 'Opcion E', 'Opcion F', 'Correcta', 'Feedback if incorrect'];

    expect(convert([header, ['Q?', 'u', 'v', 'w', 'x', 'y', 'z', 'E', 'read chapter 2']])).toEqual([
        { question: 'Q?', options: ['u', 'v', 'w', 'x', 'y', 'z'], correct: 'y' }
    ]);
});

test.each(['Réponse correcte', 'Clave correcta', 'Key (correct)', 'Which is correct'])(
    'a Correct column with the header "%s" is used', (name) => {
        const header = [...OPTION_HEADER.slice(0, 5), name];

        expect(convert([header, ['Q?', 'w', 'x', 'y', 'z', 'C']])[0].correct).toBe('y');
    }
);

test.each([
    [['Question', 'Option A', 'Option B', 'Option C', 'Option D', 'Correct', 'Wrong answer explanation'], ['Q?', 'w', 'x', 'y', 'z', 'B', 'why']],
    [['Question', 'Correct', 'Option A', 'Option B', 'Option C', 'Option D', 'Incorrect feedback'], ['Q?', 'B', 'w', 'x', 'y', 'z', 'why']]
])('a column about wrong answers is not an option under %j', (header, row) => {
    expect(convert([header, row])).toEqual([{ question: 'Q?', options: ['w', 'x', 'y', 'z'], correct: 'x' }]);
});
