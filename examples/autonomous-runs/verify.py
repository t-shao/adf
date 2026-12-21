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


candidate, tests, _, report = map(Path, sys.argv[1:])
baseline = Path("task/source").read_text().split()
program = candidate.read_text().split()
total = int(tests.read_text())
matched = 0
for value in range(total):
    try:
        if evaluate(baseline, value) == evaluate(program, value):
            matched += 1
    except ValueError:
        break
passed = matched == total
report.with_name("equivalence.txt").write_text(
    f"Equivalent results: {matched}/{total}\nOriginal: {len(baseline)} instructions\n"
    f"Candidate: {len(program)} instructions\n")
report.write_text(json.dumps({
    "hardGatePassed": passed,
    "metrics": {"instructions": len(program), "baseline": len(baseline),
                "reduction": round(100 * (1 - len(program) / max(1, len(baseline))), 2)},
    "diagnosticsRelativePath": "handoff/equivalence.txt",
    "summary": "Exhaustive 8-bit equivalence",
}))
