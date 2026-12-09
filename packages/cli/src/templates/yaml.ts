import { isAlias, isMap, isScalar, parseDocument, visit } from 'yaml';

const coreTags = new Set(
  ['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map(tag => `tag:yaml.org,2002:${tag}`),
);

/** Only JSON-shaped YAML 1.2 core data may cross the template boundary. */
export function parseTemplateYaml(text: string): unknown {
  const document = parseDocument(text, { version: '1.2', schema: 'core', uniqueKeys: true });
  if (document.errors.length || document.warnings.length) {
    throw new Error(`Invalid YAML: ${[...document.errors, ...document.warnings].join('; ')}`);
  }
  if (document.directives.yaml.version !== '1.2') {
    throw new Error('Expected YAML 1.2');
  }
  visit(document, {
    Node(_key, node) {
      if (isAlias(node) || node.anchor) {
        throw new Error('YAML anchors and aliases are not supported');
      }
      if (node.tag && !coreTags.has(node.tag)) {
        throw new Error('Custom or non-core YAML tags are not supported');
      }
      if (isMap(node)) {
        for (const pair of node.items) {
          if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
            throw new Error('YAML mapping keys must be strings');
          }
        }
      }
      if (isScalar(node) && typeof node.value === 'number' && !Number.isFinite(node.value)) {
        throw new Error('YAML numbers must be finite');
      }
    },
  });
  return document.toJS({ maxAliasCount: 0 });
}
