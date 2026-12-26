import type { StateSnapshot } from '@langchain/langgraph';

/** Walk from the observed head toward its root. The LangGraph iterator can also
 * contain the head and checkpoints from other branches. Return false for a
 * truncated chain or a transition the caller could not interpret. */
export async function visitAncestry(
  head: StateSnapshot,
  history: AsyncIterable<StateSnapshot>,
  visit: (parent: StateSnapshot, child: StateSnapshot) => boolean,
) {
  let child = head;
  try {
    for await (const parent of history) {
      const wanted = child.parentConfig?.configurable?.checkpoint_id;
      if (!wanted) break;
      if (parent.config.configurable?.checkpoint_id !== wanted) continue;
      if (!visit(parent, child)) return false;
      child = parent;
    }
    return !child.parentConfig;
  } catch {
    return false;
  }
}
