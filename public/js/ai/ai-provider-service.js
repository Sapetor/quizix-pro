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
import { translationManager } from '../utils/translation-manager.js';
import { buildOllamaEnhancedPrompt } from './prompts.js';

/**
 * Provider configurations with their models. The first model is the default.
 * `price`: US dollars per million input and output tokens.
 */
const PROVIDERS = {
    ollama: {
        name: 'Ollama (Local)',
        apiKey: false,
        models: ['llama3.2:latest', 'codellama:13b-instruct', 'codellama:7b-instruct', 'codellama:7b-code']
    },
    openai: {
        name: 'OpenAI',
        apiKey: true,
        models: [
            { id: 'gpt-6-luna', name: 'GPT-6 Luna', label: 'ai_model_recommended', price: [0.10, 0.50] },
            { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', price: [1, 5] }
        ]
    },
    claude: {
        name: 'Anthropic Claude',
        apiKey: true,
        models: [
            { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', label: 'ai_model_recommended', price: [0.10, 0.50] },
            { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', price: [2, 10] },
            { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', label: 'ai_model_most_capable', price: [4, 20] }
        ]
    },
    gemini: {
        name: 'Google Gemini',
        apiKey: true,
        models: [
            { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', label: 'ai_model_recommended', price: [0.30, 2.50] },
            { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', price: [1.50, 7.50] }
        ]
    }
};

/** Most tokens an Ollama reply may take */
const OLLAMA_MAX_OUTPUT = 8192;

const t = (key, params) => translationManager.getTranslationSync(key, params);

const keyErrorMessages = (name) => ({
    401: t('ai_key_invalid', [name]),
    402: t('ai_billing', [name]),
    403: t('ai_forbidden', [name]),
    429: t('ai_rate_limited', [name])
});

/**
 * Build the Error for a failed request to one of the server's AI routes
 * @param {Response} response - Failed response
 * @param {string} name - Provider name for the message
 * @param {Object} messages - Messages by status; other statuses show the server's error
 * @returns {Promise<Error>} Error with the response's `status`, the server's `messageKey`, and `noKey`
 *          when the server has no key for this user
 */
async function requestError(response, name, messages) {
    const body = await response.json().catch(() => ({}));
    // The server itself asks for a key or a sign-in; the provider was not reached
    const noKey = ['error_api_key_required', 'error_auth_required'].includes(body.messageKey);
    const translated = t(body.messageKey);
    const serverText = translated === (body.messageKey || '') ? body.error || response.statusText : translated;
    const message = noKey
        ? serverText
        : messages[response.status] || `${t('ai_provider_error_title', [name])} (${response.status}): ${serverText}`;
    return Object.assign(new Error(message), { status: response.status, messageKey: body.messageKey, noKey });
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
     * Get a cloud provider's models as menu entries in the current language
     * @param {string} provider - Provider key
     * @returns {Array<{id: string, name: string}>} Models
     */
    getModelChoices(provider) {
        return this.providers[provider].models.map(({ id, name, label }) => (
            { id, name: label ? `${name} (${t(label)})` : name }
        ));
    }

    /**
     * Get the model a cloud provider uses when none is chosen
     * @param {string} provider - Provider key
     * @returns {string} Model id
     */
    getDefaultModel(provider) {
        return this.providers[provider].models[0].id;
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
     * @param {Object} [options.format] - JSON schema the reply has to follow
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
                think: false, // thinking can take longer than the server waits
                format: options.format,
                options: {
                    temperature: AI.DEFAULT_TEMPERATURE,
                    seed: randomSeed,
                    num_predict: OLLAMA_MAX_OUTPUT,
                    // A larger context takes graphics memory from the model.
                    // Two characters per token leaves room for formulas and accents.
                    num_ctx: enhancedPrompt.length / 2 + OLLAMA_MAX_OUTPUT > 16384 ? 32768 : 16384
                }
            })
        });

        if (!response.ok) {
            throw await requestError(response, 'Ollama', {
                404: t('ai_ollama_no_model', [model])
            });
        }

        const data = await response.json();

        if (data.done_reason === 'length') {
            logger.warn('Ollama response truncated (hit num_predict limit). eval_count:', data.eval_count);
        }

        if (!data.response) {
            throw new Error(t('ai_empty_reply', ['Ollama']));
        }
        return data.response;
    }

    /**
     * Generate with OpenAI (via server proxy)
     * @param {string} prompt - The prompt
     * @param {Object} options - Options
     * @returns {Promise<string>} Response text
     */
    async generateWithOpenAI(prompt, options = {}) {
        const apiKey = await secureStorage.getSecureItem('api_key_openai');

        const response = await fetch(APIHelper.getApiUrl('api/openai/generate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                prompt: prompt,
                apiKey: apiKey || undefined,
                model: options.model || this.getDefaultModel('openai'),
                contentFlags: options.contentFlags || null
            })
        });

        if (!response.ok) {
            throw await requestError(response, 'OpenAI', keyErrorMessages('OpenAI'));
        }

        const data = await response.json();
        const content = data.choices?.[0]?.message?.content;
        if (!content) {
            throw new Error(t('ai_empty_reply', ['OpenAI']));
        }
        return content;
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
        const selectedModel = options.model || this.getDefaultModel('claude');
        logger.debug('Selected Claude model:', selectedModel);

        const response = await fetch(APIHelper.getApiUrl('api/claude/generate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                prompt: prompt,
                apiKey: apiKey || undefined, // left out: the server decides about its own key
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

        if (data.stop_reason === 'refusal') {
            throw new Error(t('ai_declined', ['Claude']));
        }

        // The text comes after a thinking block
        const content = data.content?.find(block => block.text)?.text;
        if (!content) {
            throw new Error(t('ai_empty_reply', ['Claude']));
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
        const selectedModel = options.model || this.getDefaultModel('gemini');

        logger.debug('Gemini API call starting');

        const response = await fetch(APIHelper.getApiUrl('api/gemini/generate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                prompt: prompt,
                apiKey: apiKey || undefined,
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
            throw new Error(t('ai_empty_reply', ['Gemini']));
        }

        // For thinking models (Gemini 2.5+, 3.x), the response may contain
        // multiple parts: thought parts (with thought:true) and the actual output.
        // We need the last non-thought part, not parts[0] which is the thinking.
        const parts = data.candidates[0].content.parts || []; // none when thinking used up the output limit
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
            throw new Error(t('ai_empty_reply', ['Gemini']));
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
