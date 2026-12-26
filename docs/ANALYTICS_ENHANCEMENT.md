# Quiz Analytics

Post-game analytics for identifying weak questions, misconceptions, and concept
gaps. This document describes what the code actually does; earlier revisions
described a server-side analytics pipeline (`questionAnalytics`,
`questionMetadata`, `gameMetrics` written into the result file) that was never
implemented.

## Where the work happens

| Concern | File |
|---|---|
| Saving results | `services/results-service.js` (`saveResults`) |
| CSV export (analytics, simple, responses) | `services/results-service.js` |
| Reading saved answers (labels, correct answer, who was asked) | `public/js/utils/results-viewer/answer-format.js` |
| Statistics per question, comparison of sessions | `public/js/utils/results-viewer/item-analysis.js` |
| Review flags, concepts, modal, charts | `public/js/utils/results-viewer/results-analytics.js` |
| Chart colours & theme | `public/js/utils/results-viewer/chart-theme.js` |
| PDF / Excel export | `public/js/utils/results-viewer/results-exporter.js` |
| Cross-session comparison modals | `public/js/utils/results-viewer/results-comparison.js` |
| Orchestration & wiring | `public/js/utils/results-viewer.js` |

Analytics are **computed on demand in the browser** from the saved result file.
Nothing analytical is persisted, so improvements to the maths apply retroactively
to every game already on disk.

## Saved result format

```json
{
  "schemaVersion": 2,
  "quizTitle": "Quiz Name",
  "gamePin": "123456",
  "startTime": "2026-01-01T10:00:00Z",
  "endTime": "2026-01-01T10:30:00Z",
  "saved": "2026-01-01T10:30:02Z",
  "questions": [
    {
      "questionNumber": 1,
      "text": "What is the capital of France?",
      "type": "multiple-choice",
      "options": ["London", "Paris", "Berlin", "Madrid"],
      "correctAnswer": 1,
      "difficulty": "medium",
      "timeLimit": 60,
      "concepts": ["Geography"],
      "endedBy": "timeout",
      "openMs": 60000
    }
  ],
  "results": [
    {
      "name": "Ana",
      "score": 2183,
      "shown": [0],
      "fiftyFiftyOn": null,
      "answers": [
        { "answer": 1, "isCorrect": true, "points": 2183, "timeMs": 484,
          "breakdown": { "basePoints": 200, "timeBonus": 1983,
                         "difficultyMultiplier": 2, "doublePointsMultiplier": 1 } }
      ]
    }
  ]
}
```

Notes that matter when reading this data:

- **Answers are option indices**, not text, for `multiple-choice`,
  `multiple-correct` and `ordering`. Anything user-facing must resolve them
  against `question.options` — `formatAnswerLabel()` / `_formatAnswerValue()`.
- **The correct answer lives in a different field per type**: `correctAnswer`
  (multiple-choice, true-false, numeric), `correctAnswers` (multiple-correct),
  `correctOrder` (ordering). Use `getCorrectAnswerValue()` /
  `_formatCorrectAnswer()` rather than reading `correctAnswer` directly; both
  defer to `ScoringService.getCorrectAnswerKey()`'s field priority.
- **A missing answer is a `null` slot.** Test for presence, not truthiness:
  an answer of `0` (option A) or `false` is a real response.
- **Schema 2 (December 2026) records who was asked.** `shown` lists the
  questions a player had on screen, `endedBy` is `timeout`, `all-answered`,
  `host` or `aborted` (the game ended during the question), and `openMs` is how
  long the question was open. Both are absent on a question that never started.
- **Verdicts are read, never recomputed.** `isCorrect` is whatever the server
  recorded while grading; nothing in the analytics path re-grades an answer.
- **Points are not percentages.** Difficulty multipliers and time bonuses make a
  single question worth thousands of points, so any "success rate" must be
  computed from `isCorrect` counts, never from a points ratio.
- The listing endpoint (`GET /api/results`) omits the per-player `results`
  array and sends `participantCount` + `averageScore` instead; the detail
  endpoint (`GET /api/results/:filename`) returns the full file.

## Per-question analytics

`calculateQuestionAnalytics(result)` returns one object per question:

| Field | Meaning |
|---|---|
| `asked` / `answered` / `correct` | Students the question was put to, who answered, who were right |
| `interval` | 95% Wilson interval of the success rate |
| `chance` | Rate expected from guessing: 50 for true/false, 100 / options for multiple choice, else `null` |
| `discrimination` | Correlation of the score on this question with the score on the others, or `null` |
| `options` | Per option: `count`, `isKey` and `restMean`, the mean score of its choosers on the other questions |
| `betterOption` | Option that suggests a wrong answer key, or `null` |
| `timedResponses` | Responses that carry a `timeMs`; averages use this, not `answered` |
| `successRate` | `correct / asked × 100` |
| `averageTime` / `averagePoints` | Averaged over timed / all responses |
| `correctAnswerLabel` | Correct answer as display text |
| `commonWrongAnswers` | `{ "London": 2 }` — keyed by option text |
| `unanswered` | `true` when nobody reached the question |
| `problemFlags` | Review flags (see below) |

`getAskedPlayers()` defines who was asked: the players who answered, plus those
who had the question on screen, unless the question was cut off by the end of
the game. A student who saw the question and gave no answer counts as not
correct. Older files do not record who saw a question; there it counts for
everybody once anybody answered it. `_askedPlayers` on the server is the same
rule.

A question put to nobody is marked `unanswered`, is never flagged, and is
excluded from the summary averages, from hardest/easiest and from the concepts.

Discrimination needs at least 10 students who were asked at least 4 other graded
questions, and is `null` below that. With 20 students its standard error is
about 0.2, so a low value is a reason to read the question again, not a
verdict on it.

### Review flags

| Flag | Trigger |
|---|---|
| `check_key` (high) | `betterOption` is set |
| `many_unanswered` (medium) | at least 1/3 of the students asked gave no answer |
| `low_success` (high) | success rate < 40%, or < chance + 10 if that is higher |
| `moderate_success` (medium) | success rate < 60%, or < chance + 25 if that is higher |
| `time_vs_success` (high) | avg time > 75% of the time limit and success < 50% (needs timing) |
| `quick_wrong` (medium) | avg time < 40% of the time limit and success < 70% (needs timing) |
| `common_wrong_answer` (medium) | one wrong option took ≥ 40% of responses, and `check_key` is not raised |

No flag is raised from fewer than 5 students. With `many_unanswered`, the other
flags use the rate among those who answered, because the overall rate then mixes
a lack of time with a lack of knowledge.

`check_key` is raised when at least as many students (3 or more) chose another
option as chose the key, they did better on the other questions than those who
chose the key, and discrimination is negative or nobody chose the key. In a
simulation with 20 students it was raised for 2 to 3% of the sound questions (5% with 10 students) and
found 62 to 69% of the wrong keys. A negative discrimination alone would be
raised for 15 to 22% of the sound questions.

Ordering, numeric and multiple-correct questions have no single option to compare.
There `check_key` needs 10 answers, at least half of them the same wrong one, and
either nobody right or, as above, better students among those who gave it. This
rule comes from one real class, in which 20 of 22 gave the order the teacher
meant and the key was lost in the editor. It has not been simulated.

Flag messages are translated (`analytics_flag_*` keys, all 9 locales).

## Concept mastery

Questions may carry a `concepts` array. `calculateConceptMastery()` aggregates
per-concept success into four bands (mastered ≥ 80, proficient ≥ 60,
developing ≥ 40, needs-work). The rate divides by the students who were asked,
and a concept whose questions were never put to anybody is left out.

Earlier versions suggested "strengthen A to improve B" for concept pairs in which
the same players were weak. That was removed: students who are weak overall
produce the same pattern for any two concepts.

## Comparison of sessions

`compareSessions()` compares the first and the last selected session on the
questions that ran in all of them. A question is identified by its type, text,
options and correct answer, because its position changes when the questions are
shuffled. The window names how many questions were compared.

- Per question: both rates with their counts, and the change. It is marked as
  clear when its 99% interval (Newcombe) excludes 0. The level is 99% because all
  the questions of a quiz are looked at together.
- Overall: the change of the mean student rate with its 95% interval (Welch). It
  is called improving or declining only when the interval excludes 0, and is
  withheld with fewer than 5 students in either session.

The sessions are treated as different groups of students. When the same students
took both, the intervals are usually too wide, because names typed at the start
of a game do not identify a student well enough to pair the results.

## Charts

`chart-theme.js` owns colour. Chart chrome (tick text, gridlines) follows the
app's design tokens so charts stay legible in both themes; data colour comes
from a fixed, validated palette:

- one series colour, plus one emphasis colour for questions flagged for review
  (light `#2563eb`/`#b91c1c`, dark `#3b82f6`/`#ef4444`);
- the same series colour for the single line of the comparison chart.

The palette passes lightness-band, chroma, CVD-separation, normal-vision and
contrast checks in both modes. The previous green/amber/orange/red ramp did not:
its middle two steps were ΔE 4.1 apart in normal vision (0.1 under
deuteranopia), and it double-encoded bar length as hue. Mastery *bands* still
appear as colour in the concepts list, where each row carries an icon and the
legend names the levels.

## Exports

| Export | Produced by | Contents |
|---|---|---|
| Analytics CSV | server | One row per question: correct answer, per-player answer/time/points/verdict, success rate, avg time, total points earned, hardest-for, most common wrong answer, plus a game summary block |
| Simple CSV | server | One row per player-answer |
| Responses CSV | server | One row per student and question put to them, unanswered ones included |
| Excel (XLSX) | client (SheetJS) | Summary / Question analysis / Player results / Common wrong answers sheets |
| PDF | client (jsPDF, lazy-loaded) | Summary page plus per-question analysis (first 20 questions) |
| Comparison PDF | client | Session-over-session trends |

Responses CSV: `answered`, `correct`, `double_points` and `fifty_fifty` are 1 or
0, times are in milliseconds, and a cell is empty where nothing was recorded (no
answer, a poll without a verdict, an old file). `correct` is 0 for a student who
saw the question and gave no answer; filter on `answered` for another rule.

All CSV values pass through `_sanitizeCsvValue()` (formula-injection defence).
The analytics CSV's "Overall Success Rate" is a correctness ratio; it is not
derived from points.

## Entry points

- Results viewer → per-result **Analytics** button.
- Results viewer → result row → detail modal → **Quiz Analytics** button.
- Analytics modal → **Questions** tab → click a question for the drill-down
  (answer distribution, response-time buckets, common wrong answers).
- Results viewer → **Compare Sessions** (quizzes with 2+ saved sessions).

## Tests

| Scope | File |
|---|---|
| Statistics per question, comparison | `tests/unit/item-analysis.dom.test.js` (reference values from scipy: `tests/fixtures/item-analysis-reference.py`) |
| Flags, concepts, question details, responses CSV | `tests/unit/results-statistics.dom.test.js` |
| What a game records | `tests/unit/results-recording.test.js` |
| Reading of saved answers, summaries | `tests/unit/results-analytics.dom.test.js` |
| Modal DOM & tab scoping | `tests/unit/results-analytics-modal.dom.test.js` |
| Comparison modal DOM | `tests/unit/results-comparison.dom.test.js` |
| Server export/CSV | `tests/unit/results-service.test.js` |
| End-to-end wiring | `tests/e2e/analytics-modal.spec.js` (seeds and removes its own result file) |
