import { runFleetHarness } from './harness.js';

export async function runCapabilityBenchmark(
    broadcastMsg,
    abortSignal = null,
    { onlyModels = null, rapid = false } = {},
) {
    return runFleetHarness(broadcastMsg, abortSignal, { onlyModels, rapid });
}
