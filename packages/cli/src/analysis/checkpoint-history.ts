import type { StateSnapshot } from '@langchain/langgraph';

// LangGraph can apply a task's pending writes in getState() before the next
// checkpoint is durable. getStateHistory() still has the committed values.
export function hasPendingWrites(head: StateSnapshot) {
  return head.tasks.length > head.next.length;
}

/** Walk from the observed head toward its root. The LangGraph iterator can also
 * contain the head and checkpoints from other branches. Return false for a
 * truncated chain or a transition the caller could not interpret. */
export async function visitAncestry(
  head: StateSnapshot,
  history: AsyncIterable<StateSnapshot>,
  visit: (parent: StateSnapshot, child: StateSnapshot) => boolean,
) {
  const pending = hasPendingWrites(head);
  const headId = head.config.configurable?.checkpoint_id;
  let child: StateSnapshot | undefined = pending ? undefined : head;
  try {
    for await (const parent of history) {
      if (!child) {
        if (headId && parent.config.configurable?.checkpoint_id === headId) child = parent;
        continue;
      }
      const wanted = child.parentConfig?.configurable?.checkpoint_id;
      if (!wanted) break;
      if (parent.config.configurable?.checkpoint_id !== wanted) continue;
      if (!visit(parent, child)) return false;
      child = parent;
    }
    return !pending && !!child && !child.parentConfig;
  } catch {
    return false;
  }
}
