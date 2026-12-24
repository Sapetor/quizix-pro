/**
 * AI Provider Service
 * Handles AI provider configuration, initialization, and API calls
 * Extracted from generator.js for modularity and testability
 */

import { logger, AI } from '../core/config.js';
import { secureStorage } from '../services/secure-storage-service.js';
import { unifiedErrorHandler as errorHandler } from '../utils/unified-error-handler.js';
import { APIHelper } from '../utils/api-helper.js';
import { getItem } from '../utils/storage-utils.js';
import { buildOllamaEnhancedPrompt } from './prompts.js';

/**
 * Provider configurations with their endpoints and models
 */
const PROVIDERS = {
    ollama: {
        name: 'Ollama (Local)',
        apiKey: false,
        endpoint: 'api/ollama/generate',
        models: ['llama3.2:latest', 'codellama:13b-instruct', 'codellama:7b-instruct', 'codellama:7b-code']
    },
    openai: {
        name: 'OpenAI',
        apiKey: true,
        endpoint: 'https://api.openai.com/v1/chat/completions',
        models: [AI.OPENAI_MODEL, 'gpt-4']
    },
    claude: {
        name: 'Anthropic Claude',
        apiKey: true,
        endpoint: 'https://api.anthropic.com/v1/messages',
        models: [
            { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (Recommended)' },
            { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5 (Fast & Cheap)' },
            { id: 'claude-opus-4-5', name: 'Claude Opus 4.5 (Most Capable)' },
            { id: 'claude-sonnet-4-0', name: 'Claude Sonnet 4 (Legacy)' }
        ]
    },
    gemini: {
        name: 'Google Gemini',
        apiKey: true,
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
        models: [
            { id: AI.GEMINI_MODEL, name: 'Gemini 2.5 Flash (Recommended)' },
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro (Most Capable)' },
            { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite (Fast & Cheap)' },
            { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash (Preview - Latest)' },
            { id: 'gemini-3-pro-preview', name: 'Gemini 3 Pro (Preview - Most Advanced)' }
        ]
    }
};

const keyErrorMessages = (name) => ({
    401: `Invalid ${name} API key. Please check your credentials.`,
    402: `${name} billing issue. Please check your account balance.`,
    403: `${name} API access forbidden. Please check your API key permissions.`,
    429: `${name} rate limit exceeded. Please try again later.`
});

/**
 * Build the Error for a failed request to one of the server's AI routes
 * @param {Response} response - Failed response
 * @param {string} name - Provider name for the message
 * @param {Object} messages - Messages by status; other statuses show the server's error
 * @returns {Promise<Error>} Error with the response's `status`
 */
async function requestError(response, name, messages) {
    const body = await response.json().catch(() => ({}));
    const message = messages[response.status] || `${name} error (${response.status}): ${body.error || response.statusText}`;
    return Object.assign(new Error(message), { status: response.status });
}

export class AIProviderService {
    constructor() {
        this.providers = PROVIDERS;
        this.isChangingProvider = false;
    }

    /**
     * Get provider configuration
     * @param {string} provider - Provider name
     * @returns {Object|null} Provider config or null
     */
    getProviderConfig(provider) {
        return this.providers[provider] || null;
    }

    /**
     * Get all available providers
     * @returns {Object} All provider configurations
     */
    getAllProviders() {
        return this.providers;
    }

    /**
     * Get display name for a provider
     * @param {string} provider - Provider key
     * @returns {string} Display name
     */
    getProviderName(provider) {
        return this.providers[provider]?.name || provider;
    }

    /**
     * Get fallback model list for a provider
     * @param {string} provider - Provider key
     * @returns {Array} Fallback models array
     */
    getProviderFallbackModels(provider) {
        return this.providers[provider]?.models || [];
    }

    /**
     * Check if provider requires an API key
     * @param {string} provider - Provider name
     * @returns {boolean} True if API key required
     */
    requiresApiKey(provider) {
        return this.providers[provider]?.apiKey ?? false;
    }

    /**
     * Get API key for a provider
     * @param {string} provider - Provider name
     * @returns {Promise<string|null>} API key or null
     */
    async getApiKey(provider) {
        return await secureStorage.getSecureItem(`api_key_${provider}`);
    }

    /**
     * Build a system prompt for AI quiz generation based on content flags.
     * Client-side mirror of the server helper (needed for OpenAI direct calls).
     * @param {Object|null} contentFlags - { needsLatex, needsCodeBlocks, language }
     * @returns {string} System prompt
     */
    buildSystemPrompt(contentFlags) {
        const parts = ['You are a quiz question generator.'];

        parts.push('OUTPUT FORMAT: Always output valid JSON arrays starting with [ and ending with ].');

        const includeAll = !contentFlags;
        const needsLatex = includeAll || contentFlags?.needsLatex;
        const needsCode = includeAll || contentFlags?.needsCodeBlocks;

        if (needsLatex) {
            parts.push('MATHEMATICAL EXPRESSIONS: For ALL mathematical expressions, equations, formulas, or symbols, you MUST use LaTeX syntax wrapped in $ or $$ delimiters. Examples: inline math like $E = mc^2$ or $\\frac{x+1}{2}$, display math like $$\\int_0^\\infty e^{-x} dx = 1$$. NEVER output math as plain text.');
        }

        if (needsCode) {
            const langHint = contentFlags?.language ? ` Primary language: ${contentFlags.language}.` : '';
            parts.push(`CODE SNIPPETS: For ALL code snippets, you MUST use markdown code blocks with language specification. Format: \`\`\`language\\ncode here\\n\`\`\`. Use inline code \`like this\` for variable names, function names, and keywords. NEVER output code as plain text.${langHint}`);
        }

        return parts.join('\n\n');
    }

    /**
     * Generate content using the specified provider
     * @param {string} provider - Provider name
     * @param {string} prompt - The prompt to send
     * @param {Object} options - Generation options
     * @returns {Promise<string>} Raw response text
     */
    async generateWithProvider(provider, prompt, options = {}) {
        switch (provider) {
            case 'ollama':
                return await this.generateWithOllama(prompt, options);
            case 'openai':
                return await this.generateWithOpenAI(prompt, options);
            case 'claude':
                return await this.generateWithClaude(prompt, options);
            case 'gemini':
                return await this.generateWithGemini(prompt, options);
            default:
                throw new Error(`Unknown provider: ${provider}`);
        }
    }

    /**
     * Generate with Ollama (local)
     * @param {string} prompt - The prompt
     * @param {Object} options - Options
     * @returns {Promise<string>} Response text
     */
    async generateWithOllama(prompt, options = {}) {
        const model = getItem('ollama_selected_model') || AI.OLLAMA_DEFAULT_MODEL;
        const randomSeed = Math.floor(Math.random() * 10000);

        // Enhanced prompt specifically for Ollama
        const enhancedPrompt = buildOllamaEnhancedPrompt(prompt);

        const response = await fetch(APIHelper.getApiUrl('api/ollama/generate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: model,
                prompt: enhancedPrompt,
                stream: false,
                options: {
                    temperature: AI.DEFAULT_TEMPERATURE,
                    seed: randomSeed,
                    num_predict: 32768,
                    num_ctx: 32768
                }
            })
        });

        if (!response.ok) {
            throw await requestError(response, 'Ollama', {
                404: 'Ollama server not running. Please start Ollama and try again.'
            });
        }

        const data = await response.json();

        if (data.done_reason === 'length') {
            logger.warn('Ollama response truncated (hit num_predict limit). eval_count:', data.eval_count);
        }
        if (data.response && data.response.includes('<think>')) {
            logger.warn('Ollama model used thinking despite /no_think — thinking tokens consumed output budget');
        }

        return data.response;
    }

    /**
     * Generate with OpenAI
     * @param {string} prompt - The prompt
     * @param {Object} options - Options
     * @returns {Promise<string>} Response text
     */
    async generateWithOpenAI(prompt, options = {}) {
        const apiKey = await secureStorage.getSecureItem('api_key_openai');

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model: options.model || AI.OPENAI_MODEL,
                messages: [
                    {
                        role: 'system',
                        content: this.buildSystemPrompt(options.contentFlags || null)
                    },
                    {
                        role: 'user',
                        content: prompt
                    }
                ],
                temperature: options.temperature || AI.DEFAULT_TEMPERATURE
            })
        });

        if (!response.ok) {
            throw await requestError(response, 'OpenAI', keyErrorMessages('OpenAI'));
        }

        const data = await response.json();
        return data.choices[0].message.content;
    }

    /**
     * Generate with Claude (via server proxy)
     * @param {string} prompt - The prompt
     * @param {Object} options - Options including model and numQuestions
     * @returns {Promise<string>} Response text
     */
    async generateWithClaude(prompt, options = {}) {
        logger.debug('generateWithClaude called');

        const apiKey = await secureStorage.getSecureItem('api_key_claude');
        logger.debug('Claude API key retrieved:', !!apiKey);

        // Get selected Claude model
        const selectedModel = options.model || 'claude-sonnet-4-5';
        logger.debug('Selected Claude model:', selectedModel);

        const response = await fetch(APIHelper.getApiUrl('api/claude/generate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                prompt: prompt,
                apiKey: apiKey,
                numQuestions: options.numQuestions || 5,
                model: selectedModel,
                contentFlags: options.contentFlags || null
            })
        });

        logger.debug('Claude API response status:', response.status);

        if (!response.ok) {
            throw await requestError(response, 'Claude', keyErrorMessages('Claude'));
        }

        const data = await response.json();
        logger.debug('Claude API success, parsing response');

        // Claude API returns content in data.content[0].text format
        let content = '';
        if (data.content && Array.isArray(data.content) && data.content.length > 0) {
            content = data.content[0].text || data.content[0].content || '';
        } else if (data.content) {
            content = data.content;
        } else {
            throw new Error('Invalid Claude API response structure');
        }

        // Prepend '[' because we use prefill technique on the server
        if (!content.trim().startsWith('[')) {
            content = '[' + content;
            logger.debug('Prepended [ to Claude response (prefill technique)');
        }

        return content;
    }

    /**
     * Generate with Gemini
     * @param {string} prompt - The prompt
     * @param {Object} options - Options
     * @returns {Promise<string>} Response text
     */
    async generateWithGemini(prompt, options = {}) {
        const apiKey = await secureStorage.getSecureItem('api_key_gemini');
        const selectedModel = options.model || AI.GEMINI_MODEL || 'gemini-2.5-flash';

        logger.debug('Gemini API call starting');

        const response = await fetch(APIHelper.getApiUrl('api/gemini/generate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                prompt: prompt,
                apiKey: apiKey,
                numQuestions: options.numQuestions || 5,
                model: selectedModel,
                contentFlags: options.contentFlags || null
            })
        });

        if (!response.ok) {
            throw await requestError(response, 'Gemini', keyErrorMessages('Gemini'));
        }

        const data = await response.json();
        logger.debug('Gemini API response received');

        // Parse Gemini response format
        if (!data.candidates || !data.candidates[0] || !data.candidates[0].content) {
            throw new Error('Invalid Gemini API response structure');
        }

        // For thinking models (Gemini 2.5+, 3.x), the response may contain
        // multiple parts: thought parts (with thought:true) and the actual output.
        // We need the last non-thought part, not parts[0] which is the thinking.
        const parts = data.candidates[0].content.parts;
        let content = null;
        for (let i = parts.length - 1; i >= 0; i--) {
            if (!parts[i].thought && parts[i].text) {
                content = parts[i].text;
                break;
            }
        }
        // Fallback to parts[0] if no non-thought part found
        if (!content) {
            content = parts[0]?.text;
        }

        if (!content) {
            throw new Error('No content received from Gemini API');
        }

        // Check for truncation via finishReason relayed by server.
        // Don't throw: return the truncated content and let parseAIResponse
        // salvage the complete objects.
        const finishReason = data._finishReason || data.candidates[0].finishReason;
        if (finishReason === 'MAX_TOKENS') {
            logger.warn('Gemini response truncated (MAX_TOKENS) — parser will salvage complete questions');
        }

        return content;
    }

    /**
     * Load available Ollama models
     * @returns {Promise<string[]>} Array of model names
     */
    async loadOllamaModels() {
        return await errorHandler.safeNetworkOperation(async () => {
            const response = await fetch(APIHelper.getApiUrl('api/ollama/models'));

            if (!response.ok) {
                if (response.status === 404 || response.status === 0) {
                    logger.warn('Ollama server not running or not accessible');
                    return [];
                }
                throw new Error(`Failed to load Ollama models: ${response.status}`);
            }

            const data = await response.json();
            const models = data.models || [];

            logger.debug('Loaded Ollama models:', models.map(m => m.name));
            return models.map(m => m.name);

        }, {
            context: 'load-ollama-models',
            userMessage: null, // Silent failure
            retryable: false
        }) || [];
    }

    /**
     * Check if Ollama server is running
     * @returns {Promise<boolean>} True if running
     */
    async isOllamaRunning() {
        try {
            const response = await fetch(APIHelper.getApiUrl('api/ollama/health'), {
                signal: AbortSignal.timeout(3000)
            });
            if (!response.ok) return false;
            const data = await response.json();
            return data.running === true;
        } catch {
            return false;
        }
    }
}

// Export singleton instance
export const aiProviderService = new AIProviderService();
