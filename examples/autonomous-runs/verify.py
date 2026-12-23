"""Check all 256 possible inputs using an independent interpreter, without executing user code."""
import json
from pathlib import Path
import sys


def evaluate(program, value):
    stack = []
    for token in program:
        if token == "x":
            stack.append(value)
        elif token.isdecimal() and 0 <= int(token) <= 255:
            stack.append(int(token))
        elif token in ("+", "*") and len(stack) >= 2:
            right, left = stack.pop(), stack.pop()
            stack.append((left + right if token == "+" else left * right) % 256)
        else:
            raise ValueError("Invalid instruction")
    if len(stack) != 1:
        raise ValueError("Invalid stack height")
    return stack[0]


candidate, tests, reference, report = map(Path, sys.argv[1:])
entry = Path("task/source")
baseline = (entry if entry.exists() else reference).read_text().split()
program = candidate.read_text().split()
total = int(tests.read_text())
matched = 0
example = None
for value in range(total):
    try:
        expected = evaluate(baseline, value)
        observed = evaluate(program, value)
        if expected == observed:
            matched += 1
        elif example is None:
            example = f"Counterexample: x={value} expected={expected} observed={observed}"
    except ValueError:
        break
passed = matched == total
report.with_name("equivalence.txt").write_text(
    (f"{example}\n" if example else "") +
    f"Equivalent results: {matched}/{total}\nOriginal: {len(baseline)} instructions\n"
    f"Candidate: {len(program)} instructions\n")
metrics = {"instructions": len(program), "baseline": len(baseline),
           "reduction": round(100 * (1 - len(program) / max(1, len(baseline))), 2)}
if reference.read_text() != "task/source":
    # Only report a deletion we can reconstruct, independently of the generator's message.
    removed = any(baseline[index:index + 2] in (["0", "+"], ["1", "*"]) and
                  baseline[:index] + baseline[index + 2:] == program
                  for index in range(1, len(baseline) - 1))
    metrics["adf.strategy.identity"] = int(passed and removed)
report.write_text(json.dumps({
    "hardGatePassed": passed,
    "metrics": metrics,
    "diagnosticsRelativePath": "handoff/equivalence.txt",
    "summary": example or "Exhaustive 8-bit equivalence",
}))
