import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';

export function openCheckpoints(path: string, readOnly = false) {
  const saver = SqliteSaver.fromConnString(path);
  try {
    if (readOnly) saver.db.pragma('query_only=ON');
    else {
      saver.db.pragma('journal_mode=WAL');
      saver.db.pragma('synchronous=FULL');
    }
    return saver;
  } catch (error) {
    saver.db.close();
    throw error;
  }
}
