export interface WorkflowPort {
  name: string;
  kind: string;
  optional?: boolean;
}

export interface WorkerBinding {
  runner: string;
  version?: number;
  model?: string;
  inline?: boolean;
  inputs?: WorkflowPort[];
  outputs?: WorkflowPort[];
  strategy?: boolean;
  memory?: boolean;
  regression?: boolean;
}

export interface WorkflowBindings {
  source: 'preset' | 'run';
  workers: Record<string, WorkerBinding>;
  limit: number;
  objective?: { metric: string; direction: 'maximize' | 'minimize'; target?: number };
}
