// Extracts the readable text of a web page in a worker thread. Reads the page
// once with a streaming parser: building and querying a DOM took tens of
// seconds on deeply nested pages.
import { parentPort, workerData } from 'node:worker_threads';
import { Parser } from 'htmlparser2';

const words = (list) => new Set(list.split(' '));

const SKIPPED_TAGS = words('script style nav footer header aside noscript iframe svg form button input select textarea');
const SKIPPED_CLASSES = words('sidebar menu navigation nav comments advertisement ad ads share social related cookie popup modal');
const BLOCK_TAGS = words('p div h1 h2 h3 h4 h5 h6 li br tr');
const MAIN_TAGS = words('main article');
const MAIN_CLASSES = words('content post entry article');
const MAIN_IDS = words('content main article');
const MIN_MAIN_CHARS = 100;

const classesOf = (attributes) => (attributes.class || '').split(/\s+/);

const isMain = (tag, attributes) =>
    MAIN_TAGS.has(tag) || attributes.role === 'main' || MAIN_IDS.has(attributes.id) ||
    classesOf(attributes).some(name => MAIN_CLASSES.has(name));

const isSkipped = (tag, attributes) =>
    SKIPPED_TAGS.has(tag) || classesOf(attributes).some(name => SKIPPED_CLASSES.has(name));

const body = [];                    // text pieces outside skipped elements
const heading = { title: '', h1: '' }; // text of the first <title> and <h1>
const done = { title: false, h1: false };
let capturing = null;               // 'title' or 'h1' while inside the first one
let depth = 0;
let skipDepth = 0;                  // depth of the skipped element we are in, or 0
let mainDepth = 0;                  // depth of the main element we are in, or 0
let mainStart = -1;                 // the main element's range in `body`
let mainEnd = -1;

const parser = new Parser({
    onopentag(tag, attributes) {
        depth++;
        if (tag in heading && !done[tag] && !capturing) capturing = tag;
        if (skipDepth) return;
        if (isSkipped(tag, attributes)) {
            skipDepth = depth;
        } else if (mainStart < 0 && isMain(tag, attributes)) {
            mainDepth = depth;
            mainStart = body.length;
        }
        // The parser leaves some elements open that browsers would close here
        if (!skipDepth && tag !== 'br' && BLOCK_TAGS.has(tag) && body.at(-1) !== '\n') body.push('\n');
    },
    ontext(text) {
        if (capturing) heading[capturing] += text;
        if (!skipDepth && capturing !== 'title') body.push(text);
    },
    onclosetag(tag) {
        if (tag === capturing) {
            done[tag] = true;
            capturing = null;
        }
        if (!skipDepth && BLOCK_TAGS.has(tag)) body.push('\n');
        if (depth === skipDepth) skipDepth = 0;
        if (depth === mainDepth) {
            mainDepth = 0;
            mainEnd = body.length;
        }
        depth--;
    }
});
parser.write(workerData.html);
parser.end();

const main = mainStart < 0 ? '' : body.slice(mainStart, mainEnd).join('');
const text = (main.trim().length < MIN_MAIN_CHARS ? body.join('') : main)
    .replace(/[ \t]+/g, ' ')     // Collapse horizontal whitespace
    .replace(/\n /g, '\n')       // Remove leading whitespace on lines
    .replace(/ \n/g, '\n')       // Remove trailing whitespace on lines
    .replace(/\n{3,}/g, '\n\n')  // Max 2 consecutive newlines
    .trim();

parentPort.postMessage({ title: heading.title.trim() || heading.h1.trim() || 'Untitled', text });
