"""One deterministic peephole pass. The input language has no calls or host capabilities."""
from pathlib import Path
import sys

simulate = sys.argv[1:2] == ["simulate"]
# Without a guidance port the adapter passes the prompt as the final argument.
prefix_only = False
if simulate:
    sections = sys.argv[-1].split("\n\n", 2)
    if len(sections) < 2 or not sections[1].startswith(("扫描全程序", "只检查程序开头")):
        raise ValueError("Expected one of the two registered prompts")
    prefix_only = sections[1].startswith("只检查程序开头")
previous = Path("incumbent")
program = (previous if previous.is_file() else Path("baseline")).read_text().split()
strategy = "保留当前实现，未发现可继续化简的指令。"
for index in range(1, len(program)):
    if prefix_only and index > 2:
        break
    tail = program[index - 1:index + 1]
    if tail in (["0", "+"], ["1", "*"]):
        strategy = "删除加零操作，保持栈顶值不变。" if tail[0] == "0" else "删除乘一操作，保持栈顶值不变。"
        del program[index - 1:index + 1]
        break
    if (not simulate and "--identity-only" not in sys.argv and index >= 2 and program[index] in ("+", "*")
            and program[index - 2].isdecimal() and program[index - 1].isdecimal()):
        left, right = map(int, program[index - 2:index])
        combined = left + right if program[index] == "+" else left * right
        strategy = f"把常量表达式 {left} {program[index]} {right} 折叠为 {combined % 256}，省去运行时计算。"
        program[index - 2:index + 1] = [str(combined % 256)]
        break
Path("candidate").write_text(" ".join(program) + "\n")
Path("codex-last-message.txt" if simulate else "strategy.txt").write_text(strategy)
