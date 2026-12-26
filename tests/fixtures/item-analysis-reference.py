"""Reference values for tests/unit/item-analysis.dom.test.js.

Independent of the app's code: scipy for the quantiles and the Welch interval,
numpy for the correlations. Run: python3 tests/fixtures/item-analysis-reference.py
"""
import json
import pathlib

import numpy as np
from scipy import stats


def wilson(c, n, conf=0.95):
    ci = stats.binomtest(c, n).proportion_ci(conf, method='wilson')
    return 100 * ci.low, 100 * ci.high


def newcombe(c1, n1, c2, n2, conf=0.99):
    p1, p2 = 100 * c1 / n1, 100 * c2 / n2
    (l1, u1), (l2, u2) = wilson(c1, n1, conf), wilson(c2, n2, conf)
    d = p2 - p1
    return d - np.hypot(p2 - l2, u1 - p1), d + np.hypot(u2 - p2, p1 - l1)


rng = np.random.default_rng(7)
out = {'wilson': [], 'newcombe': [], 'welch': []}
for c, n in [(0, 5), (5, 5), (1, 1), (12, 20), (130, 200)]:
    low, high = wilson(c, n)
    out['wilson'].append(dict(correct=c, n=n, low=low, high=high))
for first, last in [((4, 20), (15, 20)), ((0, 6), (6, 6)), ((90, 180), (100, 200))]:
    low, high = newcombe(*first, *last)
    out['newcombe'].append(dict(first=first, last=last, low=low, high=high))
for n1, n2 in [(5, 5), (5, 30), (22, 19), (150, 180)]:
    a = (rng.binomial(8, 0.5, n1) / 8 * 100).tolist()
    b = (rng.binomial(8, 0.65, n2) / 8 * 100).tolist()
    ci = stats.ttest_ind(b, a, equal_var=False).confidence_interval(0.95)
    out['welch'].append(dict(first=a, last=b, diff=np.mean(b) - np.mean(a), low=ci.low, high=ci.high))

# 14 students x 5 questions; option 0 is the key, '-' is no answer
ability = rng.normal(size=14)
rows = []
for t in ability:
    row = ''
    for difficulty in (-1, -0.5, 0, 0.5, 1):
        u = rng.random()
        row += '0' if u < 1 / (1 + np.exp(difficulty - 1.5 * t)) else rng.choice(['1', '2', '3', '-'], p=[.5, .25, .15, .1])
    rows.append(row)
choice = np.array([list(r) for r in rows])
score = (choice == '0').astype(float)
questions = []
for i in range(5):
    rest = np.delete(score, i, axis=1).mean(axis=1) * 100
    questions.append(dict(
        discrimination=float(np.corrcoef(score[:, i], rest)[0, 1]),
        counts=[int((choice[:, i] == o).sum()) for o in '0123'],
        restMeans=[float(rest[choice[:, i] == o].mean()) if (choice[:, i] == o).any() else None for o in '0123']))
out['items'] = dict(rows=rows, questions=questions)

path = pathlib.Path(__file__).with_suffix('.json')
path.write_text(json.dumps(out, indent=1, default=float) + '\n')
print(path, rows, [round(q['discrimination'], 3) for q in questions])
