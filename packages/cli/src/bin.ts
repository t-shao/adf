#!/usr/bin/env node
import { executeCli } from './native-entry.js';

executeCli(process.argv.slice(2)).then(
  code => {
    process.exitCode = code;
  },
  error => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  },
);
