import type { BaseCheckpointSaver } from '@langchain/langgraph';
import type { BlobStore } from '../storage/blob-store.js';
import type { GraphSession } from './graph-session.js';
import type { MemoryRun } from './memory/run.js';
import type { WorkflowWorker } from './workflow-worker.js';
export interface BoundRun extends Omit<GraphSession, 'recursionLimit'> {
  checkpointer: BaseCheckpointSaver;
  worker: WorkflowWorker;
  blobs: BlobStore;
  memory?: MemoryRun;
}
