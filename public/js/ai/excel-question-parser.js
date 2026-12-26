/**
 * Excel Question Parser
 * Handles Excel/XLSX file parsing and question detection
 * Extracted from generator.js for modularity and testability
 */

import { logger } from '../core/config.js';
import { showAlert, translationManager } from '../utils/translation-manager.js';
import { unifiedErrorHandler as errorHandler } from '../utils/unified-error-handler.js';
import { getItem } from '../utils/storage-utils.js';

// Import XLSX library for Excel processing (loaded globally)
const XLSX = window.XLSX;

/**
 * Batch sizes based on AI provider capabilities
 */
const BATCH_SIZES = {
    'ollama': 5,
    'huggingface': 5,
    'openai': 10,
    'claude': 10,
    'gemini': 10
};

/** Start of a cell that is a header, not a question or an option of a sheet without headers */
const COLUMN_HEADER = /^\W*(question|pregunta|answer|respuesta|option|opci[oó]n|choice|correct|incorrect|wrong|distractor)/i;

/** Text of a cell. 0 and FALSE are values; only empty cells give ''. */
const cellText = (cell) => (cell === null || cell === undefined ? '' : String(cell).trim());

const isBlankRow = (row) => !row || row.every(cell => cellText(cell) === '');

export class ExcelQuestionParser {
    constructor() {
        this.batchInfo = null;
        this.detectedQuestionCount = 0;
        this.unmatchedQuestions = []; // numbers of the questions without a readable correct answer
    }

    /**
     * Check if XLSX library is available
     * @returns {boolean} True if available
     */
    isAvailable() {
        return !!XLSX;
    }

    /**
     * Parse Excel file and return structured data
     * @param {File} file - Excel file to parse
     * @returns {Promise<Object>} Parsed data with rows and metadata
     */
    async parseFile(file) {
        if (!XLSX) {
            throw new Error('Excel processing library not available');
        }

        return new Promise((resolve, reject) => {
            const reader = new FileReader();

            reader.onload = (e) => {
                errorHandler.safeExecute(
                    () => {
                        const data = new Uint8Array(e.target.result);
                        const workbook = XLSX.read(data, { type: 'array' });

                        const firstSheetName = workbook.SheetNames[0];
                        const worksheet = workbook.Sheets[firstSheetName];
                        const jsonData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

                        logger.debug('Excel data parsed:', jsonData.length, 'rows');

                        resolve({
                            data: jsonData,
                            filename: file.name,
                            sheetName: firstSheetName,
                            rowCount: jsonData.length
                        });
                    },
                    { operation: 'excel-file-parsing' },
                    (error) => reject(new Error('Failed to parse Excel file: ' + error.message))
                );
            };

            reader.onerror = () => reject(new Error('Failed to read Excel file'));
            reader.readAsArrayBuffer(file);
        });
    }

    /**
     * Detect Excel format (headers, question column, answer columns)
     * @param {Array} jsonData - Parsed Excel data
     * @returns {Object} Format detection result
     */
    detectFormat(jsonData) {
        if (!jsonData || jsonData.length < 2) {
            return { questionCol: 0, answerCols: [1, 2, 3, 4], hasHeaders: false };
        }

        const headerRow = jsonData[0];
        const dataRow = jsonData[1];

        // Check if first row looks like headers
        const hasHeaders = headerRow && headerRow.some(cell =>
            cell && typeof cell === 'string' &&
            (cell.toLowerCase().includes('question') ||
             cell.toLowerCase().includes('pregunta') ||
             cell.toLowerCase().includes('answer') ||
             cell.toLowerCase().includes('respuesta') ||
             cell.toLowerCase().includes('option') ||
             cell.toLowerCase().includes('opción') ||
             cell.toLowerCase().includes('correct') ||
             cell.toLowerCase().includes('correcto'))
        );

        let questionCol = 0;
        let answerCols = [];
        let correctAnswerCol = -1;
        // True when the Correct column holds an option of its own (Question,
        // Correct, Wrong 1-3), false when it points at one of answerCols.
        let correctIsOption = false;

        if (hasHeaders) {
            const answerHeaders = [];
            const wrongCols = [];
            // "All are correct" in a sheet without headers does not name a column
            const namesColumns = headerRow.some(cell => COLUMN_HEADER.test(cell));
            headerRow.forEach((header, index) => {
                if (!header) return;
                const headerLower = header.toString().toLowerCase();

                if (headerLower.includes('question') || headerLower.includes('pregunta')) {
                    questionCol = index;
                } else if (/incorrect|wrong|distractor/.test(headerLower)) {
                    wrongCols.push(index);
                } else if (headerLower.includes('correct') && namesColumns) {
                    correctAnswerCol = index;
                } else if (headerLower.includes('answer') || headerLower.includes('respuesta')) {
                    answerCols.push(index);
                    answerHeaders.push(index);
                } else if (/option|opci[oó]n|choice/.test(headerLower) || /^[a-f]$/.test(headerLower.trim())) {
                    answerCols.push(index);
                }
            });

            // "Option A | Option B | ... | Answer": the last column names the correct option
            const lastAnswerCol = answerCols[answerCols.length - 1];
            if (correctAnswerCol === -1 && answerCols.length > 2 &&
                answerHeaders.length === 1 && answerHeaders[0] === lastAnswerCol) {
                correctAnswerCol = answerCols.pop();
            }

            // Wrong 1-3 are options next to the correct one. A single such column can be feedback.
            const wrongOptions = wrongCols.length > 1 && answerCols.length <= (correctAnswerCol === -1 ? 1 : 0);
            if (wrongOptions) {
                correctAnswerCol = answerCols[0] ?? correctAnswerCol;
                answerCols = wrongCols;
            }

            if (answerCols.length === 0) {
                for (let i = questionCol + 1; i < headerRow.length && i < questionCol + 5; i++) {
                    if (i !== correctAnswerCol && headerRow[i] && headerRow[i].toString().trim()) {
                        answerCols.push(i);
                    }
                }
            }

            correctIsOption = correctAnswerCol !== -1 &&
                (wrongOptions || (correctAnswerCol < answerCols[0] && answerCols.length < 4));
        } else {
            // No headers - infer from data
            if (dataRow) {
                let longestTextCol = 0;
                let longestLength = 0;

                dataRow.forEach((cell, index) => {
                    if (cell && cell.toString().length > longestLength) {
                        longestLength = cell.toString().length;
                        longestTextCol = index;
                    }
                });

                questionCol = longestTextCol;

                for (let i = 0; i < dataRow.length; i++) {
                    if (i !== questionCol && dataRow[i] && dataRow[i].toString().trim()) {
                        answerCols.push(i);
                    }
                }
            }
        }

        if (answerCols.length === 0) {
            answerCols = [1, 2, 3, 4].filter(col => col < (headerRow?.length || 5));
        }

        logger.debug('Excel format detected:', { hasHeaders, questionCol, answerCols, correctAnswerCol, correctIsOption });

        return { hasHeaders, questionCol, answerCols, correctAnswerCol, correctIsOption };
    }

    /**
     * Read the options of a row and find the correct one.
     * @param {Array} row - Row cells
     * @param {Object} format - Result of detectFormat()
     * @returns {{ options: string[], correctIndex: number, correctText: string }}
     *          correctIndex is -1 when the correct answer matches no option
     */
    readAnswers(row, format) {
        const { answerCols, correctAnswerCol, correctIsOption } = format;
        let optionCols = answerCols;
        let correctCol;

        if (correctAnswerCol === -1) {
            // No Correct column: A=Question, B=Correct, C/D/E=Wrong
            optionCols = [1, 2, 3, 4];
            correctCol = 1;
        } else if (correctIsOption) {
            optionCols = [correctAnswerCol, ...answerCols];
            correctCol = correctAnswerCol;
        }

        const correctText = cellText(row[correctCol ?? correctAnswerCol]);
        if (correctCol === undefined && correctText) {
            // The cell can hold the option text, a letter or a 1-based number.
            // Option texts can be letters or numbers too, so the text goes first.
            correctCol = optionCols.find(col => cellText(row[col]) === correctText);
            if (correctCol === undefined && /^[A-F]$/i.test(correctText)) {
                correctCol = optionCols[correctText.toUpperCase().charCodeAt(0) - 65];
            } else if (correctCol === undefined && /^\d$/.test(correctText)) {
                correctCol = optionCols[Number(correctText) - 1];
            }
        }

        const filledCols = optionCols.filter(col => cellText(row[col]) !== '');
        return {
            options: filledCols.map(col => cellText(row[col])),
            correctIndex: filledCols.indexOf(correctCol),
            correctText
        };
    }

    /**
     * Convert Excel data to structured text for AI processing
     * @param {Array} jsonData - Parsed Excel data
     * @param {string} filename - Original filename
     * @param {string} provider - AI provider name
     * @param {number} batchStart - Starting row for batch
     * @param {number} batchSize - Batch size (null for auto)
     * @returns {string} Structured text for AI
     */
    convertToStructuredText(jsonData, filename, provider = 'ollama', batchStart = 0, batchSize = null) {
        jsonData = jsonData?.filter(row => !isBlankRow(row));
        if (!jsonData || jsonData.length < 2) {
            throw new Error('Excel file must contain at least a header row and one data row');
        }

        // Detect on the whole sheet: later batches do not contain the header row
        const format = this.detectFormat(jsonData);
        const headerRows = format.hasHeaders ? 1 : 0;

        if (batchSize === null) {
            this.resetBatch();
            this.unmatchedQuestions = this.findUnmatchedQuestions(jsonData, format);
            jsonData = jsonData.filter((_row, i) => !this.unmatchedQuestions.includes(i - headerRows + 1));
            if (jsonData.length === headerRows) throw new Error(this.getUnmatchedMessage());
        }

        const totalRows = jsonData.length - headerRows;
        const optimalBatchSize = BATCH_SIZES[provider] || 5;

        // Setup batch info if needed
        if (totalRows > optimalBatchSize && batchSize === null) {
            this.batchInfo = {
                totalQuestions: totalRows,
                batchSize: optimalBatchSize,
                totalBatches: Math.ceil(totalRows / optimalBatchSize),
                currentBatch: 1,
                originalData: jsonData,
                filename: filename
            };

            const modelName = provider === 'ollama'
                ? getItem('ollama_selected_model') || 'Ollama'
                : provider.charAt(0).toUpperCase() + provider.slice(1);

            showAlert('ai_excel_batches', [totalRows, this.batchInfo.totalBatches, optimalBatchSize, modelName]);

            return this.convertToStructuredText(jsonData, filename, provider, 0, optimalBatchSize);
        }

        // Create batch-specific data
        let batchData = jsonData;
        if (batchSize !== null) {
            const startRow = headerRows + batchStart;
            const endRow = Math.min(startRow + batchSize, jsonData.length);

            batchData = format.hasHeaders
                ? [jsonData[0], ...jsonData.slice(startRow, endRow)]
                : jsonData.slice(startRow, endRow);
        }

        const structuredText = this.formatDataWithDetection(batchData, filename, batchStart, batchSize, format);

        if (batchStart === 0) {
            this.detectedQuestionCount = totalRows;
        }

        return structuredText;
    }

    /**
     * Find the questions whose correct answer matches none of their options
     * @param {Array} jsonData - Parsed data without blank rows
     * @param {Object} format - Result of detectFormat()
     * @returns {number[]} 1-based question numbers
     */
    findUnmatchedQuestions(jsonData, format) {
        const numbers = [];
        jsonData.slice(format.hasHeaders ? 1 : 0).forEach((row, i) => {
            const { options, correctIndex, correctText } = this.readAnswers(row, format);
            if (correctIndex === -1 && (options.length > 0 || correctText)) numbers.push(i + 1);
        });
        return numbers;
    }

    /** @returns {string} Translated warning about the questions left out, '' when there are none */
    getUnmatchedMessage() {
        const numbers = this.unmatchedQuestions;
        if (numbers.length === 0) return '';
        const list = numbers.slice(0, 10).join(', ') + (numbers.length > 10 ? ', ...' : '');
        return translationManager.getTranslationSync('ai_excel_unmatched', [numbers.length, list]);
    }

    /**
     * Format Excel data with detected format
     * @param {Array} jsonData - Parsed data
     * @param {string} filename - Filename
     * @param {number} batchStart - Batch start index
     * @param {number} batchSize - Batch size
     * @param {Object} format - Result of detectFormat()
     * @returns {string} Formatted text
     */
    formatDataWithDetection(jsonData, filename, batchStart = 0, batchSize = null, format = this.detectFormat(jsonData)) {
        let text = `# Quiz Questions from Excel File: ${filename}\n\n`;
        text += 'IMPORTANT: These are existing questions from an Excel file. Convert them exactly as written.\n\n';

        if (this.batchInfo && batchSize !== null) {
            const batchEnd = Math.min(batchStart + batchSize, this.batchInfo.totalQuestions);
            text += `BATCH PROCESSING: Questions ${batchStart + 1} to ${batchEnd} (Batch ${this.batchInfo.currentBatch} of ${this.batchInfo.totalBatches})\n\n`;
        }

        if (format.hasHeaders) {
            const headerRow = jsonData[0];
            text += 'Detected Format:\n';
            text += `- Question Column: ${headerRow[format.questionCol] || 'Column ' + String.fromCharCode(65 + format.questionCol)}\n`;
            text += `- Answer Columns: ${format.answerCols.map(col => headerRow[col] || 'Column ' + String.fromCharCode(65 + col)).join(', ')}\n`;
            if (format.correctAnswerCol !== -1) {
                text += `- Correct Answer Column: ${headerRow[format.correctAnswerCol]}\n`;
            }
            text += '\n';
        }

        text += 'EXCEL QUESTIONS TO CONVERT:\n\n';

        const startRow = format.hasHeaders ? 1 : 0;
        let questionNumber = batchStart + 1;

        for (let i = startRow; i < jsonData.length; i++) {
            const row = jsonData[i];

            if (isBlankRow(row)) {
                continue;
            }

            text += `Question ${questionNumber}:\n`;

            const questionText = cellText(row[format.questionCol]);
            if (questionText) {
                text += `  Question: ${questionText}\n`;
            }

            const { options, correctIndex } = this.readAnswers(row, format);
            options.forEach((option, index) => {
                text += `  Option ${index + 1}: ${option}\n`;
            });

            if (correctIndex !== -1) {
                text += `  CORRECT_ANSWER_INDEX: ${correctIndex}\n`;
            }

            text += '\n';
            questionNumber++;
        }

        text += '\nINSTRUCTIONS FOR AI:\n';
        text += '- Convert these existing questions to JSON format\n';
        text += '- Copy ALL text EXACTLY as written - do not change any words\n';
        text += '- Use CORRECT_ANSWER_INDEX number provided for each question\n';
        text += '- If a question has no CORRECT_ANSWER_INDEX, leave out its correctAnswer field - do not guess\n';
        text += '- Do NOT translate or modify the language\n';

        return text;
    }

    /**
     * Get current batch info
     * @returns {Object|null} Batch info or null
     */
    getBatchInfo() {
        return this.batchInfo;
    }

    /**
     * Reset batch processing state
     */
    resetBatch() {
        this.batchInfo = null;
        this.detectedQuestionCount = 0;
        this.unmatchedQuestions = [];
    }

    /**
     * Advance to next batch
     * @returns {boolean} True if there's a next batch
     */
    nextBatch() {
        if (!this.batchInfo) return false;

        this.batchInfo.currentBatch++;
        return this.batchInfo.currentBatch <= this.batchInfo.totalBatches;
    }

    /**
     * Get detected question count
     * @returns {number} Question count
     */
    getDetectedQuestionCount() {
        return this.detectedQuestionCount;
    }
}

// Export singleton instance
export const excelQuestionParser = new ExcelQuestionParser();
