// Runner-only retention. No provider requests, app I/O, heartbeats or credentials.
import { readFile } from 'node:fs/promises';
import { retentionWaitMs } from './retention.mjs';

const report = JSON.parse(await readFile(process.argv[2], 'utf8'));
const remaining = retentionWaitMs(report);
console.log(
  `All browser/MCP clients are closed. Retaining disposable resources until ${report.retainedForMeasurement.until} for hourly storage telemetry; no application traffic is sent.`,
);
await new Promise((resolve) => setTimeout(resolve, remaining));
