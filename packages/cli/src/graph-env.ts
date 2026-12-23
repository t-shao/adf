/** Dedicated local host processes use only ADF's opt-in, content-free telemetry.
 * LangChain can otherwise install callbacks that receive complete graph state. */
export const localGraphEnv = {
  LANGSMITH_TRACING: 'false',
  LANGSMITH_TRACING_V2: 'false',
  LANGCHAIN_TRACING: 'false',
  LANGCHAIN_TRACING_V2: 'false',
  LANGCHAIN_VERBOSE: 'false',
} as const;
