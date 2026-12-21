"""Repair a token rule. Only the three fixture expressions can reach the regex engine."""
import re
from pathlib import Path
import sys


BROKEN = r"[A-z]\w*"
LETTERS = r"[A-Za-z]\w*"
FIXED = "[A-Za-z][A-Za-z0-9_]*"


def counterexample(pattern):
    if pattern not in (BROKEN, LETTERS, FIXED):
        return "未知规则"
    for char in [chr(code) for code in range(128)] + ["é", "字", "𝟙"]:
        letter = char.isascii() and char.isalpha()
        for token, valid in ((char, letter), ("a" + char, letter or char in "_0123456789")):
            if bool(re.fullmatch(pattern, token)) != valid:
                return token
    return None


def reproduce():
    pattern = Path("source").read_text().strip()
    failing = counterexample(pattern)
    if not failing or pattern not in (BROKEN, LETTERS):
        raise ValueError("Expected a reproducible tokenizer defect")
    Path("reproduction").write_text(f"规则 {pattern} 错误地接受了 {failing!r}。")


def simulate():
    prompt = sys.stdin.read()
    failure = Path("reproduction").read_text()
    if not Path("diagnosis").exists():
        cause = ("A 到 z 的连续区间包含标点。首字符应只接受英文字母。"
                 if BROKEN in failure else "尾部的词字符匹配范围过宽。")
        Path("diagnosis").write_text(f"{failure}\n{cause}还需检查尾部的非英文字符。")
        return
    strict = "ascii" in prompt.lower() or Path("previous").exists() or LETTERS in failure
    Path("candidate").write_text((FIXED if strict else LETTERS) + "\n")
    summary = ("首字符限定为英文字母，后续只允许英文字母、数字和下划线。"
               if strict else "拆开大小写字母区间，保留原有尾部规则。仍需确认非英文字符。")
    Path("codex-last-message.txt").write_text(summary)


if __name__ == "__main__":
    if sys.argv[1] == "reproduce":
        reproduce()
    elif sys.argv[1] == "verify":
        failure = counterexample(Path("candidate").read_text().strip())
        sys.exit(0 if failure is None else 1)
    else:
        simulate()
