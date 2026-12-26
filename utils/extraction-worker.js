/**
 * Runs a text-extraction worker (PDF, DOCX, web page) with a heap cap and a
 * timeout, so a hostile document cannot block or exhaust the server.
 */
const { Worker } = require('worker_threads');

const WORKER_HEAP_MB = 256;
const MAX_CONCURRENT = 2;
let activeWorkers = 0;

/** Are all extraction slots taken? Check before calling runExtractionWorker(). */
function extractionBusy() {
    return activeWorkers >= MAX_CONCURRENT;
}

function runExtractionWorker(workerPath, workerData, timeoutMs, timeoutMessage) {
    return new Promise((resolve, reject) => {
        activeWorkers++;
        const worker = new Worker(workerPath, {
            workerData,
            resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB }
        });
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            activeWorkers--;
            worker.terminate();
            fn(value);
        };
        const timer = setTimeout(() => finish(reject, new Error(timeoutMessage)), timeoutMs);
        worker.once('message', result => finish(resolve, result));
        worker.once('error', error => finish(reject, error));
        worker.once('exit', code => finish(reject, new Error(`Extraction worker exited with code ${code}`)));
    });
}

module.exports = { extractionBusy, runExtractionWorker };
