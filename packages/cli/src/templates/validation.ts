export type Config = Record<string, unknown>;

export function object(value: unknown, path: string, keys?: readonly string[]): Config {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new Error(`${path}: expected an object`);
  }
  for (const key of Object.keys(value)) {
    if (keys && !keys.includes(key)) {
      throw new Error(`${path}.${key}: unknown field`);
    }
  }
  return value as Config;
}

export function string(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${path}: expected a nonempty string`);
  }
  return value;
}

export function strings(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every(item => typeof item === 'string' && !item.includes('\0'))
  ) {
    throw new Error(`${path}: expected a list of strings`);
  }
  return value;
}

export function choice<T extends string>(value: unknown, path: string, choices: readonly T[]): T {
  if (!choices.includes(value as T)) {
    throw new Error(`${path}: expected one of ${choices.join(', ')}`);
  }
  return value as T;
}

export function positiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${path}: expected a positive integer`);
  }
  return value;
}

export function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${path}: expected a finite number`);
  }
  return value;
}

/** Direct Web config objects must obey the same JSON boundary as YAML. */
export function validateJson(value: unknown, path = 'config', active = new Set<object>()): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (!value || typeof value !== 'object' || active.has(value)) {
    throw new Error(`${path}: expected acyclic JSON data`);
  }
  if (Object.getOwnPropertySymbols(value).length) {
    throw new Error(`${path}: symbol keys are not JSON data`);
  }
  active.add(value);
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) validateJson(item, `${path}[${index}]`, active);
  } else {
    for (const key of Object.keys(object(value, path))) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !('value' in property))
        throw new Error(`${path}.${key}: expected a data property`);
      validateJson(property.value, `${path}.${key}`, active);
    }
  }
  active.delete(value);
}
