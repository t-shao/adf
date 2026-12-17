import { isGraphInterrupt } from '@langchain/langgraph';
import { type Span, SpanStatusCode, trace } from '@opentelemetry/api';

const tracer = trace.getTracer('adf.native');

type TraceKind = 'workflow' | 'node' | 'executor' | 'eval_gate';

/** Use only static, framework-owned stages. Never attach arbitrary arguments or errors. */
export function traceNative<Result>(
  kind: TraceKind,
  stage: string,
  operation: (span: Span) => Result,
): Result {
  return tracer.startActiveSpan(`adf.${kind}`, { attributes: { 'adf.stage': stage } }, span => {
    const fail = (error: unknown) => {
      if (isGraphInterrupt(error)) span.setAttribute('adf.outcome', 'waiting_approval');
      else {
        span.setAttribute('adf.outcome', 'failed');
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end();
    };
    try {
      const result = operation(span);
      if (result instanceof Promise) {
        void result.then(() => span.end(), fail);
      } else span.end();
      return result;
    } catch (error) {
      fail(error);
      throw error;
    }
  });
}

export function traceNode<State, Result>(
  stage: string,
  node: (state: State, span: Span) => Result,
) {
  return (state: State) => traceNative('node', stage, span => node(state, span));
}
