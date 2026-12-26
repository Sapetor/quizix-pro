/**
 * Runs a text-extraction worker (PDF, DOCX, web page) with a heap cap and a
 * timeout, so a hostile document cannot block or exhaust the server.
 */
const { Worker } = require('worker_threads');

const WORKER_HEAP_MB = 256;
const MAX_CONCURRENT = 2;
// One extraction per client, so a single client cannot hold every slot.
const activeClients = new Set();

/** Must this client wait? Check before calling runExtractionWorker(). */
function extractionBusy(clientIP) {
    return activeClients.size >= MAX_CONCURRENT || activeClients.has(clientIP);
}

function runExtractionWorker(clientIP, workerPath, workerData, timeoutMs, timeoutMessage) {
    return new Promise((resolve, reject) => {
        activeClients.add(clientIP);
        const worker = new Worker(workerPath, {
            workerData,
            resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB }
        });
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            activeClients.delete(clientIP);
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
