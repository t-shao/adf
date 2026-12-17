#!/usr/bin/env node
import { executeLegacyCli } from './legacy-entry.js';

executeLegacyCli(process.argv.slice(2)).then(
  code => {
    process.exitCode = code;
  },
  error => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  },
);
