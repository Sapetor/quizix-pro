/**
 * Item Analysis - statistics per question, and the comparison of two sessions
 *
 * Pure functions on saved results: no DOM, nothing stored. All percentages are
 * 0-100. A value that the data cannot support is null, never 0.
 */

import {
    formatAnswerLabel, getAskedPlayers, getCorrectAnswerValue, isPollAt, normalizeAnswerRecord, resolveCorrectAnswerLabel
} from './answer-format.js';

/** Fewer students than this say nothing about a question: no warning, no comparison. */
export const MIN_ANSWERS = 5;
/** Discrimination needs a spread of students and a score on enough other questions. */
const MIN_STUDENTS = 10;
const MIN_OTHER_QUESTIONS = 4;

const Z95 = 1.959963984540054;
const Z99 = 2.5758293035489004;

/**
 * Wilson score interval of a success rate.
 * @returns {{low: number, high: number}|null} Null without students
 */
export function wilsonInterval(correct, n, z = Z95) {
    if (n === 0) return null;
    const p = correct / n;
    const center = p + z * z / (2 * n);
    const margin = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
    const scale = 100 / (1 + z * z / n);
    return { low: Math.max(0, (center - margin) * scale), high: Math.min(100, (center + margin) * scale) };
}

/**
 * Change of a success rate between two groups with its 99% interval (Newcombe).
 * 99% and not 95% because the questions of a whole quiz are looked at together.
 */
export function proportionChange(correct1, n1, correct2, n2) {
    const [p1, p2] = [correct1 / n1 * 100, correct2 / n2 * 100];
    const [i1, i2] = [wilsonInterval(correct1, n1, Z99), wilsonInterval(correct2, n2, Z99)];
    const diff = p2 - p1;
    return {
        diff,
        low: diff - Math.hypot(p2 - i2.low, i1.high - p1),
        high: diff + Math.hypot(i2.high - p2, p1 - i1.low)
    };
}

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** Student t quantile for a 95% interval (Cornish-Fisher expansion). */
function tQuantile95(df) {
    const z = Z95;
    return z + (z ** 3 + z) / (4 * df)
        + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2)
        + (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3);
}

/**
 * Change of the mean between two groups with its 95% interval (Welch).
 * @returns {{diff: number, low: number, high: number}|null} Null with too few students
 */
export function meanChange(first, last) {
    if (first.length < MIN_ANSWERS || last.length < MIN_ANSWERS) return null;
    const [a, b] = [first, last].map(values => {
        const m = mean(values);
        const variance = values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1);
        return { mean: m, n: values.length, se2: variance / values.length };
    });
    const diff = b.mean - a.mean;
    const se2 = a.se2 + b.se2;
    if (se2 === 0) return { diff, low: diff, high: diff };
    const df = se2 ** 2 / (a.se2 ** 2 / (a.n - 1) + b.se2 ** 2 / (b.n - 1));
    const margin = tQuantile95(df) * Math.sqrt(se2);
    return { diff, low: diff - margin, high: diff + margin };
}

/** Pearson correlation; null when one side does not vary. */
function correlation(xs, ys) {
    const [mx, my] = [mean(xs), mean(ys)];
    let sxy = 0, sxx = 0, syy = 0;
    xs.forEach((x, i) => {
        sxy += (x - mx) * (ys[i] - my);
        sxx += (x - mx) ** 2;
        syy += (ys[i] - my) ** 2;
    });
    // Equal scores can leave a rounding residue instead of an exact 0
    return sxx < 1e-9 || syy < 1e-9 ? null : sxy / Math.sqrt(sxx * syy);
}

/** The answers a student can choose from, or null when the type has no fixed options. */
function getChoices(question) {
    if (question.type === 'true-false') return [true, false];
    if (['multiple-choice', 'multiple-correct'].includes(question.type || 'multiple-choice') && question.options?.length > 0) {
        return question.options.map((_, i) => i);
    }
    return null;
}

const includesValue = (answer, value) => [answer].flat().some(item => String(item) === String(value));

/**
 * Statistics for every question of a saved result.
 *
 * `successRate` divides by the students who were asked, so a student who saw the
 * question and gave no answer counts as not correct.
 *
 * `discrimination` is the correlation between a student's score on the question
 * and their score on the other questions of the quiz.
 *
 * `betterOption` is an option other than the key that at least as many students
 * chose and whose students did better on the rest of the quiz: the key may be
 * wrong. In a simulation with 20 students this was set for 2 to 3% of the sound
 * questions (5% with 10 students) and for 62 to 69% of those with a wrong key.
 *
 * @param {Object} result - Saved result ({ questions, results })
 * @returns {Object[]} One entry per question
 */
export function analyzeItems(result) {
    const { questions } = result;
    const polls = questions.map((_, i) => isPollAt(result, i));
    const asked = questions.map((_, i) => getAskedPlayers(result, i));

    // Score on the graded questions a student was asked, to take one out of
    const totals = new Map(result.results.map(player => [player, { score: 0, count: 0 }]));
    const scoreOf = (player, i) => {
        const record = normalizeAnswerRecord(player.answers?.[i]);
        return record ? record.partialScore ?? Number(record.isCorrect) : 0;
    };
    asked.forEach((players, i) => {
        if (polls[i]) return;
        players.forEach(player => {
            totals.get(player).score += scoreOf(player, i);
            totals.get(player).count++;
        });
    });
    const restScore = (player, i) => {
        const { score, count } = totals.get(player);
        return count - 1 < MIN_OTHER_QUESTIONS ? null : (score - scoreOf(player, i)) / (count - 1) * 100;
    };

    return questions.map((question, i) => {
        const isPoll = polls[i];
        const choices = getChoices(question);
        const students = asked[i].map(player => ({
            record: normalizeAnswerRecord(player.answers?.[i]),
            score: scoreOf(player, i),
            rest: isPoll ? null : restScore(player, i)
        }));
        const answered = students.filter(s => s.record);
        const correct = isPoll ? 0 : answered.filter(s => s.record.isCorrect).length;
        const graded = !isPoll && students.length > 0;

        const ranked = students.filter(s => s.rest !== null);
        const enough = ranked.length >= MIN_STUDENTS;
        const discrimination = enough ? correlation(ranked.map(s => s.score), ranked.map(s => s.rest)) : null;

        const key = getCorrectAnswerValue(question);
        const options = choices && choices.map(value => {
            const chosenBy = answered.filter(s => includesValue(s.record.value, value));
            const rests = chosenBy.map(s => s.rest).filter(rest => rest !== null);
            return {
                value,
                isKey: !isPoll && key !== undefined && key !== null && includesValue(key, value),
                count: chosenBy.length,
                restMean: rests.length > 0 ? mean(rests) : null
            };
        });

        return {
            asked: students.length,
            answered: answered.length,
            correct,
            successRate: graded ? correct / students.length * 100 : null,
            interval: graded ? wilsonInterval(correct, students.length) : null,
            chance: isPoll || !choices || question.type === 'multiple-correct' ? null : 100 / choices.length,
            discrimination,
            options,
            betterOption: isPoll ? null : options && question.type !== 'multiple-correct'
                ? enough ? findBetterOption(options, discrimination) : null
                : findBetterAnswer(question, answered, discrimination)
        };
    });
}

/** @returns {*} Value of the option that suggests a wrong key, or null */
function findBetterOption(options, discrimination) {
    const key = options?.find(o => o.isKey);
    if (!key || (key.count > 0 && !(discrimination < 0))) return null;
    const better = options
        .filter(o => !o.isKey && o.count >= Math.max(key.count, 3) && o.restMean > (key.restMean ?? 0))
        .sort((a, b) => b.count - a.count)[0];
    return better ? better.value : null;
}

/**
 * The same for questions without single options (ordering, numeric, several
 * correct options): one wrong answer given by at least half of the students.
 * @returns {*} That answer, or null
 */
function findBetterAnswer(question, answered, discrimination) {
    if (answered.length < MIN_STUDENTS) return null;
    const right = answered.filter(s => s.record.isCorrect);
    if (right.length > 0 && !(discrimination < 0)) return null;

    const groups = new Map();
    answered.filter(s => !s.record.isCorrect).forEach(s => {
        // The label is the same for the same options ticked in another order
        const id = formatAnswerLabel(s.record.value, question);
        groups.set(id, [...(groups.get(id) || []), s]);
    });
    const [largest] = [...groups.values()].sort((a, b) => b.length - a.length);
    if (!largest || largest.length < answered.length / 2) return null;

    const restMean = students => mean(students.map(s => s.rest).filter(rest => rest !== null));
    return right.length === 0 || restMean(largest) > restMean(right) ? largest[0].record.value : null;
}

/**
 * Identity of a question across sessions. The order of the questions can be
 * shuffled for each game, so the position does not identify it. The key is part
 * of it: rates graded by different keys cannot be compared.
 */
function questionIdentity(question) {
    return JSON.stringify([
        question.type || 'multiple-choice',
        String(question.text || question.question || '').trim(),
        (question.options || []).map(String).sort(),
        resolveCorrectAnswerLabel(question)
    ]);
}

/**
 * Compare sessions of a quiz on the questions that ran in all of them.
 * @param {Object[]} sessions - Saved results, oldest first
 * @returns {Object} `questions` with first and last rate and the change (`clear`
 *          when its interval leaves 0 out), `total` questions of the last session without its polls,
 *          `sessionRates` (mean of the students' rates on those questions),
 *          `change` of that mean from first to last, and its `direction`
 */
export function compareSessions(sessions) {
    const indexed = sessions.map(session => {
        const items = analyzeItems(session);
        const byIdentity = new Map();
        session.questions.forEach((question, i) => {
            if (items[i].successRate === null) return;
            const id = questionIdentity(question);
            byIdentity.set(id, [...(byIdentity.get(id) || []), i]);
        });
        return { session, items, byIdentity };
    });

    const matched = []; // for each common question, its index in every session
    indexed[0].byIdentity.forEach((firstIndices, id) => {
        const lists = indexed.map(s => s.byIdentity.get(id) || []);
        const repeats = Math.min(...lists.map(list => list.length));
        firstIndices.slice(0, repeats).forEach((_, k) => matched.push(lists.map(list => list[k])));
    });
    matched.sort((a, b) => a[0] - b[0]);

    const last = indexed.length - 1;
    const questions = matched.map(indices => {
        const before = indexed[0].items[indices[0]];
        const after = indexed[last].items[indices[last]];
        const change = proportionChange(before.correct, before.asked, after.correct, after.asked);
        const { text, question } = sessions[0].questions[indices[0]];
        return {
            text: text || question || '',
            first: before,
            last: after,
            change,
            clear: Math.min(before.asked, after.asked) >= MIN_ANSWERS && (change.low > 0 || change.high < 0)
        };
    });

    const studentRates = indexed.map(({ session }, s) => {
        const tally = new Map();
        matched.forEach(indices => getAskedPlayers(session, indices[s]).forEach(player => {
            const { asked, correct } = tally.get(player) || { asked: 0, correct: 0 };
            const isCorrect = normalizeAnswerRecord(player.answers?.[indices[s]])?.isCorrect;
            tally.set(player, { asked: asked + 1, correct: correct + (isCorrect ? 1 : 0) });
        }));
        return [...tally.values()].map(t => t.correct / t.asked * 100);
    });

    const change = meanChange(studentRates[0], studentRates[last]);
    return {
        questions,
        total: sessions[last].questions.filter((_, i) => !isPollAt(sessions[last], i)).length,
        sessionRates: studentRates.map(rates => rates.length > 0 ? mean(rates) : null),
        change,
        direction: change?.low > 0 ? 'improving' : change?.high < 0 ? 'declining' : 'unclear'
    };
}
