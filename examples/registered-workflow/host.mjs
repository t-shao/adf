import { createRequire } from 'node:module';
import { copyNode, executeCli } from '../../packages/cli/dist/index.js';
import { stepMetadata } from '../../packages/runtime/dist/host/index.js';

// Use the host's LangGraph installation in this checkout. In a separate owner package
// import from @adf/cli, @adf/runtime/host and the same version of @langchain/langgraph.
const require = createRequire(new URL('../../packages/cli/package.json', import.meta.url));
const { Annotation, START, END, StateGraph } = require('@langchain/langgraph');
const state = Annotation.Root({
  source: Annotation(),
  bytes: Annotation(),
  approved: Annotation(),
});
const step = stepMetadata();
const publish = copyNode('source', 'exported');
const output = { role: 'publish', key: 'publish/1', port: 'exported', name: 'export.txt' };

const workflow = {
  id: 'text-export',
  revision: 'v1',
  title: '文本导出',
  nodeLabels: { measure: '检查大小', review: '确认导出', publish: '保存文件' },
  publicRoutes: ['accept', 'decline'],
  bind: () => ({ publish }),
  initial: ({ source }) => ({ source }),
  graph({ resources, confirm, execute }) {
    return new StateGraph(state)
      .addNode(
        'measure',
        ({ source }) => ({ bytes: resources().read(source.digest, 65536).byteLength }),
        step('state', ['source'], ['bytes']),
      )
      .addNode(
        'review',
        ({ bytes }) => ({
          approved: confirm({ title: '确认导出', detail: `文件共 ${bytes} 字节。确认后保存副本。` }),
        }),
        step('interrupt', ['bytes'], ['approved']),
      )
      .addNode(
        'publish',
        async ({ source }) => {
          await execute({ role: output.role, key: output.key, inputs: { source } });
          return {};
        },
        step({ worker: 'publish' }, ['source'], []),
      )
      .addEdge(START, 'measure')
      .addEdge('measure', 'review')
      .addConditionalEdges('review', state => state.approved ? 'accept' : 'decline', {
        accept: 'publish',
        decline: END,
      })
      .addEdge('publish', END);
  },
  complete({ approved }, { archive, source }) {
    if (!approved) return { status: 'rejected' };
    const saved = archive.committed(output.key, publish.runner).output(output.port);
    if (saved.digest !== source.digest) throw new Error('Export differs from its input');
    return { status: 'verified', outputs: [output] };
  },
};

process.exitCode = await executeCli(process.argv.slice(2), { workflows: [workflow] });
