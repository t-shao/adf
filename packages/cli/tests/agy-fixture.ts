// A CLI fixture with separate control output and native interaction content.
const conversation = '11111111-1111-4111-8111-111111111111';
export const agyTranscript = `
logdir="$HOME/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs"
mkdir -p "$logdir"
cat > "$logdir/transcript_full.jsonl" <<'EOF'
{"step_index":0,"type":"USER_INPUT","source":"USER_EXPLICIT","content":"Synthetic task","status":"DONE"}
{"step_index":1,"type":"PLANNER_RESPONSE","source":"MODEL","content":"local-marker","status":"DONE"}
EOF
printf '{"event":"init","conversation_id":"${conversation}","init":{"cwd":"%s"}}\\n' "$PWD"
echo '{"event":"result","result":{"conversation_id":"${conversation}","status":"SUCCESS","response":"terminal-only"}}'
`;
