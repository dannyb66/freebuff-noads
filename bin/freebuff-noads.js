#!/usr/bin/env node
import { run } from '../lib/launcher.js';

run(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`freebuff-noads: ${message}\n`);
    process.exitCode = typeof error?.exitCode === 'number' ? error.exitCode : 1;
  });
