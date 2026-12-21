"""One deterministic peephole pass. The input language has no calls or host capabilities."""
from pathlib import Path

previous = Path("incumbent")
program = (previous if previous.is_file() else Path("baseline")).read_text().split()
for index in range(1, len(program)):
    tail = program[index - 1:index + 1]
    if tail in (["0", "+"], ["1", "*"]):
        del program[index - 1:index + 1]
        break
    if (index >= 2 and program[index] in ("+", "*")
            and program[index - 2].isdecimal() and program[index - 1].isdecimal()):
        left, right = map(int, program[index - 2:index])
        combined = left + right if program[index] == "+" else left * right
        program[index - 2:index + 1] = [str(combined % 256)]
        break
Path("candidate").write_text(" ".join(program) + "\n")
