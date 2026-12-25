# Gotchas & Known Pitfalls

Hard-won lessons from debugging Quizix Pro. Consult this when working on the related area.

---

## General

1. **Check imports/exports** before deleting functions — search entire codebase.
2. **Never clear innerHTML** of containers with required child elements.

## Mobile

3. *(Retired.)* The mobile question carousel that needed a 150ms delay before cloning was deleted in July 2026 (commit `7719efb`). The number is kept so references to #5, #12, #13 and #19 stay valid.
4. **Theme CSS overrides** — mobile rules must match `:not([data-theme="light"])` specificity.
5. **Test at 150%+ zoom** — buttons and layouts must work.

## Socket.IO

6. **Socket.IO events** — check both client AND server handlers when modifying.
7. **Socket events must have client handlers for ALL server emits** — verify that every `io.emit('event-name')` on the server has a matching `socket.on('event-name')` on the client. Missing handlers leave users stuck (e.g., `game-ended` vs `game-end` are different events).

## Translations

8. **Translation keys** — validate across all 9 languages (EN, ES, FR, DE, IT, PT, PL, JA, ZH).

## Question Types

9. **Adding question types** touches many files: the registry, the backend service, the save schema and several per-type `switch`/`if` branches. See `docs/ADD-QUESTION-TYPE.md`.
10. **Question templates exist in TWO places** — `index.html` (initial) and `question-utils.js` (programmatic). Both must stay synchronized. If UI changes on quiz load, check the JS template for differences (see `public/css/CLAUDE.md` for details).

## Game Lifecycle

11. **PlayerInteractionManager.setupEventListeners()** MUST be called in GameManager constructor — without this, players cannot click answer buttons.
12. **Screen transitions don't clear DOM content** — `UIManager.showScreen()` only toggles CSS `.active` classes. It does NOT clear innerHTML of any elements. Stale content from a previous game persists unless explicitly cleared. Always call `gameManager.clearGameDisplayContent()` or `resetGameState()` before showing a game screen after a previous game.
13. **Navigating away from game screens MUST use `resetAndReturnToMenu()`** — never call `uiManager.showScreen('main-menu')` directly from a game context. Direct calls skip `resetGameState()`, leaving socket connections active, game state dirty, and DOM content stale.

## DOM & Events

14. **Click handlers on buttons with child elements** — use `event.target.closest('.class')` not `event.target.classList.contains('.class')` (clicks on child spans won't match the parent class).
15. **Inline `style="display: none"` in HTML cannot be toggled with `classList`** — if an element uses `style="display: none"` in the HTML, you must use `element.style.display = ''` to show it. `classList.remove('hidden')` won't work because inline styles have higher specificity. Prefer using the `hidden` CSS class consistently.

## Deployment

16. **Service Worker Cache** — `CACHE_VERSION` in `public/sw.js` no longer needs a manual bump. The server replaces the `__CACHE_VERSION__` placeholder with a per-start `ASSET_VERSION` on every `/sw.js` request, and `npm run build` (`scripts/cache-bust.js`) refreshes the `BUILD_STAMP` fallback used when `sw.js` is served statically. Restart the server after deploying JS changes so clients pick up the new version.

17. **Visual gate can't see subtle theme drift** — pixelmatch's per-pixel threshold tolerates full-field tint shifts (measured: the old-beige → grey reskin was ~0.025 normalized luma, invisible to any flake-free threshold). A green `npm run test:visual` does NOT prove baselines are current. After any reskin or design-token change, regenerate baselines wholesale: `rm -rf` both `tests/e2e/*-snapshots` dirs, run once with `PW_PORT=3210` to write, run again to verify, then eyeball the new PNGs.

## AI Integration

18. **Gemini thinking models return multiple `parts`** — Gemini 2.5+/3.x responses have `parts[0]` as the thinking/reasoning text (with `thought: true`) and the actual output in a later part. Always iterate parts in reverse to find the last non-thought part. Never hardcode `parts[0]`. Claude does the same: `content[0]` can be a `thinking` block, so take the block that has `text`. Also: Gemini 3 uses `thinkingLevel` (string), Gemini 2.5 uses `thinkingBudget` (int) — they cannot be mixed.

18b. **Request parameters expire with the models** — Claude models from 4.6 on answer 400 to a prefilled assistant turn, OpenAI reasoning models can refuse `max_tokens` and `temperature`, and local models ignore `/no_think` in the prompt (Ollama's `think: false` works). When a model is replaced, check the provider's docs for the request too, not only the id. The model lists are in `public/js/ai/ai-provider-service.js`; `DEFAULT_MODELS` in `routes/ai-generation.js` has to match their first entries.

## Mobile Gating

19. **Phones are join-and-play only — gate with `isPhone()`, never `isMobile()`** — `isMobile()` (`innerWidth <= 768`) is for LAYOUT only; the gate is `isPhone()` (`pointer: coarse` + `max-width: 768px`), mirrored byte-identically by the single media query in `public/css/mobile-gate.css`. A width-only gate strips the editor from a mouse-driven desktop at 200% zoom or in a half-snapped window (see #5). Only `host-screen` is gated in `showScreen()` — `game-lobby` and `host-game-screen` arrive by server push, and gating those ejects a live host mid-game (see #12/#13). This is UX gating, **not security**: most server routes accept anonymous requests and "Request desktop site" bypasses it by design. Also: `fullPage: true` screenshots destroy touch emulation in Playwright, so a mobile visual test using it silently photographs the *ungated* desktop UI. Full detail and the un-gating checklist: `docs/MOBILE_JOIN_ONLY.md`.
