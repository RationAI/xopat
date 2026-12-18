import {_t} from "../shared/i18n";
import type {ChatService} from "../chatService";
import type {ChatModule} from "../chat";
import {isAuthError} from "../shared/errors";
import {ChatSessionPicker} from "./ChatSessionPicker";
import {ChatAttachmentBar} from "./ChatAttachmentBar";
import {ChatVoiceController} from "./ChatVoiceController";
import {ChatMessageList} from "./ChatMessageList";
import {ChatBusy} from "./ChatBusy";
import {
    bracketCensus, describeCensusDamage, hasCompleteScriptFence, numberedExcerpt,
    type BracketCensus,
} from "../shared/script-text";

const { BaseComponent, Button, PhIcon, Checkbox } = (globalThis as any).UI;
const { div, span, select, option, textarea, fieldset, legend, label, input, a, progress } = (globalThis as any).van.tags;

type ChatPanelOptions = {
    id?: string;
    chatModule: ChatModule;
    chatService: ChatService;
    defaultProviderId?: string | null;
    defaultPersonalityId?: string | null;
    markdownEnabled?: boolean;
    sanitizeConfig?: any;
    maxScriptSteps?: number;
    maxScriptStepExtensions?: number;
    scriptStepExtensionSize?: number;
    minSuccessfulProgressStepsBeforeExtension?: number;
};

/**
 * How a turn ended — declared globally as `ChatTurnOutcome` (types/shared.d.ts) so
 * event consumers can name it. Kept as a local alias for the existing call sites.
 */
type AssistantTurnOutcome = ChatTurnOutcome;

/**
 * Phases the user did not directly ask for. They still light the progress bar, but they never
 * overwrite a status message already on screen (see _renderBusy).
 */
const BACKGROUND_BUSY_KINDS: Set<ChatBusyKind> = new Set(["sessions", "models", "provider", "boot"]);

/** How long a Stop may sit unacknowledged before the bubble admits the step is still finishing. */
const STOP_ESCALATION_MS = 5000;
/**
 * How long an appended utterance suppresses a byte-identical repeat of itself.
 *
 * Whisper is given the rolling context tail as a bias prompt and re-emits it
 * verbatim on near-silence, so a single dictated sentence can arrive many times in
 * a row; observed in real sessions up to nine copies of one sentence, each of which
 * the extractor then read as fresh evidence. Only an EXACT repeat of the message
 * immediately before it is suppressed, and only inside this window — a pathologist
 * genuinely repeating a phrase minutes later is real speech.
 */
const DUPLICATE_UTTERANCE_MS = 15000;

/**
 * A repeat this long is suppressed for much longer, because the 15 s above is
 * calibrated for how fast an echo arrives, not for how long a sentence takes to say.
 * A whole re-dictated closing paragraph landed ~30 s after the first one and was
 * recorded twice; nobody re-utters this many words verbatim by accident.
 */
const LONG_UTTERANCE_WORDS = 25;
const LONG_DUPLICATE_UTTERANCE_MS = 120000;

/**
 * Below this, a repeat is NOT suppressed at all.
 *
 * A recognizer locked onto its own biasing prompt emits the same two or three words
 * for minutes ("I'm not the", ten segments running). Hiding some of those here made
 * the lock read as ordinary sparse dictation instead of the fault it was, and cost a
 * diagnostic round. The recognizer owns that failure now (speech-to-text
 * `repetitionLock.ts`); anything that still reaches this point should be visible.
 */
const MIN_DUPLICATE_WORDS = 4;

/**
 * Keys that mean "I am working inside this text", not "I am dictating into it".
 * Pressing one while hands-free is armed pauses capture (see _noteUserEditedDraft):
 * appended speech rewrites the box and drags the caret away mid-correction.
 */
const CARET_EDIT_KEYS: Set<string> = new Set([
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Backspace", "Delete",
]);

/**
 * Friendly progress wording per scripting namespace. Keys only — resolve with $.t at call time,
 * never at module load. Namespaces absent here (plugin-provided ones) fall back to a generic
 * phrase built from the namespace's registered title.
 */
const PROGRESS_KEY_BY_NAMESPACE: Record<string, string> = {
    application: 'progressApplication',
    viewer: 'progressViewer',
    visualization: 'progressVisualization',
    patient: 'progressPatient',
    annotationsRead: 'progressAnnotationsRead',
    annotationsWrite: 'progressAnnotationsWrite',
    measurements: 'progressMeasurements',
    pathology: 'progressPathology',
    recorder: 'progressRecorder',
    questionnaire: 'progressQuestionnaire',
};

type ScriptConsentEntry = {
    title: string;
    granted: boolean;
    description?: string;
    sensitive?: boolean;
};

/**
 * What the panel is doing right now, as one word the status row can draw.
 *
 * The status text alone was not enough: a user could not tell "armed and listening"
 * from "armed but waiting on me" from "thinking" without reading a sentence that had
 * often already been overwritten by a background phase. The dot carries the mode, the
 * text carries the detail.
 */
type ChatStatusState =
    | "idle"        // not ready / nothing running
    | "ready"       // ready to send
    | "listening"   // the microphone is capturing
    | "processing"  // a captured segment is being transcribed
    | "thinking"    // an assistant turn is running
    | "held"        // captured speech waits in the composer for send/discard
    | "paused"      // hands-free armed, mic released because the user is editing
    | "error";      // last voice/turn action failed

/** Dot glyph + colour + animation per status state. Icon names are Phosphor (ph-*). */
const STATUS_STATE_VISUALS: Record<ChatStatusState, { icon: string; color: string; anim: string; labelKey: string }> = {
    idle:       { icon: "ph-circle",          color: "text-base-content/40", anim: "",               labelKey: "statusIdle" },
    ready:      { icon: "ph-circle",          color: "text-success",         anim: "",               labelKey: "statusReady" },
    listening:  { icon: "ph-microphone",      color: "text-error",           anim: "animate-pulse",  labelKey: "statusListening" },
    processing: { icon: "ph-circle-notch",    color: "text-primary",         anim: "animate-spin",   labelKey: "statusProcessing" },
    thinking:   { icon: "ph-circle-notch",    color: "text-primary",         anim: "animate-spin",   labelKey: "statusThinking" },
    held:       { icon: "ph-pause-circle",    color: "text-warning",         anim: "",               labelKey: "statusHeld" },
    paused:     { icon: "ph-pencil-simple",   color: "text-warning",         anim: "",               labelKey: "statusPaused" },
    error:      { icon: "ph-warning-circle",  color: "text-error",           anim: "",               labelKey: "statusError" },
};

/** Payload for the persistent notice band — see ChatPanel.setPanelNotice. */
export type ChatPanelNotice = {
    text: string;
    actionText?: string;
    onAction?: () => void;
};

export class ChatPanel extends BaseComponent {
    /** Monotonic id source for `region-capture` announcements of viewport screenshots. */
    private static _screenshotSeq = 0;
    MAX_SCRIPT_STEPS: number;
    MAX_SCRIPT_STEP_EXTENSIONS: number;
    SCRIPT_STEP_EXTENSION_SIZE: number;
    MIN_SUCCESSFUL_PROGRESS_STEPS_BEFORE_EXTENSION: number;

    chat: ChatModule;
    chatService: ChatService;

    _providerId: string | null;
    _personalityId: string | null;
    _modelId: string | null;
    _models: ChatProviderModelInfo[];
    _messages: ChatMessage[];
    _sessions: ChatSession[];
    _consentConfigured: boolean;
    /** Provider ids already reported as "login required but context unclaimed". */
    _loginUnavailableWarned: Set<string>;

    _root: HTMLElement | null;
    _inputEl: HTMLTextAreaElement | null;
    _inputOverlayEl: HTMLElement | null;
    _voiceOverlayEl: HTMLElement | null;
    _voiceLabelEl: HTMLElement | null;
    _voiceMeterEl: HTMLElement | null;
    _voiceIcon: any;
    // Last voice-UI state, so repeated per-frame "listening" ticks skip the
    // redundant overlay/icon/label DOM writes and only update the level meter.
    _lastVoiceState: "listening" | "processing" | "held" | "idle" | "paused" | null;
    /** Last `voice-ui` emission, so observers only hear changes (never the level ticks). */
    _lastVoiceUiState: "listening" | "processing" | "held" | "idle" | "paused" | null = null;
    _lastVoiceSpeaking = false;
    _voiceBars: HTMLElement[];
    _voiceLevels: number[];
    /** "Drop the held speech" action, shown only while a voice draft waits in the composer. */
    _voiceHeldDiscardEl: HTMLElement | null;
    _sendBtnEl: any;
    _sendBtnLabelEl: HTMLElement | null;
    _statusEl: HTMLElement | null;
    /** Status text + its indicators, re-parented between the composer row and the list-mode bar. */
    _statusGroupEl: HTMLElement | null = null;
    /** Status host inside the composer (right under the input) — the normal home. */
    _statusRowEl: HTMLElement | null = null;
    /** Status host at the panel bottom, used only while the composer is hidden (list mode). */
    _statusFallbackEl: HTMLElement | null = null;
    /** State dot left of the status text: idle/ready/listening/processing/thinking/held/paused/error. */
    _statusDotIcon: any = null;
    _statusDotEl: HTMLElement | null = null;
    /** "Hands-free on / paused" badge — the auto-submit mode must never be a guess. */
    _autoBadgeEl: HTMLElement | null = null;
    _statusState: ChatStatusState = "idle";
    /** The whole session bar control: current title + caret, opens the sessions list. */
    _sessionSwitcherEl: HTMLElement | null;
    _sessionTitleEl: HTMLElement | null;
    _sessionMenuBtnEl: HTMLElement | null;
    _sessionsNewBtnEl: any;
    _sessionSearchEl: HTMLInputElement | null;
    _sessionCountEl: HTMLElement | null;
    /** Held so list mode can hide it — a session list must not look like a chat surface. */
    _composerEl: HTMLElement | null;
    _loginBtn: any;
    _authUnsub?: (() => void) | undefined;
    _busyUnsub?: (() => void) | undefined;
    _settingsModal: any;
    _settingsContentEl: HTMLElement | null;
    _providerSelectEl: HTMLSelectElement | null;
    _personalitySelectEl: HTMLSelectElement | null;
    _displayModeSelectEl: HTMLSelectElement | null;
    _modelSelectEl: HTMLSelectElement | null;
    _chatViewEl: HTMLElement | null;
    _sessionsViewEl: HTMLElement | null;

    _displayMode: "all" | "user-friendly";
    _viewMode: "chat" | "sessions";

    _sessionPicker: ChatSessionPicker | null;
    _attachmentBar: ChatAttachmentBar | null;
    _voiceController: ChatVoiceController | null;
    _messageList: ChatMessageList | null;

    _sanitizeConfig: any;
    _stopRequested: boolean;
    _turnAbortController: AbortController | null;

    /**
     * Every phase that makes the user wait registers here, and all the indicators derive from it
     * (see ChatBusy). Nothing in this panel should await a slow call without holding an entry.
     */
    _busy: ChatBusy;
    _busyBarEl: HTMLElement | null = null;
    /** Persistent, actionable notice bands, keyed by producer (see setPanelNotice). */
    _noticeEl: HTMLElement | null = null;
    _panelNotices: Map<string, ChatPanelNotice> = new Map();
    /** Top entry the status line was last rendered from — see the clobbering rule in _renderBusy. */
    _busyTopKey: string | null = null;
    /** Busy entries opened for a caller outside the panel (see setExternalBusy). */
    _externalBusy: Map<string, number> = new Map();
    _bootBusyToken: number | null = null;
    _stopEscalationHandle: any = null;
    /** Someone wrote a specific status since the last derived one — do not talk over it. */
    _statusDirty = false;

    // Transcript-only mode: voice submits append to the transcript without
    // running an assistant turn (dictation/reporting flows own the LLM work).
    _transcriptOnly = false;
    // In transcript-only mode, suppress RENDERING of the raw transcript echoes
    // (they are still recorded/persisted/extracted) so the chat shows only the
    // consumer's own summary bubbles. Set via setTranscriptOnly(on, {hideEcho}).
    _hideTranscriptEcho = false;
    // Consumer-supplied vocabulary appended to the transcription bias prompt — e.g.
    // terms a report plugin has learned are mis-heard here. See setVoicePromptTerms.
    _voicePromptTerms: string[] = [];
    /** The dictation's language once pinned (`voice-language`); "" until then. Gates the English glossary. */
    _voiceSessionLanguage = '';
    /** The one consumer allowed to receive raw window audio. See setDictationAudioTap. */
    _dictationAudioTap: ((window: { index: number; blob: Blob; fromSegment: number; toSegment: number; final: boolean }) => void) | null = null;
    // Appended-but-not-yet-persisted transcript messages, re-applied over a
    // session hydration so a refresh can never wipe them (see _loadSession).
    _unpersistedAppends: Array<{ sessionId: string | null; message: ChatMessage }> = [];
    /** The last utterance appended, for duplicate suppression (see DUPLICATE_UTTERANCE_MS). */
    _lastAppend: { text: string; at: number; sessionId: string | null; message: ChatMessage } | null = null;

    // Streamed-reply state for the CURRENT model step (see _onStreamDelta).
    _streamStepActive = false;
    _streamPreviewBuffer = "";
    _streamPreviewTickPending = false;
    _fenceExitTriggered = false;

    /**
     * One-shot: suppress the native script tool for the NEXT model step only, after the model's
     * code arrived damaged or it could not vary its output. Cleared as soon as it is sent — an
     * escalation is a reaction to one turn, never a learned capability verdict.
     */
    _forceFenceTransport = false;

    /**
     * Confirmed transport corruptions in this conversation. The first one is a glitch and gets the
     * one-shot escalation above; a second is evidence about the connection, and latches.
     */
    _transportCorruptionCount = 0;
    /** Latched by the second corruption: every further step of this session uses the fence. */
    _transportFenceLatched = false;
    /** Census phrase sent once to the server so the latch survives a reload as session metadata. */
    _pendingTransportDamage: string | null = null;

    // Sessions load behind the scripting baseline, long after the panel renders and unlocks its
    // input. `_sessionsReady` is the promise a send waits on (the "sessions" busy kind carries the
    // user-visible half), and `_sessionLoadEpoch` invalidates a hydration whose target is no
    // longer the intended one.
    _sessionsReady: Promise<void> | null = null;
    _sessionLoadEpoch = 0;

    _scriptConsentCheckboxes: Map<string, HTMLInputElement>;
    _scriptConsentGrantAllEl: HTMLInputElement | null;
    _scriptConsentModeRadios: Map<string, HTMLInputElement> = new Map();
    _scriptConsentListEl: HTMLElement | null = null;
    _consentPillEl: HTMLElement | null = null;

    declare options: ChatPanelOptions;
    declare classMap: Record<string, string>;

    constructor(options: ChatPanelOptions = void 0 as any) {
        super(options);
        options = this.options;

        this.chat = options.chatModule;
        this.chatService = options.chatService;

        if (!this.chatService) {
            console.warn("ChatPanel: UI.Services.Chat not available; provide chatService option.");
        }

        this._providerId = options.defaultProviderId || null;
        this._personalityId = options.defaultPersonalityId || null;
        this._modelId = null;
        this._models = [];
        this._messages = [];
        this._sessions = [];
        this._consentConfigured = false;
        this._loginUnavailableWarned = new Set();

        this._displayMode = "user-friendly";
        this._viewMode = "chat";

        this._scriptConsentCheckboxes = new Map();
        this._scriptConsentGrantAllEl = null;

        this._root = null;
        this._inputEl = null;
        this._inputOverlayEl = null;
        this._voiceOverlayEl = null;
        this._voiceLabelEl = null;
        this._voiceMeterEl = null;
        this._lastVoiceState = null;
        this._voiceIcon = null;
        this._voiceBars = [];
        this._voiceLevels = [];
        this._voiceHeldDiscardEl = null;
        this._sendBtnEl = null;
        this._sendBtnLabelEl = null;
        this._statusEl = null;
        this._sessionSwitcherEl = null;
        this._sessionTitleEl = null;
        this._sessionMenuBtnEl = null;
        this._sessionsNewBtnEl = null;
        this._sessionSearchEl = null;
        this._sessionCountEl = null;
        this._composerEl = null;
        this._loginBtn = null;
        this._settingsModal = null;
        this._settingsContentEl = null;
        this._providerSelectEl = null;
        this._personalitySelectEl = null;
        this._displayModeSelectEl = null;
        this._modelSelectEl = null;
        this._chatViewEl = null;
        this._sessionsViewEl = null;

        this._sessionPicker = null;
        this._attachmentBar = null;
        this._voiceController = null;
        this._messageList = null;

        this._stopRequested = false;
        this._turnAbortController = null;
        this._busy = new ChatBusy();

        const positiveInt = (value: unknown, fallback: number) => {
            const parsed = Number(value);
            return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
        };

        this.MAX_SCRIPT_STEPS = positiveInt(options.maxScriptSteps, 12);
        this.MAX_SCRIPT_STEP_EXTENSIONS = positiveInt(options.maxScriptStepExtensions, 2);
        this.SCRIPT_STEP_EXTENSION_SIZE = positiveInt(options.scriptStepExtensionSize, 4);
        this.MIN_SUCCESSFUL_PROGRESS_STEPS_BEFORE_EXTENSION = positiveInt(
            options.minSuccessfulProgressStepsBeforeExtension,
            4
        );

        this.classMap["base"] = "flex flex-col h-full border-l border-base-300 bg-base-100 text-sm";
        this._applyOptions(options);

        this._sanitizeConfig = {
            allowedTags: [
                "p","br","strong","em","b","i",
                "h1","h2","h3","h4","h5","h6",
                "ul","ol","li",
                "blockquote",
                "pre","code",
                "a","hr",
                "table","thead","tbody","tr","th","td",
                "img"
            ],
            allowedAttributes: {
                a: ["href","title","target","rel","download"],
                code: ["class"],
                pre: ["class"],
                img: ["src","alt","class"]
            },
            allowedSchemes: ["http","https","mailto","data"],
            transformTags: {
                a: (tagName: string, attribs: Record<string, string>) => {
                    const attrs = { ...attribs };
                    // In-page fragment hrefs (assistant region links) must not open a new tab.
                    if (!attrs.download && !String(attrs.href || "").startsWith("#")) {
                        attrs.target = "_blank";
                        attrs.rel = "noopener noreferrer";
                    }
                    return { tagName, attribs: attrs };
                }
            }
        };
    }

    refreshProviders(): void {
        if (!this._providerSelectEl || !this.chatService) return;

        const providers = this.chatService.getProviders();
        this._providerSelectEl.innerHTML = "";
        this._providerSelectEl.appendChild(option({ value: "" }, _t('selectProviderOption')));

        providers.forEach((p: ChatProviderInstanceRecord) => {
            this._providerSelectEl!.appendChild(option({ value: p.id }, p.label));
        });

        const current = this._providerId && this.chatService.getProvider(this._providerId) ? this._providerId : null;
        if (current) {
            this._providerSelectEl.value = current;
        } else {
            // No (or stale) selection — auto-select the preferred provider (remembered last-used,
            // else operator default, else a server-tagged default, else the first available).
            const preferred = this.chat?.getPreferredProviderId?.(providers as any) || null;
            if (preferred) {
                this._providerSelectEl.value = preferred;
                this._providerBootstrap = this._onProviderChange(preferred);
            } else {
                this._providerId = null;
                this._providerSelectEl.value = "";
                this._providerBootstrap = this._onProviderChange("");
            }
        }
        this._updateLoginButtonState();
        this._updateSessionPickerState();
        this._updateConsentPill();
    }

    refreshPersonalities(): void {
        if (!this._personalitySelectEl || !this.chatService) return;

        const personalities = typeof this.chatService.getPersonalities === "function"
            ? this.chatService.getPersonalities()
            : [];

        if (!personalities || !personalities.length) {
            this._personalitySelectEl.classList.add("hidden");
            return;
        }
        this._personalitySelectEl.classList.remove("hidden");

        this._personalitySelectEl.innerHTML = "";
        personalities.forEach((p: ChatPersonality) => {
            const opt = option({ value: p.id }, p.label || p.id);
            this._personalitySelectEl!.appendChild(opt);
        });

        const serviceCurrent = typeof this.chatService.getCurrentPersonalityId === "function"
            ? this.chatService.getCurrentPersonalityId()
            : null;

        const preferred = this._personalityId || serviceCurrent || personalities[0]?.id || null;
        if (preferred && personalities.find((p: ChatPersonality) => p.id === preferred)) {
            this._personalityId = preferred;
            this._personalitySelectEl.value = preferred;
            try { this.chatService.setPersonality(preferred); } catch (_) {}
        } else {
            this._personalityId = personalities[0]?.id || null;
            if (this._personalityId) {
                this._personalitySelectEl.value = this._personalityId;
                try { this.chatService.setPersonality(this._personalityId); } catch (_) {}
            }
        }
    }

    _onPersonalityChange(personalityId: string): void {
        if (!this.chatService) return;
        this._personalityId = personalityId || null;

        try {
            this.chatService.setPersonality(this._personalityId);
        } catch (e) {
            console.warn("Failed to set personality:", e);
        }

        if (this.chatService.getActiveSessionId()) {
            this._setStatus(_t('personalityChanged'));
        }
    }

    async _refreshModelsForCurrentProvider(preferredModelId?: string | null): Promise<void> {
        if (!this._modelSelectEl || !this.chatService || !this._providerId) {
            this._models = [];
            this._modelId = null;
            if (this._modelSelectEl) {
                this._modelSelectEl.innerHTML = "";
                this._modelSelectEl.appendChild(option({ value: "" }, _t('noModels')));
                this._modelSelectEl.value = "";
                this._modelSelectEl.disabled = true;
            }
            return;
        }

        // A login-required provider that is not authenticated must NOT hit
        // listModels: that call goes through the authed RPC client (refreshOn401),
        // so with no valid token it 401s and the refresh keeps retrying in a loop.
        // Skip the RPC and settle into the clean "login required" state instead —
        // _updateInputState() renders the correct status + disabled input.
        const currentProvider = this.chatService.getProvider(this._providerId);
        const loginState = this.chatService.getLoginState(this._providerId);
        if (currentProvider && loginState.requiresLogin && !loginState.authenticated) {
            this._models = [];
            this._modelId = null;
            this._modelSelectEl.innerHTML = "";
            this._modelSelectEl.appendChild(option({ value: "" }, _t('noModels')));
            this._modelSelectEl.value = "";
            this._modelSelectEl.disabled = true;
            this._updateInputState();
            return;
        }

        // The catalogue call can take seconds against a cold provider; say so in the dropdown
        // itself rather than leaving the last provider's models sitting there looking selectable.
        const modelsBusy = this._busy.begin("models", 'loadingModels');
        this._modelSelectEl.innerHTML = "";
        this._modelSelectEl.appendChild(option({ value: "" }, _t('loadingModels')));
        this._modelSelectEl.value = "";
        this._modelSelectEl.disabled = true;

        try {
            const models = await this.chatService.listModels(this._providerId);
            this.setPanelNotice(null, 'models');
            this._models = Array.isArray(models) ? models : [];
            const nextPreferred = preferredModelId || this._modelId;
            const preferredIsAvailable = !!nextPreferred && this._models.some((m) => m.id === nextPreferred);
            this._modelId = preferredIsAvailable ? nextPreferred! : (this._models[0]?.id || null);
            // Substituting the catalogue's first entry for a model that vanished used to be
            // silent, so the panel kept LOOKING like the picked model was in use while every turn
            // ran on whatever the upstream happened to list first. Say which model is actually
            // running; the id is the only thing that identifies it.
            if (nextPreferred && !preferredIsAvailable && this._modelId) {
                this.setPanelNotice({
                    text: _t('modelUnavailableSubstituted', {
                        requested: nextPreferred,
                        actual: this._modelId,
                    }),
                }, 'model-substituted');
            } else {
                this.setPanelNotice(null, 'model-substituted');
            }

            this._modelSelectEl.innerHTML = "";
            if (!this._models.length) {
                this._modelSelectEl.appendChild(option({ value: "" }, _t('noModels')));
                this._modelSelectEl.value = "";
                this._modelSelectEl.disabled = true;
                this._busy.end(modelsBusy);
                this._updateAttachmentCapabilityState();
                // The server already told us WHY it is empty when the reason is a
                // missing credential (it skipped the upstream call entirely) —
                // render the hint from that instead of asking again over RPC.
                if (this.chatService.getModelsNeedKey?.(this._providerId!)) {
                    this._showNeedsKeyHint();
                } else {
                    void this._maybeShowNeedsKeyHint();
                }
                return;
            }

            this._models.forEach((m) => {
                this._modelSelectEl!.appendChild(option({ value: m.id }, m.label || m.id));
            });
            this._modelSelectEl.value = this._modelId || "";
            this._modelSelectEl.disabled = false;
            this._updateModelDivergenceNotice();
        } catch (error) {
            console.error("Failed to refresh models:", error);
            const failedProviderId = this._providerId;
            this._models = [];
            this._modelId = null;
            this._modelSelectEl.innerHTML = "";
            // A distinct label from `chat.noModels`: "discovery failed" and
            // "this provider genuinely has no models" led to the same dead panel,
            // and only one of them is worth retrying.
            this._modelSelectEl.appendChild(option({ value: "" }, _t('modelsUnavailable')));
            this._modelSelectEl.value = "";
            this._modelSelectEl.disabled = true;
            this._busy.end(modelsBusy);
            // The failure used to reach the console only, leaving the panel
            // indistinguishable from a provider with no models — no reason, no
            // way back except bouncing providers. The band states the reason the
            // server classified (host details are dev-mode-only, see
            // server-runtime #rpcErrorPayload) and carries the retry.
            const reason = String((error as any)?.message || (error as any)?.code || "").slice(0, 200);
            this.setPanelNotice({
                text: _t('modelDiscoveryFailed', {
                    provider: this.chatService.getProvider(failedProviderId!)?.label || failedProviderId || "",
                    reason,
                }),
                actionText: $.t('common.retry'),
                onAction: () => void this._retryModelRefresh(failedProviderId),
            }, 'models');
            // Recompute the input/send/status after a failed refresh so the panel
            // can't be left stuck in a stale enabled-but-broken state.
            this._updateInputState();
            // Never chase an auth failure with another authenticated RPC. "Does this
            // provider need a key?" is unanswerable when the call itself was refused,
            // and the notice band above already carries the real reason. It also used
            // to be the second half of a loop: the 401 from this very call triggered a
            // token refresh, the refresh re-fired the auth callback, and the callback
            // re-entered this method.
            if (!ChatPanel._isAuthError(error)) void this._maybeShowNeedsKeyHint();
        } finally {
            this._busy.end(modelsBusy);
        }
        this._updateAttachmentCapabilityState();
    }

    /**
     * Retry action of the model-discovery notice band.
     *
     * Goes through `forceRefreshModels` rather than straight to the refresh: a
     * failed attempt records no freshness stamp, but a *successful* one that
     * returned an empty catalogue does, and the reuse window would then serve
     * that stale emptiness for five minutes — a Retry that answers from cache is
     * not a retry. No-ops when the provider changed under the band.
     */
    async _retryModelRefresh(providerId?: string | null): Promise<void> {
        if (providerId && providerId !== this._providerId) return;
        this.setPanelNotice(null, 'models');
        try {
            await this.chatService?.forceRefreshModels?.(this._providerId!);
        } catch (e) {
            console.warn("Model cache invalidation failed:", e);
        }
        await this._refreshModelsForCurrentProvider();
    }

    /**
     * The model the ACTIVE session will actually run — `session.modelId`, frozen at creation and
     * never rewritten mid-turn (server-side `runTurn`). The dropdown holds an *intent*, and the
     * two diverge whenever picking a model could not create the session that would apply it.
     */
    _activeSessionModelId(): string | null {
        const activeId = this.chatService?.getActiveSessionId?.();
        if (!activeId) return null;
        return this._sessions.find((s) => s.id === activeId)?.modelId || null;
    }

    /**
     * Band the divergence above, because it is invisible and consequential: the model id decides
     * the prompt-transport shape server-side, so "the dropdown says X, the turns run Y" surfaces
     * later as failures that make no sense against the model the user believes they picked.
     */
    _updateModelDivergenceNotice(): void {
        const sessionModelId = this._activeSessionModelId();
        if (!sessionModelId || !this._modelId || sessionModelId === this._modelId) {
            this.setPanelNotice(null, 'model-divergence');
            return;
        }
        this.setPanelNotice({
            text: _t('modelSessionMismatch', { selected: this._modelId, active: sessionModelId }),
            actionText: _t('startSessionWithSelectedModel'),
            onAction: () => void this._handleNewSession({ successStatus: _t('modelChangedSessionCreated') }),
        }, 'model-divergence');
    }

    async _onModelChange(modelId: string): Promise<void> {
        const nextModelId = modelId || null;
        const previousModelId = this._modelId;

        this._modelId = nextModelId;
        this._updateAttachmentCapabilityState();
        this._updateModelDivergenceNotice();

        if (!nextModelId || nextModelId === previousModelId) {
            return;
        }

        if (!this._providerId) {
            this._updateSessionPickerState();
            return;
        }

        if (!this._isReady()) {
            this._setStatus(_t('modelChangedFinishSetup'));
            this._updateInputState({ keepStatus: true });
            return;
        }

        this._setStatus(_t('modelChangedCreatingSession'));
        await this._handleNewSession({ successStatus: _t('modelChangedSessionCreated') });
    }

    /**
     * The view mode owns the composer's visibility: while the session list is up there is
     * nothing to send a message *to* on screen, and leaving a live message box under a list
     * of other sessions is what made the list read as a second chat surface.
     */
    _applyViewMode(): void {
        const sessions = this._viewMode === "sessions";
        this._chatViewEl?.classList.toggle("hidden", sessions);
        this._sessionsViewEl?.classList.toggle("hidden", !sessions);
        this._composerEl?.classList.toggle("hidden", sessions);
        // The status group lives under the input, which list mode hides — move it to
        // the bottom bar rather than losing the very messages list mode produces.
        const host = sessions ? this._statusFallbackEl : this._statusRowEl;
        if (this._statusGroupEl && host && this._statusGroupEl.parentElement !== host) {
            host.appendChild(this._statusGroupEl);
        }
        this._statusFallbackEl?.classList.toggle("hidden", !sessions);
        this._sessionSwitcherEl?.setAttribute("aria-expanded", sessions ? "true" : "false");
    }

    _showChatView(): void {
        this._viewMode = "chat";
        this._applyViewMode();
    }

    _showSessionsView(): void {
        if (!this._providerId || !this.chatService?.getProvider(this._providerId)) {
            this._setStatus(_t('selectProviderToBrowseSessions'));
            return;
        }

        this._viewMode = "sessions";
        this._applyViewMode();
        // A stale filter would silently hide sessions the user expects to see.
        this._setSessionQuery("");
        this._sessionSearchEl?.focus();
    }

    /** Apply (and reflect) the session-list filter. Local: the whole list is already loaded. */
    _setSessionQuery(query: string): void {
        if (this._sessionSearchEl && this._sessionSearchEl.value !== query) this._sessionSearchEl.value = query;
        this._sessionPicker?.setQuery(query);
        this._updateSessionCount();
    }

    _updateSessionCount(): void {
        if (!this._sessionCountEl) return;
        const total = this._sessions.length;
        const shown = this._sessionPicker?.getVisibleCount() ?? total;
        this._sessionCountEl.textContent = total
            ? (shown === total
                ? _t('sessionsTotal', { total })
                : _t('sessionsMatchCount', { shown, total }))
            : "";
    }

    _updateSessionTitle(session?: ChatSession | null): void {
        const activeId = session?.id || this.chatService.getActiveSessionId();
        const resolved = session || this._sessions.find((s) => s.id === activeId) || null;
        if (this._sessionTitleEl) {
            this._sessionTitleEl.textContent = resolved?.title || _t('noActiveSession');
        }
        if (this._sessionSwitcherEl) {
            this._sessionSwitcherEl.setAttribute(
                "title",
                resolved?.title ? `${resolved.title} — ${_t('browseSessions')}` : _t('browseSessions')
            );
        }
    }

    /** The ⋯ menu of the session bar — the explicit home of New / Rename / Delete. */
    _openSessionMenu(event: Event): void {
        const ctx = (globalThis as any).ContextMenu;
        if (!ctx?.open) return;
        const sessionId = this.chatService?.getActiveSessionId() || null;
        const hasProvider = !!(this._providerId && this.chatService?.getProvider(this._providerId));
        const busy = this._isRunning || this._sessionsLoading;
        ctx.open(event, [
            {
                title: _t('newChat'),
                icon: "ph-plus",
                disabled: !hasProvider || busy,
                action: () => { void this._handleNewSession(); },
            },
            {
                title: _t('browseSessions'),
                icon: "ph-chats",
                disabled: !hasProvider,
                action: () => this._showSessionsView(),
            },
            { title: "" },
            {
                title: _t('renameSession'),
                icon: "ph-pencil-simple",
                disabled: !sessionId || busy,
                action: () => { void this._handleRenameSession(sessionId); },
            },
            {
                title: _t('deleteSession'),
                icon: "ph-trash",
                disabled: !sessionId || busy,
                action: () => { void this._handleDeleteSession(sessionId); },
            },
        ]);
    }

    create(): HTMLElement {
        this._displayModeSelectEl = select({
                class: "select select-sm select-bordered w-full",
                onchange: (e: Event) => {
                    this._displayMode = ((e.target as HTMLSelectElement).value as any) || "user-friendly";
                    this._messageList?.setDisplayMode(this._displayMode);
                },
            },
            option({ value: "user-friendly" }, _t('displayUserFriendly')),
            option({ value: "all" }, _t('displayAllHistory'))
        ) as HTMLSelectElement;
        this._displayModeSelectEl.value = this._displayMode;

        this._personalitySelectEl = select({
            class: "select select-sm select-bordered w-full",
            onchange: (e: Event) => this._onPersonalityChange((e.target as HTMLSelectElement).value),
        }) as HTMLSelectElement;

        this._providerSelectEl = select({
            class: "select select-sm select-bordered max-w-[12rem]",
            onchange: (e: Event) => { void this._onProviderChange((e.target as HTMLSelectElement).value); },
        }) as HTMLSelectElement;

        this._modelSelectEl = select({
            class: "select select-sm select-bordered flex-1 min-w-0",
            onchange: (e: Event) => { void this._onModelChange((e.target as HTMLSelectElement).value); },
        }) as HTMLSelectElement;
        this._modelSelectEl.appendChild(option({ value: "" }, _t('noModels')));
        this._modelSelectEl.disabled = true;

        this._loginBtn = new Button(
            {
                size: Button.SIZE.TINY,
                type: Button.TYPE.PRIMARY,
                extraClasses: { base: "btn btn-xs" },
                extraProperties: { title: _t('logIn'), disabled: "" },
                onClick: () => this._handleLoginClick(),
            },
            new PhIcon({ name: "ph-sign-in" }),
            span(_t('login'))
        );

        this._sessionPicker = new ChatSessionPicker({
            onSelect: (sessionId) => { void this._handleSessionSelection(sessionId); },
            onRename: (sessionId) => { void this._handleRenameSession(sessionId); },
            onDelete: (sessionId) => { void this._handleDeleteSession(sessionId); },
        });

        this._attachmentBar = new ChatAttachmentBar({
            onFilesSelected: (files) => { void this._handleFilesSelected(files); },
            onScreenshot: () => { void this._handleAttachScreenshot(); },
        });

        // Voice input. Deployment-controlled config lives on the chat module's
        // static meta (trusted, §7); the controls self-hide unless the
        // standalone speech-to-text module is loaded with a usable driver.
        const voiceCfg = (this.chat?.getStaticMeta?.("voice", {}) || {}) as any;
        // Transcription language: the deployment's `voice.language` when it pins one,
        // else `auto` — the speech-to-text module detects it and pins the session once
        // two segments agree. NEVER the UI locale: the viewer's locale says what language
        // the buttons are in, not what the pathologist speaks, and pinning transcription
        // to it turned Japanese dictation into English filler.
        const voiceLanguage = voiceCfg.language ?? "auto";
        // Pathology biasing prompt, rebuilt at each capture (lazy) so it can fold in
        // live viewer terms. Base glossary is translatable; deployment can extend it
        // via `voice.prompt`. Only generic domain-tool vocabulary is added — never
        // slide/patient identity, which must not egress to the transcription endpoint.
        // The composed prompt's size. The speech-to-text module cuts an over-long prompt
        // from the END, and the consumer's terms sit at the end — so without a budget
        // here a long glossary silently evicted the one part that was specific to the
        // report being dictated. The module's own cap (`promptMaxChars`, default 0 =
        // off) and the server's per-provider cap still apply after this.
        const promptBudget = Math.max(0, Math.floor(Number(voiceCfg.promptBudget) || 1000));
        const buildVoicePrompt = (): string | undefined => {
            // The base glossary and the deployment prompt are English. Once the session
            // is known to be in another language they would pull the recognizer toward
            // English; only the consumer's terms (set in that language) go.
            const lang = String(this._voiceSessionLanguage || '').toLowerCase().split(/[-_]/)[0];
            const englishSession = !lang || lang === 'en';
            const rawBase = _t('voice.transcriptionPrompt');
            const base = englishSession && rawBase && rawBase !== 'transcriptionPrompt' ? String(rawBase).trim() : '';
            const deployment = englishSession && typeof voiceCfg.prompt === 'string' ? voiceCfg.prompt.trim() : '';
            // Driver LABELS are deliberately not added. A transcription prompt biases
            // the recognizer's vocabulary, and a UI control name ("Built-in tissue
            // detector") is not vocabulary anyone dictates into a report — but Whisper
            // regurgitates its prompt on near-silence, and that label is short enough
            // to survive the echo stripper. It reached real dictated transcripts, where
            // the extractor read it as clinical speech.
            // Terms a consumer has learned are mis-heard here. LAST, because the tail
            // of the prompt is the strongest bias — and preventing the mistake beats
            // correcting it afterwards. Only correct spellings are ever added; feeding
            // the mis-heard form back would teach the recognizer the error.
            const terms = this._voicePromptTerms.length ? this._voicePromptTerms.join(', ') : '';
            // Precedence when the budget is short: the report's terms, then the
            // deployment's own prompt, and the generic glossary takes what is left. The
            // generic list is the part every deployment can spare.
            const sep = '. ';
            const tail = [deployment, terms].filter(Boolean);
            const tailLen = tail.join(sep).length;
            const room = promptBudget - tailLen - (tail.length && base ? sep.length : 0);
            const glossary = base && room > 0 ? ChatPanel._cutAtWord(base, room) : '';
            const joined = [glossary, ...tail].filter(Boolean).join(sep).trim();
            return joined || undefined;
        };
        this._voiceController = new ChatVoiceController({
            fillInput: (text) => this._insertIntoInput(text),
            clearDraft: (text) => this._clearVoiceDraft(text),
            submit: () => this._transcriptOnly ? this._handleTranscriptSubmit() : this._handleSend(),
            isReady: () => this._isReady(),
            isBusy: () => this._isRunning,
            setStatus: (message) => this._setStatus(message),
            onVoiceUI: (state, level, speaking) => {
                this._setVoiceUI(state, level);
                // Observers get the state and the speaking verdict, never the level
                // ticks: the meter repaints ~30×/s, an indicator changes a few times a
                // sentence. Emitted on change only.
                const sp = state === "listening" && !!speaking;
                if (state !== this._lastVoiceUiState || sp !== this._lastVoiceSpeaking) {
                    this._lastVoiceUiState = state;
                    this._lastVoiceSpeaking = sp;
                    this._emit("voice-ui", { state, speaking: sp });
                }
            },
            onHold: (state) => { this._renderVoiceHold(state.active); this._emit("voice-hold", { ...state }); },
            onSegment: (segment) => this._emit("voice-segment", { ...segment }),
            onPartial: (partial) => this._emit("voice-partial", { ...partial }),
            // Segments that did NOT reach the transcript, with why. Observers (the report
            // recorder) need these beside `voice-segment`, or a dump shows uploads with no
            // outcome and cannot tell an empty endpoint answer from a quiet room.
            onGate: (gate) => this._emit("voice-gate", { ...gate }),
            onStateChange: (state) => {
                this._renderAutoBadge(state.auto, state.paused);
                // The trash drops OUR transcript, so it follows the held draft only:
                // an edit pause over the user's own text has nothing to take back.
                this._renderVoiceHold(!!this._voiceController?.hasHeldText);
                this._emit("voice-state", { ...state });
            },
            // The dictation's language, once the speech-to-text module has pinned it.
            onLanguage: (info) => {
                this._voiceSessionLanguage = String(info?.language || '');
                this._emit("voice-language", { ...info });
            },
            onTranscribing: (state) => this._emit("voice-transcribing", { ...state }),
            // A recovering session is not an error state — the microphone is coming
            // back and the composer keeps working; painting it red would be a lie.
            onVoiceError: (info) => {
                if (!(info as any)?.recoverable) this._setStatusState("error");
                this._emit("voice-error", { ...info });
            },
            onWindow: (window) => this._emit("voice-window", { ...window }),
            // Audio is NOT emitted as an event. Every other voice signal here is a
            // fact about the dictation; this is the dictation itself, and a
            // broadcast that any listener receives is the wrong shape for PHI. One
            // consumer registers for it explicitly (`setDictationAudioTap`) and is
            // the only one that ever sees the bytes.
            onWindowAudio: (window) => {
                const tap = this._dictationAudioTap;
                if (!tap) return;
                try { tap(window); }
                catch (error) { APPLICATION_CONTEXT.log("module.vercel-ai-chat-sdk:voice").error(error, "dictation audio tap failed"); }
            },
            language: voiceLanguage,
            prompt: buildVoicePrompt,
            silenceMs: voiceCfg.silenceMs,
            autoSubmit: voiceCfg.autoSubmit === true,
            reArmDelayMs: voiceCfg.reArmDelayMs,
            minCaptureChars: voiceCfg.minCaptureChars,
            turnSilenceMs: voiceCfg.turnSilenceMs,
            maxSegmentMs: voiceCfg.maxSegmentMs,
            staleSessionMs: voiceCfg.staleSessionMs,
            staleRestartAttempts: voiceCfg.staleRestartAttempts,
            onLostText: (text, pieces) => this._handleLostVoiceText(text, pieces),
            onDiscardedText: (text, pieces) => this._handleDiscardedVoiceText(text, pieces),
            speechFloorMult: voiceCfg.speechFloorMult,
            minSpeechMs: voiceCfg.minSpeechMs,
            minVoicedMs: voiceCfg.minVoicedMs,
            echoCancellation: voiceCfg.echoCancellation,
            noiseSuppression: voiceCfg.noiseSuppression,
            autoGainControl: voiceCfg.autoGainControl,
            idleAutoOffMs: voiceCfg.idleAutoOffMs,
            busyHoldMs: voiceCfg.busyHoldMs,
            holdVoiceCommands: voiceCfg.holdVoiceCommands,
            holdConfirmPhrases: voiceCfg.holdConfirmPhrases,
            holdDiscardPhrases: voiceCfg.holdDiscardPhrases,
        });

        this._messageList = new ChatMessageList({
            id: this.id + "-messages",
            markdownEnabled: this.options?.markdownEnabled !== false,
            sanitizeConfig: this._sanitizeConfig,
            displayMode: this._displayMode,
            extractScriptFromAssistantMessage: (message) => this.chat?.extractScriptFromAssistantMessage?.(message),
            presentText: (text) => this.chat?.presentTextForUser?.(text) ?? text,
        });

        const headerRow = div(
            { class: "flex items-center justify-between gap-2 px-2 py-1 border-b border-base-300 bg-base-200" },
            div(
                { class: "flex items-center gap-2 min-w-0" },
                new PhIcon({ name: "ph-chats" }).create(),
                span({ class: "font-semibold text-xs truncate" }, _t('pathologyAssistant'))
            ),
            div(
                { class: "flex items-center gap-2 shrink-0" },
                this._providerSelectEl,
                this._loginBtn.create(),
                (this._consentPillEl = span({
                    class: "badge badge-sm badge-success cursor-pointer hidden",
                    onclick: () => this._openSettingsDialog(),
                }, new PhIcon({name: "ph-shield-check"}).create(), _t('consentAutoApprovedPill')) as HTMLElement)
            )
        );

        this._statusEl = span({
            class: "text-[11px] text-base-content/70 truncate flex-1 min-w-0",
            role: "status",
            "aria-live": "polite",
        }) as HTMLElement;

        // The session bar is ONE control, not a label that happens to be clickable: the title
        // the user reads is the button that opens the list of the other sessions. Renaming —
        // which used to hide behind a click on that title — lives in the ⋯ menu next to it.
        // DaisyUI's `.btn` sets `flex-wrap: wrap`, so a long auto-title would wrap onto a second
        // line and then get cut mid-glyph by the fixed `btn-xs` height. `flex-nowrap` on the
        // button plus `min-w-0` here is what lets the span shrink and ellipsize instead. The
        // truncation is spelled out inline rather than left to `truncate` alone because the
        // shipped Tailwind build is purged (same reasoning as ChatMessageList's inline widths).
        this._sessionTitleEl = span({
            class: "truncate min-w-0 text-[12px] font-medium",
            style: "overflow:hidden; text-overflow:ellipsis; white-space:nowrap",
        }, _t('noActiveSession')) as HTMLElement;
        this._sessionSwitcherEl = div({
            class: "btn btn-xs btn-ghost flex-1 flex-nowrap min-w-0 justify-start gap-1 px-1 font-normal normal-case",
            role: "button",
            tabindex: 0,
            title: _t('browseSessions'),
            "aria-label": _t('browseSessions'),
            "aria-haspopup": "true",
            "aria-expanded": "false",
            onclick: () => this._showSessionsView(),
            onkeydown: (e: KeyboardEvent) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                this._showSessionsView();
            },
        },
            new PhIcon({ name: "ph-chats", extraClasses: { shrink: "shrink-0" } }).create(),
            this._sessionTitleEl,
            new PhIcon({ name: "ph-caret-down", extraClasses: { shrink: "shrink-0" } }).create(),
        ) as HTMLElement;

        this._sessionMenuBtnEl = new Button(
            {
                size: Button.SIZE.TINY,
                type: Button.TYPE.NONE,
                extraClasses: { base: "btn btn-xs btn-square btn-ghost" },
                extraProperties: { title: _t('sessionActions'), "aria-label": _t('sessionActions') },
                onClick: (e: Event) => this._openSessionMenu(e),
            },
            new PhIcon({ name: "ph-dots-three" })
        ).create();

        const consentBtn = new Button(
            {
                size: Button.SIZE.TINY,
                type: Button.TYPE.NONE,
                extraClasses: { base: "btn btn-xs btn-square" },
                extraProperties: { title: _t('consentAndSettings') },
                onClick: () => this._openSettingsDialog(),
            },
            new PhIcon({ name: "ph-shield-check" })
        ).create();

        // The one indicator that is always on screen: the status line is small, truncated and at
        // the very bottom, and the pending-turn bubble only exists during a turn.
        this._busyBarEl = progress({
            class: "progress progress-primary w-full h-1 shrink-0 rounded-none hidden",
            "aria-hidden": "true",
        }) as HTMLElement;

        // Persistent, actionable failure band. Class list is rewritten wholesale in
        // _renderPanelNotice (a `hidden` next to `flex` would be an order-of-stylesheet
        // gamble), and it sits above the views so it survives chat/sessions switches.
        this._noticeEl = div({ class: "hidden" }) as HTMLElement;
        this._renderPanelNotice();

        const sessionBar = div(
            { class: "px-2 py-1 border-b border-base-200 bg-base-100 flex items-center gap-1" },
            this._sessionSwitcherEl,
            this._sessionMenuBtnEl,
            consentBtn,
        );

        this._chatViewEl = div(
            { class: "flex-1 min-h-0 flex flex-col" },
            this._messageList.create(),
        ) as HTMLElement;

        const sessionsBackBtn = new Button(
            {
                size: Button.SIZE.TINY,
                type: Button.TYPE.NONE,
                extraClasses: { base: "btn btn-xs" },
                onClick: () => this._showChatView(),
            },
            new PhIcon({ name: "ph-arrow-left" }),
            span(_t('back'))
        ).create();

        this._sessionsNewBtnEl = new Button(
            {
                size: Button.SIZE.TINY,
                type: Button.TYPE.PRIMARY,
                extraClasses: { base: "btn btn-xs" },
                extraProperties: { title: _t('startNewSession') },
                onClick: () => { void this._handleNewSession(); },
            },
            new PhIcon({ name: "ph-plus" }),
            span(_t('new'))
        ).create();

        // Local filter over the already-loaded list — instant, no round trip. The input lives
        // here rather than inside the picker, whose re-render rebuilds its subtree wholesale
        // and would drop the caret on every keystroke.
        this._sessionSearchEl = input({
            type: "search",
            class: "grow bg-transparent border-0 outline-none text-sm min-w-0",
            placeholder: _t('searchSessions'),
            "aria-label": _t('searchSessions'),
            oninput: (e: Event) => this._setSessionQuery((e.target as HTMLInputElement).value),
            onkeydown: (e: KeyboardEvent) => {
                if (e.key === "Escape" && (e.target as HTMLInputElement).value) {
                    e.stopPropagation();
                    this._setSessionQuery("");
                }
            },
        }) as HTMLInputElement;
        this._sessionCountEl = span({ class: "shrink-0 text-[11px] text-base-content/60" }) as HTMLElement;

        this._sessionsViewEl = div(
            { class: "hidden flex-1 min-h-0 flex flex-col bg-base-100" },
            div(
                { class: "px-2 py-2 border-b border-base-200 flex flex-col gap-2" },
                div(
                    { class: "flex items-center justify-between gap-2" },
                    div(
                        { class: "flex items-center gap-2 min-w-0" },
                        sessionsBackBtn,
                        span({ class: "font-semibold text-sm truncate" }, _t('sessions')),
                    ),
                    this._sessionsNewBtnEl,
                ),
                div(
                    { class: "flex items-center gap-2" },
                    div(
                        { class: "input input-sm flex items-center gap-2 flex-1 min-w-0" },
                        new PhIcon({ name: "ph-magnifying-glass" }).create(),
                        this._sessionSearchEl,
                    ),
                    this._sessionCountEl,
                ),
            ),
            div(
                { class: "p-2 overflow-auto w-full" },
                this._sessionPicker.create(),
            ),
        ) as HTMLElement;

        this._inputEl = textarea({
            class: "textarea textarea-bordered textarea-sm w-full resize-none pr-12",
            rows: 4,
            placeholder: _t('inputPlaceholder'),
            onkeydown: (e: KeyboardEvent) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { this._handleSend(e); return; }
                // Caret moves and deletions are editing too — the user is working in
                // the text, which is what hands-free must get out of the way of.
                if (CARET_EDIT_KEYS.has(e.key)) this._noteUserEditedDraft();
            },
            // Typing / pasting / cutting. Programmatic voice writes set `.value`
            // directly and dispatch no `input` event, so this can only be the user.
            oninput: () => this._noteUserEditedDraft({ typed: true }),
            onpointerdown: () => this._noteUserEditedDraft(),
        }) as HTMLTextAreaElement;

        this._sendBtnLabelEl = span(_t('send')) as HTMLElement;
        this._sendBtnEl = new Button(
            {
                size: Button.SIZE.SMALL,
                type: Button.TYPE.PRIMARY,
                extraClasses: { base: "btn btn-sm" },
                extraProperties: { title: _t('sendMessage') },
                onClick: (e: Event) => this._isRunning ? this._handleStop(e) : this._handleSend(e),
            },
            new PhIcon({ name: "ph-paper-plane-tilt" }),
            this._sendBtnLabelEl
        ).create();

        // Transparent click-catcher shown over the input while chatting is not yet
        // available. A disabled <textarea> swallows pointer events, so we cannot
        // listen on it directly — this overlay lets a click on the "disabled" input
        // open whichever setup step is still pending (provider / login / consent).
        this._inputOverlayEl = div({
            class: "absolute inset-0 z-20 cursor-pointer hidden",
            role: "button",
            tabindex: 0,
            title: _t('completeSetupToMessage'),
            "aria-label": _t('completeSetupToMessage'),
            onclick: () => this._promptCompleteSetup(),
            onkeydown: (e: KeyboardEvent) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                this._promptCompleteSetup();
            },
        }) as HTMLElement;

        const inputWrap = div(
            { class: "relative" },
            this._inputEl,
            div({ class: "absolute top-2 right-2" }, this._attachmentBar.create()),
            this._inputOverlayEl,
            this._buildVoiceOverlay(),
        );

        // What the assistant (and the microphone) is doing belongs where the user is
        // looking — immediately under the box they type in — together with the actions
        // that state offers: discarding a captured draft, and the send hint.
        this._statusGroupEl = div(
            { class: "flex items-center gap-2 w-full min-w-0 text-[11px]" },
            this._buildStatusDot(),
            this._statusEl,
            this._buildAutoBadge(),
            this._buildVoiceHeldDiscard(),
            span({ class: "shrink-0 text-[10px] text-base-content/60" }, _t('ctrlEnterToSend')),
        ) as HTMLElement;
        this._statusRowEl = div(
            // min-h-[20px] and text-[11px]/[10px] above are already in the purged
            // shipped build (the old status bar used them) — a fresh arbitrary value
            // would simply not exist in the CSS.
            { class: "flex items-center min-h-[20px]" },
            this._statusGroupEl,
        ) as HTMLElement;

        this._composerEl = div(
            { class: "border-t border-base-300 bg-base-100 px-2 py-2 flex flex-col gap-2" },
            inputWrap,
            this._statusRowEl,
            div(
                { class: "flex items-center gap-2" },
                this._modelSelectEl,
                this._voiceController.create(),
                this._sendBtnEl,
            ),
        ) as HTMLElement;

        // List mode hides the composer, and the messages raised there ("select a provider
        // to browse sessions", "session deleted") are exactly the ones the user needs to
        // see then — so the status group is re-parented down here while it is up
        // (_applyViewMode). One status element, one _setStatus, two hosts.
        this._statusFallbackEl = div(
            { class: "px-2 py-1 border-t border-base-300 bg-base-100 flex items-center min-h-[20px] hidden" },
        ) as HTMLElement;

        this._settingsContentEl = this._buildSettingsContent();

        const root = div(
            { ...this.commonProperties, ...this.extraProperties },
            headerRow,
            this._busyBarEl,
            this._noticeEl,
            sessionBar,
            this._chatViewEl,
            this._sessionsViewEl,
            this._composerEl,
            this._statusFallbackEl,
        ) as HTMLElement;

        this._root = root;
        this._busyUnsub = this._busy.onChange(() => this._renderBusy());
        // Boot is a real phase: the remembered provider is auto-selected and its models and
        // sessions are fetched before anything can be typed. Held until that chain settles.
        this._bootBusyToken = this._busy.begin("boot", 'starting');
        this.refreshProviders();
        this.refreshPersonalities();
        this._messageList.setMessages(this._messages);
        this._updateSessionTitle(null);
        this._updateInputState();
        this.refreshScriptConsent();
        this._updateSessionPickerState();
        void Promise.resolve(this._providerBootstrap)
            .catch(() => {})
            .then(() => Promise.resolve(this._sessionsReady).catch(() => {}))
            .finally(() => {
                this._busy.end(this._bootBusyToken);
                this._bootBusyToken = null;
            });

        // React to auth-state changes (e.g. a redirect-return login completing on
        // reload, or a popup login finishing) so the Login button hides and the
        // chat unlocks without user interaction. The panel is app-lifetime.
        this._authUnsub = this.chatService.onProviderAuthChange?.(() => {
            this._updateLoginButtonState();
            // Re-fetch models: while the provider was unauthenticated,
            // _refreshModelsForCurrentProvider skipped listModels and cleared the
            // list, so without this the chat stays stuck on "No models" after a
            // successful login. The refresh re-checks auth (no-op if still logged
            // out) and, on success, populates + enables the model dropdown; then
            // recompute input/session state.
            void this._refreshModelsForCurrentProvider().finally(() => {
                this._updateInputState({ keepStatus: true });
                this._updateSessionPickerState();
            });
        });
        return root;
    }

    /**
     * Fan a module-level event out to external observers.
     *
     * The panel owns the turn engine, so it is the only place that knows when a turn
     * starts, when the transcript moves and how a turn ended — but the *module* is the
     * EventSource consumers can reach (`singletonModule('vercel-ai-chat-sdk')`). This is
     * the one-way bridge between the two. See EVENTS.md.
     *
     * An observer must never be able to break a turn, hence the try/catch: a throwing
     * handler is logged and skipped, exactly like ChatService treats `onDelta`.
     */
    _emit(eventName: string, payload: Record<string, unknown>): void {
        try {
            (this.chat as any)?.raiseEvent?.(eventName, payload);
        } catch (error) {
            console.error(`[ChatPanel] '${eventName}' handler failed:`, error);
        }
    }

    addMessage(msg: ChatMessage): void {
        const normalized = { ...msg, createdAt: msg.createdAt || new Date() };
        this._messages.push(normalized);
        // Hidden-internal messages (e.g. suppressed transcript echoes, script
        // runtime) stay in _messages/getTranscript for extraction + hydration but
        // are not drawn — mirror the filter the full re-render applies.
        if (!this._isHiddenInternalMessage(normalized)) this._messageList?.addMessage(normalized);
        this._emit("messages-changed", {
            sessionId: this.chatService?.getActiveSessionId?.() ?? null,
            messages: this._messages.slice(),
            change: "append",
            message: normalized,
        });
    }

    clearMessages(): void {
        // Any hydration still in flight targets the state being discarded here — invalidate it.
        this._sessionLoadEpoch += 1;
        this._messages = [];
        // The transport verdict was evidence about THIS conversation; a new one starts clean.
        // (The server keeps its own copy on the session, so a reloaded session stays latched.)
        this._transportCorruptionCount = 0;
        this._transportFenceLatched = false;
        this._forceFenceTransport = false;
        this._pendingTransportDamage = null;
        this._messageList?.clear();
        this._emit("messages-changed", {
            sessionId: this.chatService?.getActiveSessionId?.() ?? null,
            messages: [],
            change: "clear",
        });
    }

    /** A turn is in flight. Derived, so no code path can leave the panel stuck "running". */
    get _isRunning(): boolean {
        return this._busy.has("turn");
    }

    /** True while a session list/hydration is scheduled or in flight. */
    get _sessionsLoading(): boolean {
        return this._busy.has("sessions") || this._busy.has("session-load");
    }

    /** Holds a busy entry for the whole lifetime of `fn`, however it settles. */
    _withBusy<T>(kind: ChatBusyKind, statusKey: string, fn: () => Promise<T> | T, args?: Record<string, any>): Promise<T> {
        return this._busy.run(kind, statusKey, fn, args);
    }

    /**
     * Lets code outside the panel (e.g. the module's provider-registration retry loop) publish a
     * waiting phase. Passing a null `statusKey` ends it. Keyed, so a repeated call replaces its own
     * entry instead of stacking — and unlike a bare `_setStatus`, the next `_updateInputState`
     * cannot erase it.
     */
    setExternalBusy(key: string, statusKey: string | null, kind: ChatBusyKind = "provider", args?: Record<string, any>): void {
        const previous = this._externalBusy.get(key);
        if (statusKey) {
            this._externalBusy.set(key, this._busy.begin(kind, statusKey, args));
        } else {
            this._externalBusy.delete(key);
        }
        this._busy.end(previous);
    }

    /**
     * Show (or clear, with `null`) a persistent, actionable notice band at the top of
     * the panel. A bare `_setStatus` is erased by the next input-state recompute and a
     * busy entry disappears with its token — this is the surface for failures that must
     * stay visible and carry an action (e.g. Retry for a failed provider registration).
     *
     * Keyed by producer: a provider-registration failure and a model-discovery failure
     * are different problems with different actions, and the second must not silently
     * evict the first. Bands stack in insertion order and each ✕ clears only its own
     * key. The caller owns the composed text.
     */
    setPanelNotice(notice: ChatPanelNotice | null, key = 'default'): void {
        if (notice) this._panelNotices.set(key, notice);
        else this._panelNotices.delete(key);
        this._renderPanelNotice();
    }

    _renderPanelNotice(): void {
        const el = this._noticeEl;
        if (!el) return;
        el.replaceChildren();
        if (!this._panelNotices.size) {
            el.className = "hidden";
            return;
        }
        el.className = "flex flex-col shrink-0";
        for (const [key, notice] of this._panelNotices) {
            const band = div({
                class: "flex items-start gap-2 px-2 py-1 text-[11px] text-error bg-error/10 border-b border-error/40",
            }) as HTMLElement;
            band.append(span({ class: "flex-1 min-w-0 whitespace-normal break-words" }, notice.text) as HTMLElement);
            if (notice.actionText && notice.onAction) {
                band.append(new Button(
                    {
                        size: Button.SIZE.TINY,
                        type: Button.TYPE.NONE,
                        extraClasses: { base: "btn btn-xs" },
                        onClick: () => notice.onAction?.(),
                    },
                    span(notice.actionText)
                ).create());
            }
            band.append(new Button(
                {
                    size: Button.SIZE.TINY,
                    type: Button.TYPE.NONE,
                    extraClasses: { base: "btn btn-xs btn-square" },
                    extraProperties: { title: $.t('common.Close'), "aria-label": $.t('common.Close') },
                    onClick: () => this.setPanelNotice(null, key),
                },
                new PhIcon({ name: "ph-x" })
            ).create());
            el.append(band);
        }
    }

    /**
     * The single place busy state becomes visible. Called on every registry change.
     *
     * The status line is written only when the *top* entry changes: a turn publishes far better
     * per-step wording of its own (`chat.executingScript`, …) and must not be overwritten by the
     * generic phase text every time some background refresh starts or stops. When the last entry
     * ends, a message someone wrote in the meantime ("Stopped", "Turn failed") wins over the
     * derived idle text — that is what `_statusDirty` tracks.
     */
    _renderBusy(): void {
        const top = this._busy.top();
        const topKey = top ? `${top.kind}:${top.statusKey}` : null;
        if (this._busyBarEl) this._busyBarEl.classList.toggle("hidden", !top);

        const changed = topKey !== this._busyTopKey;
        this._busyTopKey = topKey;
        // Background phases (a post-turn session refresh, a model re-fetch) get the bar but must
        // not talk over the message the user is currently reading.
        const quiet = !!top && this._statusDirty && BACKGROUND_BUSY_KINDS.has(top.kind);
        if (changed && top && !quiet) {
            this._updateInputState({ keepStatus: true });
            this._setStatus(_t(top.statusKey, top.args as any));
            this._statusDirty = false;
        } else {
            this._updateInputState({ keepStatus: !changed || this._statusDirty });
        }
        this._updateSessionPickerState();
        this._attachmentBar?.setBusy(this._busy.has("attachment"));
        this._emit("busy-changed", { kinds: this._busy.kinds(), primary: top?.kind ?? null });
    }

    _updateSessionPickerState(): void {
        const hasProvider = !!(this._providerId && this.chatService?.getProvider(this._providerId));
        const disableSessionActions = !hasProvider || this._isRunning || this._sessionsLoading;

        // Only the list fetch makes the list itself unknown; a hydration is reported on its row.
        this._sessionPicker?.setLoading(this._busy.has("sessions"));
        this._sessionPicker?.setDisabled(disableSessionActions);
        this._sessionSwitcherEl?.classList.toggle("btn-disabled", !hasProvider);
        this._sessionSwitcherEl?.setAttribute("aria-disabled", hasProvider ? "false" : "true");
        if (this._sessionsNewBtnEl) this._sessionsNewBtnEl.disabled = disableSessionActions;
        this._updateSessionCount();

        if (!hasProvider && this._viewMode === "sessions") {
            this._showChatView();
        }
    }

    _getCurrentModelInfo(): ChatProviderModelInfo | null {
        return this._models.find((m) => m.id === this._modelId) || null;
    }

    _getCurrentViewerContextId(): string | null {
        return this.chat?.getActiveChatContextId?.() || null;
    }

    /**
     * Show the "Auto-approved" pill next to the provider when the local user's consent was applied
     * from the remembered-consent cache; tooltip names what was approved and until when.
     */
    _updateConsentPill(): void {
        const pill = this._consentPillEl;
        if (!pill) return;

        const auto = !!this.chat?.hasAutoApprovedConsent?.();
        pill.classList.toggle("hidden", !auto);
        if (!auto) { pill.removeAttribute("title"); return; }

        const expiry = this.chat?.getConsentExpiry?.();
        const modeKey = this.chat?.getConsentModeLabelKey?.();
        const mode = modeKey ? _t(modeKey) : "";
        const date = (typeof expiry === "number" && Number.isFinite(expiry))
            ? new Date(expiry).toLocaleDateString()
            : "";
        pill.setAttribute("title", _t('consentAutoApprovedTooltip', { mode, date }));
    }

    refreshScriptConsent(): void {
        if (!this._settingsContentEl) return;

        const content = this._settingsContentEl.querySelector("[data-script-consent-list]") as HTMLElement | null;
        if (!content) return;

        const chatModule = this.chat;
        const entries = chatModule?.getScriptConsentEntries?.() || {};

        // Reflect the current posture onto the radios and reveal the per-namespace
        // list only in custom mode.
        const mode = chatModule?.getScriptConsentMode?.() || 'all-but-sensitive';
        for (const [radioMode, radio] of this._scriptConsentModeRadios) {
            radio.checked = radioMode === mode;
        }
        const isCustom = mode === 'custom';
        (this._scriptConsentListEl || content).classList.toggle("hidden", !isCustom);

        content.innerHTML = "";
        this._scriptConsentCheckboxes = new Map();
        this._scriptConsentGrantAllEl = null;
        const allEntries = Object.entries(entries) as [string, ScriptConsentEntry][];

        if (!isCustom) return;

        if (!allEntries.length) {
            content.appendChild(div({ class: "text-xs text-base-content/70 italic" }, _t('noScriptingNamespaces')));
            return;
        }

        const consentsWrap = div({ class: "max-h-[15rem] overflow-y-auto" });
        allEntries.forEach(([namespace, value]: [string, ScriptConsentEntry]) => {
            const wrapper = div({ class: "flex flex-row gap-1 mt-2" });

            const rowCheckbox = input({
                id: "chat-namespace-consent-" + namespace,
                type: "checkbox",
                class: "checkbox checkbox-sm self-center mr-1",
                checked: value.granted,
                onchange: (e: Event) => {
                    const checked = !!((e.target as HTMLInputElement).checked);
                    chatModule?.setScriptNamespaceConsent?.(namespace, checked);
                }
            }) as HTMLInputElement;
            this._scriptConsentCheckboxes.set(namespace, rowCheckbox);
            wrapper.appendChild(rowCheckbox);

            const titleRow = value.sensitive
                ? span({ class: "flex items-center gap-1" },
                    value.title,
                    span({ class: "badge badge-xs badge-warning" }, _t('sensitiveBadge')))
                : span(value.title);

            // Namespace descriptions are written for the model and run to a paragraph;
            // the checklist shows one line and expands on demand.
            const description = String(value.description || "");
            // Line clamp, not `white-space: nowrap`: a nowrap line's intrinsic width is the whole
            // paragraph, which widened the modal and cut every other row at its right edge.
            const collapsed = "display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden;";
            const descEl = div({ class: "text-[11px] text-base-content/70", style: collapsed }) as HTMLElement;
            descEl.textContent = description;
            let toggle: HTMLElement | null = null;
            if (description.length > 90) {
                let expanded = false;
                toggle = a({
                    href: "#",
                    class: "link link-hover text-[11px] self-start",
                    onclick: (e: Event) => {
                        // Inside the <label>: do not toggle the checkbox.
                        e.preventDefault();
                        e.stopPropagation();
                        expanded = !expanded;
                        descEl.setAttribute("style", expanded ? "" : collapsed);
                        toggle!.textContent = expanded ? _t('showLess') : _t('showDetails');
                    },
                }, _t('showDetails')) as HTMLElement;
            }

            wrapper.appendChild(label({
                style: "display: flex; flex-direction: column; gap: 0.25rem; flex: 1; min-width: 0;",
                for: "chat-namespace-consent-" + namespace,
            }, titleRow, description ? descEl : span(), toggle || span()));

            consentsWrap.appendChild(wrapper);
        });
        content.appendChild(consentsWrap);
    }

    /**
     * Reflect current grant state onto the existing consent checkboxes without
     * rebuilding the DOM (preserves scroll position). Falls back to a full
     * rebuild only when the set of namespaces changed (membership change).
     */
    syncScriptConsentState(): void {
        if (!this._settingsContentEl) return;

        const entries = this.chat?.getScriptConsentEntries?.() || {};
        const allEntries = Object.entries(entries);

        // Membership changed (added/removed namespace) → structural rebuild needed.
        if (allEntries.length !== this._scriptConsentCheckboxes.size
            || allEntries.some(([namespace]) => !this._scriptConsentCheckboxes.has(namespace))) {
            this.refreshScriptConsent();
            return;
        }

        for (const [namespace, value] of allEntries) {
            const checkbox = this._scriptConsentCheckboxes.get(namespace);
            if (checkbox) checkbox.checked = !!value.granted;
        }
        if (this._scriptConsentGrantAllEl) {
            this._scriptConsentGrantAllEl.checked = allEntries.every(([_, value]: [string, any]) => value.granted);
        }
    }

    _setStatus(text: string | null | undefined): void {
        if (this._statusEl) this._statusEl.textContent = text || "";
        this._statusDirty = true;
    }

    /**
     * The mode half of the status row: which of the panel's states the dot shows.
     * Independent of `_setStatus` on purpose — the text is a sentence that any phase
     * may overwrite, while the dot must keep answering "is it listening, waiting for
     * me, or thinking?" at a glance.
     */
    _setStatusState(state: ChatStatusState): void {
        const visuals = STATUS_STATE_VISUALS[state];
        // Before the dot exists (early boot statuses) nothing is remembered — the
        // first render after `create()` derives the state again.
        if (!visuals || !this._statusDotIcon) return;
        if (state === this._statusState) return;
        this._statusState = state;
        this._statusDotIcon.changeIcon(visuals.icon);
        this._statusDotIcon.setClass("color", visuals.color);
        this._statusDotIcon.setClass("anim", visuals.anim);
        const label = _t(visuals.labelKey);
        this._statusDotIcon.setExtraProperty("aria-label", label);
        this._statusDotIcon.setExtraProperty("title", label);
    }

    /** The state dot itself; colour alone never carries the meaning (see the aria-label). */
    _buildStatusDot(): HTMLElement {
        const idle = STATUS_STATE_VISUALS.idle;
        this._statusDotIcon = new PhIcon({
            name: idle.icon,
            // Attributes, not classes: setClass re-renders the class list, so a
            // classList.add here would be wiped by the next state change.
            extraProperties: { role: "img", "aria-label": _t(idle.labelKey), title: _t(idle.labelKey) },
        });
        this._statusDotIcon.setClass("color", idle.color);
        this._statusDotIcon.setClass("layout", "shrink-0");
        this._statusDotEl = this._statusDotIcon.create() as HTMLElement;
        return this._statusDotEl!;
    }

    /**
     * "Hands-free is on" — and, while the user edits, "…but paused". Whether speech
     * will be auto-submitted is the single most consequential thing about the mode,
     * so it gets a persistent badge instead of living only in a status sentence that
     * the next background phase can overwrite.
     */
    _buildAutoBadge(): HTMLElement {
        this._autoBadgeEl = span({ class: "badge badge-xs shrink-0 hidden" }) as HTMLElement;
        return this._autoBadgeEl;
    }

    /** Reflect the voice controller's armed/paused state on the badge. */
    _renderAutoBadge(auto: boolean, paused: boolean): void {
        const el = this._autoBadgeEl;
        if (!el) return;
        el.classList.toggle("hidden", !auto);
        el.classList.toggle("badge-primary", auto && !paused);
        el.classList.toggle("badge-warning", auto && paused);
        if (!auto) { el.textContent = ""; return; }
        el.textContent = paused ? _t('handsFreePaused') : _t('handsFreeOn');
        el.title = el.textContent;
    }

    /**
     * The user is working in the composer text. While hands-free is armed that has to
     * stop the microphone: every appended utterance rewrites `value` and pulls the
     * caret to the end, so dictation and a correction fight over the same box. The
     * send (or emptying the box) hands the microphone back — see
     * ChatVoiceController.pauseForEdit / resumeAuto.
     */
    _noteUserEditedDraft({ typed = false }: { typed?: boolean } = {}): void {
        const voice = this._voiceController;
        if (!voice?.isAuto) return;
        if (voice.isPaused) {
            // Cleared the box themselves — nothing left to protect, so resume rather
            // than making them press Send on an empty composer to get the mic back.
            if (typed && !this._inputEl?.value.trim()) voice.resumeAuto();
            return;
        }
        if (!typed && !this._inputEl?.value) return; // a click into an empty box is not an edit
        voice.pauseForEdit();
    }

    /**
     * Status line with a trailing action link (DOM-built, no HTML strings).
     * Used to make actionable states ("no models", "key required") clickable.
     */
    _setStatusAction(text: string, actionText: string, onAction: () => void): void {
        if (!this._statusEl) return;
        this._statusEl.textContent = "";
        this._statusEl.append(
            span(`${text} `),
            a({ class: "link link-primary cursor-pointer", onclick: onAction }, actionText)
        );
        this._statusDirty = true;
    }

    /** Focus the BYOK key management tab in the fullscreen Plugins menu. */
    _openProviderKeysMenu(): void {
        try {
            (globalThis as any).USER_INTERFACE?.AppBar?.Plugins?.openSubmenu?.('vercel-ai-chat-sdk', 'provider-keys');
        } catch (error) {
            console.warn("Failed to open provider keys menu:", error);
        }
    }

    /**
     * The open session was held with a provider the registry no longer has — a
     * bring-your-own-key instance lost on restart, or a provider plugin since
     * disabled. The transcript stays readable; only sending needs a provider.
     */
    _activeSessionProviderMissing(): boolean {
        const activeId = this.chatService?.getActiveSessionId?.();
        if (!activeId) return false;
        return this._sessions.some((s) => s.id === activeId && s.providerUnavailable === true);
    }

    _isReady(): boolean {
        if (!this._providerId || !this.chatService) return false;
        const provider = this.chatService.getProvider(this._providerId);
        if (!provider) return false;
        if (this._activeSessionProviderMissing()) return false;
        const loginState = this.chatService.getLoginState(this._providerId);
        if (loginState.requiresLogin && !loginState.authenticated) return false;
        const hasModel = !!this._modelId || this._models.length > 0;
        if (!hasModel) return false;
        return this._consentConfigured;
    }

    _updateInputState({ keepStatus = false }: { keepStatus?: boolean } = {}): void {
        const ready = this._isReady();
        if (this._inputEl) this._inputEl.disabled = !ready;
        if (this._inputOverlayEl) this._inputOverlayEl.classList.toggle("hidden", ready || this._isRunning);
        // A Stop already asked for cannot be asked for again — the button says so instead of
        // silently swallowing the clicks until the in-flight step settles.
        // Sending is held while sessions load (the send would only queue behind them anyway) —
        // now visibly, instead of accepting a click that silently waits.
        if (this._sendBtnEl) this._sendBtnEl.disabled = this._isRunning ? this._stopRequested : (!ready || this._sessionsLoading);
        if (this._sendBtnLabelEl) {
            this._sendBtnLabelEl.textContent = this._isRunning
                ? (this._stopRequested ? _t('stopping') : _t('stop'))
                : _t('send');
        }
        if (this._sendBtnEl) this._sendBtnEl.title = this._isRunning ? _t('stopCurrentResponse') : _t('sendMessage');
        this._attachmentBar?.setDisabled(!ready || this._isRunning || this._busy.has("attachment"));
        this._voiceController?.setState(ready, this._isRunning);
        // Only the list fetch makes the list itself unknown; a hydration is reported on its row.
        this._sessionPicker?.setLoading(this._busy.has("sessions"));
        this._sessionPicker?.setDisabled(!this._providerId || this._isRunning || this._sessionsLoading);
        if (this._modelSelectEl) this._modelSelectEl.disabled = this._isRunning || !this._providerId || !this._models.length;
        if (this._providerSelectEl) this._providerSelectEl.disabled = this._isRunning;
        if (this._personalitySelectEl) this._personalitySelectEl.disabled = this._isRunning;
        if (this._displayModeSelectEl) this._displayModeSelectEl.disabled = this._isRunning;

        if (!keepStatus) {
            if (this._isRunning) {
                this._setStatus(this._stopRequested ? _t('stopping') : _t('waitingForAssistant'));
            } else if (ready && this._sessionsLoading) {
                this._setStatus(_t('loadingSessions'));
            } else if (!this._providerId && this._busy.has("boot")) {
                // Boot auto-selects the remembered provider — "select a provider" would be a lie.
                this._setStatus(_t('starting'));
            } else if (!this._providerId) {
                this._setStatus(_t('selectProviderToStart'));
            } else if (!ready && this._activeSessionProviderMissing()) {
                this._setStatus(_t('sessionProviderUnavailableHint'));
            } else if (!ready) {
                const loginState = this.chatService.getLoginState(this._providerId);
                if (loginState.requiresLogin && !loginState.authenticated) {
                    this._setStatus(loginState.configured
                        ? _t('loginRequired')
                        : this._loginUnavailableMessage(loginState));
                } else {
                    this._setStatus(_t('reviewSettingsBeforeChatting'));
                }
            } else if (this.chatService.getActiveSessionId()) {
                this._setStatus(_t('ready'));
            } else {
                this._setStatus(_t('readyStartOrSend'));
            }
            // This text is derived, not authored — a busy phase ending may replace it freely.
            this._statusDirty = false;
        }
        // The dot is derived from the panel, EXCEPT while the microphone owns the
        // state: listening/processing/held/paused are the voice controller's to set
        // and a turn-state refresh must not overwrite them.
        const voice = this._voiceController;
        if (this._isRunning) this._setStatusState("thinking");
        else if (!voice?.isListening && !voice?.isAuto && !voice?.hasHeldText) {
            this._setStatusState(ready ? "ready" : "idle");
        }
        this._updateAttachmentCapabilityState();
    }

    /**
     * Invoked when the user clicks the chat input while it is disabled because the
     * provider is not fully set up. Opens whichever step is still pending — provider
     * selection, login, or the consent/settings dialog — so the user knows what to
     * complete before chatting.
     */
    _promptCompleteSetup(): void {
        if (this._isRunning || this._isReady() || !this.chatService) return;

        // 1) No provider selected yet — guide the user to the provider picker.
        const provider = this._providerId ? this.chatService.getProvider(this._providerId) : null;
        if (!provider) {
            this._setStatus(_t('selectProviderToStart'));
            this._providerSelectEl?.focus();
            try { (this._providerSelectEl as any)?.showPicker?.(); } catch (_) {}
            return;
        }

        // 2) Login required but not authenticated yet. A context nobody claims
        // cannot be logged into at all — say so instead of opening a login flow
        // that can only fail.
        const loginState = this.chatService.getLoginState(this._providerId!);
        if (loginState.requiresLogin && !loginState.authenticated) {
            if (loginState.configured) void this._handleLoginClick();
            else this._setStatus(this._loginUnavailableMessage(loginState));
            return;
        }

        // 3) Provider returned no usable models — most often a missing API key.
        // Take the user straight to the BYOK key management tab and leave a
        // clickable status behind for when they close it.
        if (!this._modelId && !this._models.length) {
            this._setStatusAction(
                _t('providerNoModels'),
                _t('openProviderKeys'),
                () => this._openProviderKeysMenu()
            );
            this._openProviderKeysMenu();
            return;
        }

        // 4) Consent/settings not reviewed yet — open the settings dialog.
        if (!this._consentConfigured) {
            this._openSettingsDialog();
            return;
        }
    }

    /**
     * A provider demands login but no auth module claims its context — a
     * deployment error the user cannot act on. Renders the operator-facing hint
     * and warns ONCE per provider (this runs on every state refresh).
     */
    _loginUnavailableMessage(state: { contextId: string | null }): string {
        const context = state.contextId || _t('loginContextUnnamed');
        if (this._providerId && !this._loginUnavailableWarned.has(this._providerId)) {
            this._loginUnavailableWarned.add(this._providerId);
            console.warn(
                `ChatPanel: provider '${this._providerId}' requires login for auth context '${context}', ` +
                `but no auth module claims it. Load an auth module that declares this context ` +
                `(e.g. modules.oidc-client-ts / oidc-server-ts / saml-auth with permaLoad), or set the ` +
                `provider plugin's ENV authMode to "none".`
            );
        }
        return _t('loginUnavailable', { context });
    }

    _updateLoginButtonState(): void {
        if (!this._loginBtn || !this.chatService) return;

        if (!this._providerId) {
            // No provider chosen yet — there is nothing to log into, so keep the
            // button hidden rather than showing a disabled login affordance.
            this._loginBtn.setExtraProperty("disabled", "disabled");
            this._loginBtn.toggleClass("hidden", "hidden", true);
            return;
        }

        const provider = this.chatService.getProvider(this._providerId);
        if (!provider) {
            // Provider list not resolved yet — hide until we know its auth mode.
            this._loginBtn.disabled = true;
            this._loginBtn.toggleClass("hidden", "hidden", true);
            return;
        }

        const loginState = this.chatService.getLoginState(this._providerId);
        // Degrade closed: no login needed, or the context nobody claims (login
        // could only throw). Chat itself stays blocked in the latter case —
        // _isReady() is unchanged — and the status explains why.
        if (!loginState.requiresLogin || !loginState.configured) {
            this._loginBtn.disabled = true;
            this._loginBtn.toggleClass("hidden", "hidden", true);
            return;
        }

        this._loginBtn.setExtraProperty("disabled", false as any);
        this._loginBtn.toggleClass("hidden", "hidden", loginState.authenticated);
    }

    /**
     * Three-way scripting-access posture radios. Selecting a preset re-derives all grants; "Custom"
     * reveals the per-namespace list below. Mirrors ChatModule.getScriptConsentMode/setScriptConsentMode.
     */
    _buildConsentModeRadios(): HTMLElement {
        this._scriptConsentModeRadios = new Map();
        const chatModule = this.chat;

        const mkOption = (mode: ScriptConsentMode, labelKey: string, descKey: string) => {
            const radio = input({
                type: "radio",
                name: "chat-consent-mode",
                class: "radio radio-sm mt-0.5",
                value: mode,
                onchange: (e: Event) => {
                    if (!(e.target as HTMLInputElement).checked) return;
                    chatModule?.setScriptConsentMode?.(mode);
                    this.refreshScriptConsent();
                }
            }) as HTMLInputElement;
            this._scriptConsentModeRadios.set(mode, radio);
            return label(
                { class: "flex flex-row items-start gap-2 cursor-pointer" },
                radio,
                div(
                    { class: "flex flex-col" },
                    span(_t(labelKey)),
                    span({ class: "text-[11px] text-base-content/70" }, _t(descKey))
                )
            );
        };

        return div(
            { class: "flex flex-col gap-2 pb-2 mb-1" },
            span(
                { class: "text-[11px] text-base-content/80 mb-1" },
                _t('consentModeIntro')
            ),
            mkOption('all-but-sensitive', 'consentModeAllButPatient', 'consentModeAllButPatientDesc'),
            mkOption('all', 'consentModeAll', 'consentModeAllDesc'),
            mkOption('custom', 'consentModeCustom', 'consentModeCustomDesc'),
        );
    }

    _buildSettingsContent(): HTMLElement {
        const scriptConsentList = div({
            class: "flex flex-col gap-2 max-h-48 overflow-y-auto pr-1 border border-base-200 rounded p-2",
            "data-script-consent-list": ""
        });
        this._scriptConsentListEl = scriptConsentList as HTMLElement;

        const applyBtn = new Button(
            {
                size: Button.SIZE.SMALL,
                type: Button.TYPE.PRIMARY,
                extraClasses: { base: "btn btn-sm" },
                extraProperties: { title: _t('saveSettings') },
                onClick: () => { void this._applySettingsAndContinue(); },
            },
            new PhIcon({ name: "ph-check" }).create(),
            span(_t('save'))
        ).create();

        return div(
            { class: "w-full max-w-lg p-4 flex flex-col gap-4" },
            div(
                { class: "flex items-center justify-between gap-2" },
                div(
                    { class: "flex items-center gap-2" },
                    new PhIcon({ name: "ph-shield-check" }).create(),
                    span({ class: "font-semibold text-lg" }, _t('consentSettingsTitle'))
                )
            ),
            span(
                { class: "text-[11px] text-base-content/80" },
                _t('settingsDescription')
            ),
            fieldset(
                { class: "fieldset" },
                legend({ class: "fieldset-legend" }, _t('personality')),
                this._personalitySelectEl || div()
            ),
            fieldset(
                { class: "fieldset" },
                legend({ class: "fieldset-legend" }, _t('display')),
                this._displayModeSelectEl || div()
            ),
            fieldset(
                { class: "fieldset" },
                legend({ class: "fieldset-legend" }, _t('consentModeLegend')),
                this._buildConsentModeRadios(),
                scriptConsentList
            ),
            div({ class: "flex items-center justify-end gap-2" }, applyBtn)
        ) as HTMLElement;
    }

    /** Last provider id a change chain was started for (re-entry guard). */
    _providerChangeStarted: string | null = null;
    /** The boot-time provider chain, awaited to decide when the panel has finished starting. */
    _providerBootstrap: Promise<void> | null = null;

    async _onProviderChange(providerId: string): Promise<void> {
        const next = providerId || null;
        // Re-entry guard: during init, bootstrap and every provider-plugin
        // registration each call refreshProviders; without this, duplicate calls
        // re-ran the whole destructive chain (clear messages, listModels, session
        // reload) for the provider that is already selected.
        if (next !== null && next === this._providerId && this._providerChangeStarted === next) return;
        this._providerChangeStarted = next;
        // The chain tears the transcript down and re-fetches models — several seconds of work the
        // user only saw as an inexplicably empty panel.
        return this._withBusy("provider", 'switchingProvider', () => this._applyProviderChange(providerId));
    }

    async _applyProviderChange(providerId: string): Promise<void> {
        this._providerId = providerId || null;
        // A discovery failure belongs to the provider that produced it; carrying
        // its band (and its Retry) into the next provider would retry the wrong
        // thing. _refreshModelsForCurrentProvider re-raises it if it still applies.
        this.setPanelNotice(null, 'models');
        // Same ownership rule: both model bands describe THIS provider's catalogue and session.
        this.setPanelNotice(null, 'model-substituted');
        this.setPanelNotice(null, 'model-divergence');
        // Remember the last-used provider so it auto-selects on the next load.
        if (providerId) this.chat?.rememberProviderId?.(providerId);
        this.chatService.setActiveSessionId(null);
        this._sessions = [];
        this._modelId = null;
        this.clearMessages();
        this._sessionPicker?.setSessions([], null);
        this._updateSessionTitle(null);
        this._updateLoginButtonState();
        this._updateSessionPickerState();
        await this._refreshModelsForCurrentProvider();

        if (!providerId) {
            this._consentConfigured = false;
            this._setStatus(_t('selectProviderToStart'));
            this._updateInputState();
            this._updateSessionPickerState();
            return;
        }

        const provider = this.chatService?.getProvider(providerId);
        if (!provider) {
            this._consentConfigured = false;
            this._setStatus(_t('unknownProvider'));
            this._updateInputState();
            this._updateSessionPickerState();
            return;
        }

        const loginState = this.chatService.getLoginState(providerId);

        if (loginState.requiresLogin && !loginState.authenticated) {
            this._consentConfigured = false;
            this._setStatus(loginState.configured
                ? _t('providerSelectedLogInFirst')
                : this._loginUnavailableMessage(loginState));
            this._updateInputState();
            this._updateSessionPickerState();
            return;
        }

        this._updateSessionPickerState();
        this._proceedAfterProviderReady();
    }

    /**
     * Provider is selected + authenticated. If the local user's consent is remembered (auto-approved
     * from cache), skip the greeting and go straight to ready; otherwise open the consent dialog.
     */
    _proceedAfterProviderReady(): void {
        if (this.chat?.hasAutoApprovedConsent?.()) {
            this._consentConfigured = true;
            this._updateConsentPill();
            // Sessions load right away: listing and hydration read stored rows only, never the
            // scripting manifest. The boot-time scripting baseline (plugin namespace registration)
            // gates *sends* instead, inside chatService.sendMessage -> awaitReadyForSend, so the
            // first turn's manifest is still complete.
            const sessionsBusy = this._busy.begin("sessions", 'loadingSessions');
            this._sessionsReady = Promise.resolve(this._refreshSessionsForCurrentProvider?.({ autoLoadLatest: true }))
                .catch((error) => console.error("Failed to load chat sessions:", error))
                .finally(() => {
                    this._busy.end(sessionsBusy);
                    if (!this._sessionsLoading) this._sessionsReady = null;
                    this._updateInputState({ keepStatus: this._isRunning });
                    this._updateSessionPickerState();
                });
            this._updateInputState();
            this._updateSessionPickerState();
            return;
        }
        this._consentConfigured = false;
        this._openSettingsDialog();
    }

    async _handleLoginClick(): Promise<void> {
        if (!this._providerId || !this.chatService) return;
        const provider = this.chatService.getProvider(this._providerId);
        if (!provider) return;

        const busy = this._busy.begin("login", 'loggingIn');
        try {
            this._loginBtn?.toggleClass?.("loading", "loading", true);
            await this.chatService.login(this._providerId);
            this._busy.end(busy);
            this._setStatus(_t('loginSuccessful'));
            this._proceedAfterProviderReady();
        } catch (err) {
            console.error("ChatPanel login failed:", err);
            this._consentConfigured = false;
            this._closeSettingsDialog();
            this._setStatus(_t('loginFailed'));
        } finally {
            this._busy.end(busy);
            this._loginBtn?.toggleClass?.("loading", "loading", false);
            this._updateInputState({ keepStatus: true });
            this._updateLoginButtonState();
        }
    }

    /**
     * A BYOK key was saved/removed for `providerId`. If it is the selected
     * provider, re-derive the whole ready state: refresh models, and when the
     * consent posture is already settled (granted this session or remembered),
     * enable the input without forcing the user back through the consent dialog.
     */
    async onProviderKeysChanged(providerId: string): Promise<void> {
        if (!this.chatService || this._providerId !== providerId) return;
        await this._refreshModelsForCurrentProvider();
        if (!this._models.length) {
            this._updateInputState();
            return;
        }
        if (!this._consentConfigured && this.chat?.hasAutoApprovedConsent?.()) {
            // Consent was remembered but the panel never reached the ready flow
            // because the provider had no models at selection time — finish it now.
            this._proceedAfterProviderReady();
            return;
        }
        // Consent already configured this session (or still pending — then the
        // input overlay keeps guiding the user). Recompute enablement + status.
        this._updateInputState();
    }

    /**
     * When the selected provider failed to produce models because nobody has
     * configured a key anywhere, surface an actionable hint instead of the
     * generic failure status. Key management itself lives in the fullscreen
     * plugin-settings menu (ProviderKeysPanel). Best-effort — never throws.
     */
    _showNeedsKeyHint(): void {
        this._setStatusAction(
            _t('providerKeyRequiredStatus'),
            _t('openProviderKeys'),
            () => this._openProviderKeysMenu()
        );
    }

    /**
     * Whether a failure was the request being REFUSED rather than the upstream
     * answering badly.
     *
     * Kept as a static so existing call sites are untouched; the rule itself lives in
     * `shared/errors.ts` because the managed-registration path decides whether to RETRY
     * on the same predicate, and those two must not drift.
     */
    static _isAuthError(error: unknown): boolean {
        return isAuthError(error);
    }

    async _maybeShowNeedsKeyHint(): Promise<void> {
        if (!this._providerId || !this.chatService) return;
        try {
            const status = await this.chatService.getProviderUserSecretsStatus(this._providerId);
            if (status?.needsKey) this._showNeedsKeyHint();
        } catch (_) {
            // Status is a hint only; the generic failure state already renders.
        }
    }

    _openSettingsDialog(): void {
        this.chat?.refreshScriptConsentFromManager?.();
        this.refreshScriptConsent();

        if (!this._settingsContentEl) return;

        if (!this._settingsModal) {
            this._settingsModal = new (globalThis as any).UI.Modal({
                header: null,
                body: this._settingsContentEl,
                footer: null,
                width: "min(560px, 92vw)",
                isBlocking: true,
                allowClose: true,
                allowResize: false,
                destroyOnClose: false,
                onClose: () => {
                    // keep instance/content for reuse
                },
            });

            USER_INTERFACE.addHtml(this._settingsModal, "vercel-ai-chat-sdk");
        } else if (!this._settingsModal.root?.parentNode) {
            USER_INTERFACE.addHtml(this._settingsModal, "vercel-ai-chat-sdk");
        }

        this._settingsModal.open();
    }

    _closeSettingsDialog(): void {
        this._settingsModal?.close?.();
    }

    async _applySettingsAndContinue(): Promise<void> {
        this._consentConfigured = true;
        // Persist the approved posture locally (with expiry) so the user is auto-approved next time.
        this.chat?.markConsentApproved?.();
        this._updateConsentPill();
        this._closeSettingsDialog();
        this._updateInputState();
        this._updateSessionPickerState();
        await this._refreshSessionsForCurrentProvider({ autoLoadLatest: true });
    }

    async _refreshSessionsForCurrentProvider({ autoLoadLatest = false }: { autoLoadLatest?: boolean } = {}): Promise<void> {
        if (!this._providerId || !this.chatService) {
            this._sessions = [];
            this._sessionPicker?.setSessions([], null);
            this._sessionPicker?.setDisabled(true);
            this._updateSessionTitle(null);
            return;
        }

        // A turn owns the message list and the send delta while it runs: auto-hydrating underneath
        // it would replace both with pre-turn server state. The post-turn refresh (autoLoadLatest
        // false) is the one that legitimately runs with _isRunning still set. Transcript-only mode
        // owns the list the same way — live dictation appends with no _isRunning to guard them, so
        // a provider-ready/keys refresh mid-dictation would wipe not-yet-persisted bubbles.
        if (autoLoadLatest && (this._isRunning || this._transcriptOnly)) return;

        const sessionsBusy = this._busy.begin("sessions", 'loadingSessions');

        try {
            const sessions = await this.chatService.listSessions(this._providerId);
            this._sessions = sessions;

            const currentActive = this.chatService.getActiveSessionId();
            const active = currentActive && sessions.some((s) => s.id === currentActive)
                ? currentActive
                : null;

            this._sessionPicker?.setSessions(sessions, active);

            if (active) {
                await this._loadSession(active);
                return;
            }

            if (autoLoadLatest && sessions.length) {
                await this._loadSession(sessions[0]!.id);
                return;
            }

            this.chatService.setActiveSessionId(null);
            this._sessionPicker?.setActiveSession(null);
            this._updateSessionTitle(null);
            this.clearMessages();
            this._setStatus(_t('readyStartOrChoose'));
        } catch (error) {
            console.error("Failed to refresh sessions:", error);
            this._setStatus(_t('failedToLoadSessions'));
        } finally {
            this._busy.end(sessionsBusy);
            this._updateSessionPickerState();
        }
    }

    /**
     * Lightweight post-turn refresh. Pulls ONLY the session list (for a freshly
     * generated title + recency ordering) and updates the picker + title header.
     * Deliberately does NOT re-hydrate the active transcript or re-fetch models the
     * way `_refreshSessionsForCurrentProvider` does — the panel already holds the
     * authoritative `_messages` it just appended, so the old post-turn full
     * `getSession` hydration + `listModels` were pure per-turn overhead. The just-completed
     * turn already folded its returned session (fresh title + recency) into the
     * listSessions cache (`_upsertSessionInCache`), so a plain cached `listSessions` serves
     * the update with no server round-trip — no `fresh:true` per turn.
     */
    async _syncSessionListForCurrentProvider(): Promise<void> {
        if (!this._providerId || !this.chatService) return;
        try {
            const sessions = await this.chatService.listSessions(this._providerId);
            this._sessions = sessions;
            const activeId = this.chatService.getActiveSessionId();
            const active = activeId && sessions.some((s) => s.id === activeId) ? activeId : null;
            this._sessionPicker?.setSessions(sessions, active);
            this._updateSessionTitle(sessions.find((s) => s.id === active) || null);
            this._updateSessionCount();
        } catch (error) {
            console.error("Failed to sync session list:", error);
        }
    }

    _isHiddenInternalMessage(message: ChatMessage | null | undefined): boolean {
        const metadata = (message as any)?.metadata || {};
        return metadata.hiddenFromChatUi === true || metadata.internalSource === 'script-runtime';
    }

    _getVisibleMessages(messages: ChatMessage[]): ChatMessage[] {
        return (messages || []).filter((message) => !this._isHiddenInternalMessage(message));
    }

    _pushInternalMessage(message: ChatMessage): void {
        this._messages.push(message);
        this._messageList?.addMessage(message);
    }

    _truncateInternalText(value: string, limit = 4000): string {
        if (value.length <= limit) return value;
        return `${value.slice(0, limit)}\n\n[truncated to ${limit} characters by chat panel]`;
    }

    _stripAssistantReasoning(text: string): string {
        return String(text || "")
            .replace(/<think>[\s\S]*?<\/think>/gi, "")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
    }

    _oneLineErrorSummary(text: string): string {
        const firstLine = String(text || "").split(/\r?\n/, 1)[0]?.trim() || _t('repeatedScriptFailuresShort');
        return firstLine.length > 220 ? firstLine.slice(0, 217) + "…" : firstLine;
    }

    // Library-noise: getSchema()/getVisualizations() trip the FlexRenderer "published examples
    // failed validation" path on every call — the renderer refuses to publish its config schema
    // because its own bundled examples disagree with it. Not the assistant's fault, so it must not
    // burn the failure budget. Matching on the message is coupling to a library error string, and
    // is exactly the kind of thing that breaks on the next bump; recorded in UPSTREAM.md, and this
    // guard goes when the library warns instead of throwing.
    _isLibraryNoiseScriptFailure(executionMessage: ChatMessage | null | undefined): boolean {
        const message = String(
            (executionMessage as any)?.metadata?.scriptError?.message ||
            (executionMessage as any)?.content ||
            ""
        );
        return /published examples failed validation/i.test(message);
    }

    /**
     * Read the transport override for the next send. The one-shot flag is cleared; the session
     * latch is not — once the connection has damaged this session's output twice, every further
     * step goes out on the fence surface.
     */
    _consumeScriptTransportOverride(): 'fence' | undefined {
        if (this._transportFenceLatched) return 'fence';
        if (!this._forceFenceTransport) return undefined;
        this._forceFenceTransport = false;
        return 'fence';
    }

    /** Report the observed damage to the server once, so the latch outlives this panel instance. */
    _consumeTransportDamage(): string | undefined {
        if (!this._pendingTransportDamage) return undefined;
        const damage = this._pendingTransportDamage;
        this._pendingTransportDamage = null;
        return damage;
    }

    /** The census-derived damage phrase of a failed step, when its text arrived broken. */
    _censusDamageOf(executionMessage: ChatMessage | null | undefined): string | undefined {
        const census = (executionMessage as any)?.metadata?.scriptError?.census as BracketCensus | undefined;
        return census ? describeCensusDamage(census) : undefined;
    }

    /**
     * The script text lost a whole character class in transit — not something a model produces,
     * and not something re-asking the same surface can fix.
     */
    _isTransportCorruption(executionMessage: ChatMessage | null | undefined): boolean {
        return (executionMessage as any)?.metadata?.scriptError?.kind === 'transport-corruption';
    }

    /**
     * Told to the model when the script surface itself looks unreliable. Every instruction is
     * derived from what was observed — no provider is named and nothing is hardcoded per model.
     */
    _buildTransportEscalationDirective(executionMessage: ChatMessage | null | undefined, latched = false): string {
        const damage = this._censusDamageOf(executionMessage);
        const lines = [
            latched
                ? "Tool calling is disabled for the REST OF THIS CONVERSATION: emit code as one plain " +
                  "```xopat-script fenced block, keep it under ~20 lines, and split larger work across steps."
                : "Tool calling is disabled for the next turn: emit the code as one plain ```xopat-script fenced block, " +
                  "keep it under ~20 lines, and split larger work across steps.",
        ];
        if (damage) {
            lines.push(
                `The transport is damaging your output (${damage}). Until it recovers, avoid the affected syntax — ` +
                "prefer destructuring, `.at(-1)`, or a named helper variable over index access, and avoid deeply nested literals."
            );
        }
        if (latched) {
            lines.push(
                "This has now happened more than once here, so it is not a one-off: build big objects from small " +
                "named parts across separate statements rather than one nested literal, and never re-type a value " +
                "the runtime already accepted — reuse what it returned."
            );
        }
        return lines.join("\n");
    }

    /** Stop scripting, answer with what is already known. Shared by the step cap and the loop guard. */
    _buildFinalAnswerDirective(reason: "step-cap" | "identical-repeat", steps?: number): string {
        if (reason === "identical-repeat") {
            return "You produced the same script twice in a row; the runtime has nothing further to add. " +
                "Answer the user with what you already have, or ask one clarifying question.";
        }
        return `Execution stopped after reaching the current limit of ${steps} script steps. ` +
            "Finish with a final user-facing answer without more scripting.";
    }

    _makeHiddenInternalMessage(role: "user" | "assistant", text: string, metadata: Record<string, unknown> = {}): ChatMessage {
        return {
            role,
            content: text,
            parts: [{
                type: "host-feedback",
                text,
            } as any],
            metadata: {
                hiddenFromChatUi: true,
                ...metadata,
            } as any,
            createdAt: new Date(),
        };
    }

    _createAssistantScriptPlaceholder(reply: ChatMessage): ChatMessage {
        const fallback = "Prepared a viewer automation step from the current request and prior runtime feedback.";
        const extracted = this.chat?.extractAssistantTextWithoutScript?.(reply) || "";
        const stripped = this._stripAssistantReasoning(extracted);
        const hasRealProse = !!stripped;
        const text = this._truncateInternalText(stripped || fallback, 800);

        return {
            role: "assistant",
            content: text,
            parts: [{ type: "text", text }],
            metadata: hasRealProse ? {} as any : {
                hiddenFromChatUi: true,
                internalSource: "assistant-script-placeholder",
            } as any,
            createdAt: reply.createdAt || new Date(),
        };
    }

    /**
     * How a failed step failed. Drives both the feedback shape and the retry ladder — a script
     * that never parsed needs the received bytes, not API signatures.
     */
    _scriptFailureKind(executionMessage: ChatMessage | null | undefined): "malformed-script" | "library-noise" | "runtime" {
        const kind = (executionMessage as any)?.metadata?.scriptFailureKind;
        if (kind === "malformed-script") return "malformed-script";
        if (this._isLibraryNoiseScriptFailure(executionMessage)) return "library-noise";
        return "runtime";
    }

    /**
     * @param outputTruncated The reply carrying this script was cut off — at the output limit,
     *   or mid tool-call payload. Decides the ONE instruction that matters: a script damaged in
     *   transport must be re-emitted verbatim, a script that was never finished must be made
     *   smaller. Telling the model the wrong one costs the whole step, every step, because it
     *   truncates again at the same place.
     */
    _buildScriptFailureFeedback(
        executionMessage: ChatMessage, script?: string, outputTruncated = false
    ): ChatMessage {
        const metadata = (executionMessage as any)?.metadata || {};
        const structured = metadata?.scriptError || null;
        const coupling = structured?.couplingViolation || null;
        const ajvErrors = Array.isArray(structured?.ajvErrors) ? structured.ajvErrors : [];
        const details: string[] = [];

        if (coupling) {
            details.push(`coupling: ${coupling.coupling || "unknown"}`);
            if (coupling.layerType) details.push(`layerType: ${coupling.layerType}`);
            if (coupling.layerPath) details.push(`layerPath: ${coupling.layerPath}`);
            if (coupling.expected !== undefined) details.push(`expected: ${JSON.stringify(coupling.expected)}`);
            if (coupling.actual !== undefined) details.push(`actual: ${JSON.stringify(coupling.actual)}`);
            if (Array.isArray(coupling.controls) && coupling.controls.length) {
                details.push(`controls: ${JSON.stringify(coupling.controls)}`);
            }
        }

        if (ajvErrors.length) {
            details.push(`ajvErrors: ${JSON.stringify(ajvErrors)}`);
        }

        // Exact signatures of every API method the failing script referenced
        // (consent-filtered host data) — lets the model correct the call in one
        // retry instead of a describeScriptingApi round-trip.
        const referenced = Array.isArray(structured?.referencedSignatures) ? structured.referencedSignatures : [];
        const signatureLines: string[] = [];
        for (const entry of referenced) {
            if (!entry?.namespace || !entry?.method) continue;
            if (entry.found === false) {
                if (entry.reason === "not-consented") {
                    // Opposite reaction to "does not exist": the method is real, so
                    // abandoning it for the rest of the session is the wrong lesson.
                    signatureLines.push(
                        `- ${entry.namespace}.${entry.method}: exists, but this session is not granted the ` +
                        `\`${entry.namespace}\` namespace — do not retry it; tell the user it must be enabled.`
                    );
                    continue;
                }
                // The right verb on the wrong namespace is the common case; naming the
                // owner is the difference between one corrected call and three retries.
                const owners = Array.isArray((entry as any).availableOn) ? (entry as any).availableOn : [];
                if (owners.length) {
                    const where = owners
                        .map((o: any) => `${o.namespace}.${o.tsSignature || `${entry.method}(…)`}`)
                        .join(" or ");
                    signatureLines.push(
                        `- ${entry.namespace}.${entry.method}: DOES NOT EXIST on \`${entry.namespace}\` — ` +
                        `it is ${where}. Call it there.`
                    );
                    continue;
                }
                signatureLines.push(`- ${entry.namespace}.${entry.method}: DOES NOT EXIST — do not retry it.`);
                continue;
            }
            const signature = entry.tsSignature
                || `${entry.method}(${(entry.params || []).map((p: any) => `${p?.name}: ${p?.type}`).join(", ")}) => ${entry.returns || "void"}`;
            const description = entry.description ? ` — ${entry.description}` : "";
            const declaration = entry.tsDeclaration ? `\n  TS: ${entry.tsDeclaration}` : "";
            signatureLines.push(`- ${entry.namespace}.${signature}${description}${declaration}`);
        }

        const kind = this._scriptFailureKind(executionMessage);
        const receivedScript = String(script ?? (executionMessage as any)?.parts?.find?.(
            (p: any) => p?.type === "script-result" && typeof p?.script === "string")?.script ?? "");
        const census: BracketCensus | null = structured?.census
            || (receivedScript ? bracketCensus(receivedScript) : null);

        // What the runtime actually received, always — corruption that surfaced as a runtime
        // error (a dropped character inside a string, say) is invisible without it.
        const receiptLine = census
            ? `Received script: ${census.chars} chars, ${census.lines} lines; brackets ` +
              `()=${census.paren.open}/${census.paren.close} []=${census.square.open}/${census.square.close} ` +
              `{}=${census.curly.open}/${census.curly.close}.`
            : null;

        // The bytes themselves. Without this the model corrects code it never wrote: it sees a
        // syntax error about a script that left its side intact, so it re-emits it unchanged.
        let corruptionBlock: string | null = null;
        if (kind === "malformed-script" && receivedScript) {
            const damage = census ? describeCensusDamage(census) : undefined;
            // Truncation and corruption produce the SAME census (unbalanced brackets) and demand
            // opposite corrections, so the verdict comes from the reply's own truncation flags —
            // never from the bracket counts, which cannot tell the two apart.
            const verdict = outputTruncated
                ? "Your reply was CUT OFF before the script finished — the closing brackets were " +
                  "never generated. This is not a transport fault and re-emitting the same script " +
                  "will truncate at the same place. Emit a SHORTER script: one step per turn, " +
                  "build large structures (questionnaires, tours) across several turns, and keep " +
                  "prose to a sentence so the budget goes to the code."
                : damage
                    ? `${damage.charAt(0).toUpperCase()}${damage.slice(1)}. Your code did not arrive intact — this is a transport fault, not a logic error. Re-emit the SAME logic; do not "fix" it.`
                    : "Re-emit the script; if it keeps arriving broken, emit a shorter one.";
            corruptionBlock = [
                outputTruncated
                    ? "The runtime received these bytes — an INCOMPLETE PREFIX of your script — and did NOT run them (verbatim, line-numbered):"
                    : "The runtime received EXACTLY these bytes and did NOT run them (verbatim, line-numbered):",
                "---",
                // Corruption is best read at the first imbalance; truncation is best read at the
                // END, which is the only place that tells the model where its budget ran out.
                numberedExcerpt(receivedScript, {
                    aroundLine: outputTruncated
                        ? (census?.lines ?? null)
                        : (census?.firstImbalanceLine ?? null),
                }),
                "---",
                verdict,
            ].join("\n");
        }

        const incomingParts = Array.isArray(executionMessage.parts) ? executionMessage.parts : [];
        const visibleScriptResultParts = incomingParts.filter((p: any) => p?.type === "script-result");

        // The script-result part travels alongside this message and the server renders it as
        // `[script-error] <text>`. Repeating the same sentence here doubles it in the model's
        // input for no added information, so only restate it when there is no such part (the
        // thrown-before-execution path).
        const errorText = executionMessage.content || "Script execution failed.";
        const errorAlreadySent = visibleScriptResultParts.some((p: any) => p?.text === errorText);

        // A script that never parsed does not need API signatures: they answer "is this call
        // right?", which is not the question, and their trailing "correct the call" instruction
        // directly contradicts the "re-emit the SAME logic" the corruption block just gave.
        const wantsSignatures = kind !== "malformed-script" && signatureLines.length > 0;

        const feedbackText = [
            "Script execution failed.",
            errorAlreadySent ? null : `Error: ${errorText}`,
            receiptLine,
            corruptionBlock,
            details.length ? `Structured details:\n${details.join("\n")}` : null,
            wantsSignatures
                ? `Exact signatures of the API methods your script referenced:\n${signatureLines.join("\n")}`
                : null,
            kind === "malformed-script"
                ? null
                : wantsSignatures
                    ? "Correct the call using the signatures above. If required information is still missing, ask a brief clarification question."
                    : "Do not guess field names or methods. Use only fields explicitly shown in the allowed API. If required information is missing, ask a brief clarification question.",
        ].filter(Boolean).join("\n");

        return {
            role: "tool",
            content: feedbackText,
            parts: [
                ...visibleScriptResultParts,
                { type: "host-feedback", text: feedbackText } as any,
            ],
            metadata: {
                scriptError: structured,
                scriptFailureKind: kind,
            } as any,
            createdAt: new Date(),
        };
    }

    /**
     * Hydrate `sessionId` into the panel. Returns the session on success, or null when the
     * load failed or was superseded — external callers (ChatModule.openSession) need to tell
     * those apart, while the UI call sites simply ignore the value.
     *
     * `showChatView` (default true) is what a UI click wants: pick a session, read it. A
     * headless consumer re-attaching to its own session passes false so the user's current
     * view is left alone — the session still becomes the live one either way.
     */
    async _loadSession(sessionId: string, options: { showChatView?: boolean } = {}): Promise<ChatSession | null> {
        // Hydration replaces the whole message list, so a load that has been superseded (provider
        // switched, another session picked, a new session created) must never apply its result.
        const epoch = ++this._sessionLoadEpoch;
        // Until now this ran completely silently: the previous session's transcript stayed on
        // screen and the picker stayed clickable, so a slow hydration looked like a dead click.
        const busy = this._busy.begin("session-load", 'loadingSession');
        this._sessionPicker?.setBusySession(sessionId);
        this._messageList?.setLoading(true);

        try {
            const hydration = await this.chatService.loadSession(sessionId);
            if (epoch !== this._sessionLoadEpoch) return null;

            this._messages = (hydration.messages || []).map((m) => ({ ...m, createdAt: m.createdAt || new Date() }));
            // Re-apply transcript appends the server snapshot does not contain yet
            // (their persist failed or is still in flight) — hydration must never
            // wipe a message the user watched land in the chat.
            this._unpersistedAppends = this._unpersistedAppends.filter((e) => {
                if (e.sessionId && e.sessionId !== hydration.session.id) return true; // other session — keep tracking
                if (this._messages.some((m) => m.id && m.id === e.message.id)) return false; // converged into the store
                this._messages.push(e.message);
                return true;
            });
            this._messageList?.setMessages(this._messages);
            this._sessionPicker?.setActiveSession(hydration.session.id);
            this._updateSessionTitle(hydration.session);
            this._emit("session-changed", {
                sessionId: hydration.session.id,
                session: hydration.session,
                reason: "loaded",
            });
            this._emit("messages-changed", {
                sessionId: hydration.session.id,
                messages: this._messages.slice(),
                change: "replace",
            });

            if (hydration.session.personalityId && this.chatService.getPersonality(hydration.session.personalityId)) {
                this._personalityId = hydration.session.personalityId;
                this.chatService.setPersonality(hydration.session.personalityId);
                if (this._personalitySelectEl) this._personalitySelectEl.value = hydration.session.personalityId;
            }

            if (hydration.session.modelId) {
                await this._refreshModelsForCurrentProvider(hydration.session.modelId);
                if (epoch !== this._sessionLoadEpoch) return null;
            }

            if (options.showChatView !== false) this._showChatView();
            this._setStatus(_t('loadedSession', { title: hydration.session.title }));
            return hydration.session;
        } catch (error) {
            console.error("Failed to load session:", error);
            if (epoch === this._sessionLoadEpoch) this._setStatus(_t('failedToLoadSession'));
            return null;
        } finally {
            this._busy.end(busy);
            // A superseded load must not clear the indicators of the one that replaced it — the
            // newer hydration still holds its own entry.
            if (!this._busy.has("session-load")) {
                this._messageList?.setLoading(false);
                this._sessionPicker?.setBusySession(null);
            }
        }
    }

    async _handleSessionSelection(sessionId: string | null): Promise<void> {
        if (!sessionId) {
            this.chatService.setActiveSessionId(null);
            this.clearMessages();
            this._updateSessionTitle(null);
            this._emit("session-changed", { sessionId: null, session: null, reason: "cleared" });
            this._setStatus(_t('readyStartOrChoose'));
            return;
        }
        await this._loadSession(sessionId);
    }

    async _ensureActiveSession(
        options: { showChatView?: boolean; preserveMessages?: boolean } = {}
    ): Promise<string> {
        const { showChatView = true, preserveMessages = false } = options;

        const current = this.chatService.getActiveSessionId();
        if (current) return current;
        if (!this._providerId) throw new Error(_t('selectProviderFirst'));

        const modelId = this._modelId || this._models[0]?.id || (await this.chatService.listModels(this._providerId))[0]?.id;
        if (!modelId) throw new Error(_t('providerReturnedNoModels', { provider: this._providerId }));

        // Creating a session also warms the provider's model capabilities server-side — seconds of
        // work that used to happen before the progress bubble exists, i.e. with no spinner at all.
        const session = await this._withBusy("session-create", 'creatingNewSession', () =>
            this.chatService.createSession({
                providerId: this._providerId,
                modelId,
                personalityId: this._personalityId,
                contextId: this.chatService.getProvider(this._providerId!)?.contextId || null,
                metadata: {
                    viewerContextId: this._getCurrentViewerContextId(),
                },
            }));

        this.adoptCreatedSession(session, { showChatView, preserveMessages, fallbackModelId: modelId });

        this._setStatus(_t('newChatReady'));
        return session.id;
    }

    /**
     * Make a freshly created session the panel's live one.
     *
     * Split out of `_ensureActiveSession` so a session created headlessly
     * (`ChatModule.createSession`) lands in the UI through exactly the same steps — an
     * externally created session must not leave the panel showing a stale transcript or
     * a stale picker selection.
     */
    adoptCreatedSession(
        session: ChatSession,
        options: { showChatView?: boolean; preserveMessages?: boolean; fallbackModelId?: string | null } = {}
    ): void {
        const { showChatView = true, preserveMessages = false, fallbackModelId = null } = options;

        // This session is now the live one; a hydration of the previously intended session must
        // not land on top of it (it would drop the messages this call was told to preserve).
        this._sessionLoadEpoch += 1;

        this._modelId = session.modelId || fallbackModelId || this._modelId;
        if (this._modelSelectEl) this._modelSelectEl.value = this._modelId || "";
        this._sessions = [session, ...this._sessions.filter((s) => s.id !== session.id)];
        this._updateModelDivergenceNotice();
        this._sessionPicker?.setSessions(this._sessions, session.id);
        this._updateSessionTitle(session);
        this._emit("session-changed", { sessionId: session.id, session, reason: "created" });

        if (!preserveMessages) {
            this.clearMessages();
        }

        this._updateSessionPickerState();

        if (showChatView) {
            this._showChatView();
        }
    }

    async _handleNewSession(options: { successStatus?: string } = {}): Promise<void> {
        if (!this._isReady()) {
            this._updateInputState();
            return;
        }

        try {
            this._setStatus(_t('creatingNewSession'));
            this.chatService.setActiveSessionId(null);
            this.clearMessages();
            await this._ensureActiveSession({ showChatView: true });
            this._setStatus(options.successStatus || _t('newSessionCreated'));
        } catch (error) {
            console.error("Failed to create a new session:", error);
            this._setStatus(_t('failedToStartSession'));
        } finally {
            this._updateSessionPickerState();
        }
    }

    async _handleRenameSession(sessionId: string | null): Promise<void> {
        if (!sessionId) return;
        const current = this._sessions.find((s) => s.id === sessionId);
        const nextTitle = window.prompt(_t('renameSessionPrompt'), current?.title || "")?.trim();
        if (!nextTitle) return;

        try {
            await this.chatService.renameSession(sessionId, nextTitle);
            await this._refreshSessionsForCurrentProvider({ autoLoadLatest: false });
            this._sessionPicker?.setActiveSession(sessionId);
            this._updateSessionTitle(this._sessions.find((s) => s.id === sessionId) || null);
            this._setStatus(_t('sessionRenamed'));
        } catch (error) {
            console.error("Failed to rename session:", error);
            this._setStatus(_t('failedToRenameSession'));
        }
    }

    async _handleDeleteSession(sessionId: string | null): Promise<void> {
        if (!sessionId) return;
        const current = this._sessions.find((s) => s.id === sessionId);
        if (!window.confirm(_t('deleteSessionConfirm', { title: current?.title || sessionId }))) return;

        try {
            await this.chatService.deleteSession(sessionId);
            if (this.chatService.getActiveSessionId() === sessionId) {
                this.chatService.setActiveSessionId(null);
                this.clearMessages();
                this._updateSessionTitle(null);
            }
            await this._refreshSessionsForCurrentProvider({ autoLoadLatest: true });
            this._setStatus(_t('sessionDeleted'));
        } catch (error) {
            console.error("Failed to delete session:", error);
            this._setStatus(_t('failedToDeleteSession'));
        }
    }

    async _handleFilesSelected(files: FileList | File[]): Promise<void> {
        const model = this._getCurrentModelInfo();
        const caps = model?.capabilities;

        const onlyImages = Array.from(files as any as File[]).every((f: File) =>
            String(f.type || '').startsWith('image/')
        );

        if (onlyImages && caps?.images === 'unsupported') {
            this._setStatus(_t('imageUploadUnavailable'));
            return;
        }

        if (!onlyImages && caps?.files === 'unsupported') {
            this._setStatus(_t('fileUploadUnavailable'));
            return;
        }

        if (!this._isReady()) {
            this._updateInputState();
            return;
        }

        const busy = this._busy.begin("attachment", 'uploadingAttachment');
        try {
            const sessionId = await this._ensureActiveSession();
            const items = Array.from(files as any as File[]);
            // Uploads (the heavy base64 payloads) run concurrently; the message
            // attachments stay sequential so chat order and the sync cursor are stable.
            const attachments = await Promise.all(
                items.map((file) => this.chatService.uploadAttachment({ sessionId, file, name: file.name }))
            );
            for (const attachment of attachments) {
                await this.chatService.attachUploadedFileAsMessage({ sessionId, attachment, role: "user" });
                this.addMessage(this._messageFromAttachment(attachment));
            }
            await this._refreshSessionsForCurrentProvider({ autoLoadLatest: false });
            this._sessionPicker?.setActiveSession(sessionId);
            this._updateSessionTitle(this._sessions.find((s) => s.id === sessionId) || null);
            this._busy.end(busy);
            this._setStatus(_t('attachmentAdded'));
        } catch (error) {
            console.error("Failed to upload attachment:", error);
            this._busy.end(busy);
            this._pushErrorBubble(_t('fileCouldNotAttach'), error);
            this._setStatus(_t('attachmentFailed'));
        } finally {
            this._busy.end(busy);
        }
    }

    async _handleAttachScreenshot(): Promise<void> {
        const caps = this._getCurrentModelInfo()?.capabilities;
        if (caps?.images === 'unsupported') {
            this._setStatus(_t('screenshotUnavailable'));
            return;
        }

        if (!this._isReady()) {
            this._updateInputState();
            return;
        }

        const busy = this._busy.begin("attachment", 'uploadingAttachment');
        try {
            const sessionId = await this._ensureActiveSession();
            const { blob, isComplete } = await this._captureViewerScreenshotBlob();
            const attachment = await this.chatService.uploadAttachment({
                sessionId,
                file: blob,
                name: `viewer-screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
                kind: "screenshot",
                metadata: { source: "viewer", complete: isComplete },
            });
            // Attach it either way — a partial view still answers most questions — but never
            // silently: the model must be told the blanks are unloaded tiles, not the specimen.
            await this.chatService.attachUploadedFileAsMessage({
                sessionId,
                attachment,
                role: "user",
                note: isComplete ? null : _t('screenshotIncompleteNote'),
            });
            this.addMessage(this._messageFromAttachment(attachment));
            await this._refreshSessionsForCurrentProvider({ autoLoadLatest: false });
            this._sessionPicker?.setActiveSession(sessionId);
            this._updateSessionTitle(this._sessions.find((s) => s.id === sessionId) || null);
            this._busy.end(busy);
            this._setStatus(_t(isComplete ? 'screenshotAttached' : 'screenshotAttachedIncomplete'));
        } catch (error) {
            console.error("Failed to attach screenshot:", error);
            this._busy.end(busy);
            this._pushErrorBubble(_t('screenshotCouldNotAttach'), error);
            this._setStatus(_t('screenshotFailed'));
        } finally {
            this._busy.end(busy);
        }
    }

    _messageFromAttachment(attachment: ChatAttachmentRecord): ChatMessage {
        if (attachment.kind === "image" || attachment.kind === "screenshot") {
            return {
                role: "user",
                parts: [{
                    type: "image",
                    attachmentId: attachment.id,
                    mimeType: attachment.mimeType,
                    name: attachment.name,
                    dataUrl: attachment.dataUrl,
                    metadata: attachment.metadata,
                }],
                createdAt: new Date(),
            };
        }
        return {
            role: "user",
            parts: [{
                type: "file",
                attachmentId: attachment.id,
                mimeType: attachment.mimeType,
                name: attachment.name || attachment.id,
                dataUrl: attachment.dataUrl,
                metadata: attachment.metadata,
            }],
            createdAt: new Date(),
        };
    }

    /**
     * The model refused an attached image/file this turn. Media support is optimistic for models
     * whose provider does not say, so this is where the user learns it: the server already
     * answered without the media and cached the verdict (which `chatService` folded into the
     * model catalogue) — disable the matching buttons and say why.
     */
    _noteMediaRejected(reply: ChatMessage | null | undefined): void {
        const rejected = (reply as any)?.metadata?.mediaRejected;
        if (!Array.isArray(rejected) || !rejected.length) return;
        // `_models` is a snapshot from when the list was loaded; the service has
        // since folded the verdict into NEW model objects. Without re-reading,
        // the buttons below keep the capabilities the model no longer has.
        if (this._providerId) {
            const fresh = this.chatService.getCachedModels(this._providerId);
            if (Array.isArray(fresh) && fresh.length) this._models = fresh;
        }
        this._updateAttachmentCapabilityState();
        const images = rejected.includes('images');
        const files = rejected.includes('files');
        this._setStatus(_t(images && files
            ? 'mediaRejectedByModel'
            : images ? 'imagesRejectedByModel' : 'filesRejectedByModel'));
    }

    _updateAttachmentCapabilityState(): void {
        const model = this._getCurrentModelInfo();
        const caps = model?.capabilities;

        const imagesUnsupported = caps?.images === 'unsupported';
        const filesUnsupported = caps?.files === 'unsupported';

        const screenshotAvailable = !imagesUnsupported;
        const fileAvailable = !filesUnsupported;

        this._attachmentBar?.setDisabled(!this._isReady());
        this._attachmentBar?.setAvailability({
            files: fileAvailable,
            screenshot: screenshotAvailable,
        });

        if (!this._isReady()) return;

        if (imagesUnsupported && filesUnsupported) {
            this._setStatus(_t('screenshotAndFileUnavailable'));
        } else if (imagesUnsupported) {
            this._setStatus(_t('screenshotUnavailable'));
        } else if (filesUnsupported) {
            this._setStatus(_t('fileUploadUnavailable'));
        }
    }

    async _captureViewerScreenshotBlob(): Promise<{ blob: Blob; isComplete: boolean }> {
        const manager = globalThis.VIEWER_MANAGER;
        const viewers = manager.viewers;
        const preferredViewerId = this._getCurrentViewerContextId();

        let viewer = preferredViewerId
            ? viewers.find((item: any) => item?.uniqueId === preferredViewerId)
            : null;

        if (!viewer) {
            viewer = globalThis.VIEWER;
        }

        const canvas: HTMLCanvasElement | undefined = viewer?.drawer?.canvas || viewer?.canvas;
        if (!canvas || typeof canvas.toBlob !== "function") {
            throw new Error(_t('noViewerScreenshotAvailable'));
        }
        // This reads the on-screen canvas directly rather than through the core
        // visualization API, so it announces itself: a frame that leaves for a model
        // must be as visible to the user as an off-screen region read (src/EVENTS.md).
        const captureId = `chat-view-${++ChatPanel._screenshotSeq}`;
        const announce = (phase: "start" | "end", ok?: boolean) => {
            try {
                viewer?.raiseEvent?.("region-capture", {
                    captureId, phase, kind: "viewport",
                    label: _t('captureScreenshot'),
                    ...(phase === "end" ? { ok: ok !== false } : {}),
                });
            } catch (e) { /* diagnostics must never break the capture */ }
        };
        announce("start");
        // Measured, not waited for. The user asked to send the view they are looking at, so the
        // capture is faithful by construction: if tiles are missing, they are missing on screen
        // too. Waiting would send a view the user never saw. The flag drives the provisional note
        // added alongside the image, so the model is told the blanks are unloaded tiles.
        const isComplete = viewer?.getFullyLoaded?.() === true;
        return await new Promise<{ blob: Blob; isComplete: boolean }>((resolve, reject) => {
            canvas.toBlob((blob) => {
                announce("end", !!blob);
                if (blob) resolve({ blob, isComplete });
                else reject(new Error(_t('failedToCaptureScreenshot')));
            }, "image/png");
        });
    }

    /**
     * Append recognized speech to the composer for review. Inserts a separating
     * space when the box is non-empty and focuses the caret at the end so the
     * user can immediately edit or send. Never auto-sends — that decision is the
     * voice controller's (manual = review, auto mode = explicit submit).
     */
    _insertIntoInput(text: string): void {
        if (!this._inputEl || !text) return;
        const existing = this._inputEl.value;
        const sep = existing && !/\s$/.test(existing) ? " " : "";
        this._inputEl.value = existing + sep + text;
        try {
            this._inputEl.focus();
            const end = this._inputEl.value.length;
            this._inputEl.setSelectionRange(end, end);
        } catch (_e) { /* focus is best-effort */ }
    }

    /**
     * Recording overlay shown over the composer input while dictating. Makes the
     * mode obvious (a live level meter while listening, a spinner while
     * transcribing) and doubles as a big click-target to stop capture. Hidden
     * when idle so normal typing is unaffected.
     */
    _buildVoiceOverlay(): HTMLElement {
        const BAR_COUNT = 28;
        this._voiceBars = [];
        this._voiceLevels = new Array(BAR_COUNT).fill(0);
        const bars: HTMLElement[] = [];
        for (let b = 0; b < BAR_COUNT; b++) {
            const bar = span({
                class: "inline-block rounded-full bg-primary",
                // Inline width/height/transition: arbitrary Tailwind sizes are purged
                // from the shipped build, so we don't rely on w-[3px] existing.
                style: "width:3px; height:8%; transition:height 80ms linear;",
            }) as HTMLElement;
            this._voiceBars.push(bar);
            bars.push(bar);
        }
        this._voiceMeterEl = div(
            { class: "flex items-center justify-center h-6 flex-1 min-w-0 overflow-hidden", style: "gap:2px;" },
            ...bars
        ) as HTMLElement;

        this._voiceIcon = new PhIcon({ name: "ph-microphone" });
        this._voiceIcon.setClass("color", "text-error");
        this._voiceIcon.setClass("anim", "animate-pulse");
        this._voiceLabelEl = span(
            { class: "text-xs font-medium text-base-content shrink-0", style: "opacity:0.85;" },
            $.t("listening", { ns: "speech-to-text" })
        ) as HTMLElement;

        // The overlay covers the input, so it is the ONLY way back to the text while
        // capture runs. In hands-free that must mean "let me edit" — pause the
        // microphone and hand the box over — not "end the conversation"; a one-shot
        // dictation has nothing to pause, so it still just stops.
        const stop = () => {
            const voice = this._voiceController;
            if (voice?.isAuto) {
                voice.pauseForEdit();
                try { this._inputEl?.focus(); } catch (_e) { /* focus is best-effort */ }
                return;
            }
            voice?.stopCapture();
        };
        this._voiceOverlayEl = div(
            {
                class: "absolute inset-0 z-30 hidden items-center gap-2 px-3 rounded-lg bg-base-200 cursor-pointer select-none",
                role: "button",
                tabindex: 0,
                title: $.t("micTooltipListening", { ns: "speech-to-text" }),
                "aria-label": $.t("micTooltipListening", { ns: "speech-to-text" }),
                onclick: stop,
                onkeydown: (e: KeyboardEvent) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    stop();
                },
            },
            this._voiceIcon.create(),
            this._voiceLabelEl,
            this._voiceMeterEl,
        ) as HTMLElement;
        return this._voiceOverlayEl;
    }

    /**
     * "Drop it" for a held voice draft. Held speech is text the user has not sent
     * and may not want — throwing it away has to be one visible click, not a manual
     * text selection in the composer.
     */
    _buildVoiceHeldDiscard(): HTMLElement {
        this._voiceHeldDiscardEl = new Button(
            {
                base: "btn btn-ghost btn-xs shrink-0 hidden",
                type: Button.TYPE.NONE,
                extraProperties: {
                    title: $.t("autoModeHeldDiscard", { ns: "speech-to-text" }),
                    "aria-label": $.t("autoModeHeldDiscard", { ns: "speech-to-text" }),
                },
                onClick: () => { this._voiceController?.discardHeld(); },
            },
            new PhIcon({ name: "ph-trash" })
        ).create();
        return this._voiceHeldDiscardEl!;
    }

    /** Show/hide the held-draft action. */
    _renderVoiceHold(active: boolean): void {
        this._voiceHeldDiscardEl?.classList.toggle("hidden", !active);
    }

    /**
     * Take back text the voice controller appended, when a held draft is discarded.
     *
     * Only an exact trailing match is removed. Once the user has edited the draft it
     * is their sentence, not our transcript, and silently rewriting it would be a
     * worse failure than leaving text behind that they can select and delete.
     */
    _clearVoiceDraft(text: string): void {
        const el = this._inputEl;
        const draft = String(text || "");
        if (!el || !draft) return;
        const value = el.value;
        const end = value.replace(/\s+$/, "");
        if (!end.endsWith(draft)) return;
        el.value = end.slice(0, end.length - draft.length).replace(/\s+$/, "");
        try {
            const caret = el.value.length;
            el.setSelectionRange(caret, caret);
        } catch (_e) { /* caret placement is best-effort */ }
    }

    /** Push a new level (0..1) into the rolling meter and repaint the bars. */
    _pushVoiceLevel(level: number): void {
        if (!this._voiceBars.length) return;
        const lvl = Math.max(0, Math.min(1, level || 0));
        this._voiceLevels.push(lvl);
        this._voiceLevels.shift();
        for (let i = 0; i < this._voiceBars.length; i++) {
            const h = 8 + this._voiceLevels[i] * 92; // 8%..100%
            this._voiceBars[i].style.height = `${h}%`;
        }
    }

    /** Drive the recording overlay: listening (with live level), processing, held, paused, idle. */
    _setVoiceUI(state: "listening" | "processing" | "held" | "idle" | "paused", level?: number): void {
        const ov = this._voiceOverlayEl;
        if (!ov) return;
        // The overlay covers the input, so it is DERIVED from whether a capture is
        // actually running — never merely asserted by an event. A stray "processing"
        // (a shared speech-to-text singleton serving someone else, or a start event
        // whose end never came) used to leave the composer unusable until the panel
        // was rebuilt; the worst it can do now is nothing. Hiding always passes.
        const capturing = !!(this._voiceController?.isListening || this._voiceController?.isAuto);
        if (!capturing && state !== "idle") {
            ov.classList.add("hidden");
            ov.classList.remove("flex");
            this._lastVoiceState = "idle";
            this._setStatusState(this._isRunning ? "thinking" : (this._isReady() ? "ready" : "idle"));
            return;
        }
        // Paused for an edit: the mic is off and the user owns the box, so the overlay
        // must be gone — only the status row reports the mode.
        if (state === "paused") {
            ov.classList.add("hidden");
            ov.classList.remove("flex");
            this._lastVoiceState = "paused";
            this._setStatusState("paused");
            return;
        }
        // Held: the composer holds speech the user has to read, edit and send, so the
        // overlay — which covers the input entirely — must get out of the way. The
        // pulsing mic/auto buttons and the status line carry the listening state
        // instead. Keeps focus in the box so Enter sends without a click first.
        if (state === "held") {
            ov.classList.add("hidden");
            ov.classList.remove("flex");
            this._lastVoiceState = "held";
            this._setStatusState("held");
            try { this._inputEl?.focus(); } catch (_e) { /* focus is best-effort */ }
            return;
        }
        if (state === "idle") {
            ov.classList.add("hidden");
            ov.classList.remove("flex");
            this._lastVoiceState = "idle";
            this._setStatusState(this._isRunning ? "thinking" : (this._isReady() ? "ready" : "idle"));
            return;
        }
        // Fast path: the level callback fires "listening" ~60×/s. Once the overlay,
        // icon and label are set from the state transition they do not change, so a
        // repeated listening tick only advances the level meter — skipping the
        // redundant classList/icon/textContent writes (per-frame DOM churn + reflow).
        if (state === "listening" && this._lastVoiceState === "listening") {
            if (typeof level === "number") this._pushVoiceLevel(level);
            return;
        }
        ov.classList.remove("hidden");
        ov.classList.add("flex");

        if (state === "processing") {
            this._setStatusState("processing");
            if (this._voiceLabelEl) this._voiceLabelEl.textContent = $.t("processing", { ns: "speech-to-text" });
            this._voiceIcon?.changeIcon("ph-circle-notch");
            this._voiceIcon?.setClass("color", "text-primary");
            this._voiceIcon?.setClass("anim", "animate-spin");
            this._voiceMeterEl?.classList.add("invisible");
            this._lastVoiceState = "processing";
            return;
        }

        // listening (first tick / transition) — slashed mic reads unambiguously as
        // "click to stop".
        this._setStatusState("listening");
        // What clicking the overlay does differs by mode (pause vs. stop) — say which.
        const overlayTip = this._voiceController?.isAuto
            ? $.t("autoModePauseToEdit", { ns: "speech-to-text" })
            : $.t("micTooltipListening", { ns: "speech-to-text" });
        ov.title = overlayTip;
        ov.setAttribute("aria-label", overlayTip);
        if (this._voiceLabelEl) this._voiceLabelEl.textContent = $.t("listening", { ns: "speech-to-text" });
        this._voiceIcon?.changeIcon("ph-microphone-slash");
        this._voiceIcon?.setClass("color", "text-error");
        this._voiceIcon?.setClass("anim", "animate-pulse");
        this._voiceMeterEl?.classList.remove("invisible");
        this._lastVoiceState = "listening";
        if (typeof level === "number") this._pushVoiceLevel(level);
    }

    // ---- voice passthroughs (see ChatModule's voice API) ----

    /** Is the speech-to-text module loaded with a usable driver? */
    isVoiceAvailable(): boolean {
        return !!this._voiceController?.available;
    }

    /** Start hands-free capture, as if the auto button had been pressed. */
    startVoiceCapture(): void {
        this._voiceController?.startAuto();
    }

    /**
     * Stop any capture (hands-free or manual) and release the microphone. Deliberately
     * not `stopAll()`, which also unregisters the speech-to-text handlers — that is
     * teardown, and the panel must stay usable afterwards.
     */
    stopVoiceCapture(): void {
        this._voiceController?.stopAuto();
        this._voiceController?.stopCapture();
    }

    /**
     * Finish hands-free capture gracefully: flush and submit the last utterance,
     * then release the microphone (see ChatVoiceController.finishAuto). Use when a
     * manual stop should mean "finish and submit" rather than discard the mid-turn.
     */
    async finishVoiceCapture(): Promise<void> {
        await this._voiceController?.finishAuto();
    }

    /** Run a single manual dictation; resolves when the transcript has been handled. */
    async dictateOnce(): Promise<void> {
        await this._voiceController?.dictateOnce();
    }

    /** Is hands-free speech waiting in the composer for the user to send or drop it? */
    hasHeldVoiceText(): boolean {
        return !!this._voiceController?.hasHeldText;
    }

    /** Send the held voice draft (what the composer shows, edits included). */
    submitHeldVoiceText(): boolean {
        return !!this._voiceController?.submitHeld();
    }

    /** Drop the held voice draft; the words are still reported as lost text. */
    discardHeldVoiceText(): boolean {
        return !!this._voiceController?.discardHeld();
    }

    /**
     * Toggle transcript-only mode: while on, hands-free voice submits append the
     * utterance to the transcript (visible bubble + persisted message) WITHOUT
     * running an assistant turn. Dictation/reporting flows use this so the chat
     * stays a readable record of what was said while they own all LLM work.
     * Submission is per transcribed segment (no end-of-turn-silence wait), so a
     * non-stop monologue produces utterances — and extraction progress — live.
     */
    setTranscriptOnly(on: boolean, options: { hideEcho?: boolean; windowMode?: "eager" | "lazy" } = {}): void {
        this._transcriptOnly = !!on;
        // When a consumer wants "summaries only" (e.g. external reporting shows its
        // own change-log notes), the raw transcript echoes are still recorded and
        // fed to extraction but NOT rendered as bubbles — see appendTranscriptMessage
        // stamping `hiddenFromChatUi` and addMessage honoring it.
        this._hideTranscriptEcho = !!on && options.hideEcho === true;
        // With the echoes hidden this session renders nothing at all, and the default
        // empty state ("no messages yet — ask about the slide") then describes a chat
        // that lost a dictation it is in fact recording.
        this._messageList?.setHiddenByConsumer?.(this._hideTranscriptEcho);
        // No assistant reply to let settle — drain queued voice turns immediately.
        this._voiceController?.setReArmDelayMs(this._transcriptOnly ? 0 : null);
        // Dictation is a record, not a conversation: each transcribed segment is
        // submitted the moment it drains instead of batching a silence-delimited
        // turn — the downstream extractor sees progress mid-monologue.
        this._voiceController?.setSubmitPerSegment(this._transcriptOnly);
        // Dictation wants transcribed segments (and thus extraction progress) more
        // often during a non-stop monologue, but a segment is also the entire context
        // its transcription model gets: too short and domain vocabulary is mis-heard,
        // which is far more expensive than slightly later extraction progress. The cap
        // only bites during UNINTERRUPTED speech — ordinary pauses still cut segments
        // on the silence boundary, so live cadence is unchanged for normal dictation.
        // Deployment knob: `voice.transcriptMaxSegmentMs`.
        const voiceCfg = (this.chat?.getStaticMeta?.("voice", {}) || {}) as any;
        const capMs = Number(voiceCfg.transcriptMaxSegmentMs);
        this._voiceController?.setMaxSegmentMs(
            this._transcriptOnly ? (Number.isFinite(capMs) && capMs > 0 ? capMs : 15000) : null);
        // Keep the session audio so the consumer can re-transcribe the whole dictation
        // in one pass at the end (see ChatVoiceController.transcribeSessionAudio) —
        // whole-audio text is markedly more accurate than joined segments.
        this._voiceController?.setArchiveAudio(this._transcriptOnly);
        // …and slice that recording into windows transcribed in the BACKGROUND as
        // dictation runs, so the accurate text mostly exists by the time it is asked
        // for instead of costing a multi-minute upload at review.
        // Deployment knob: `voice.transcriptWindowMs` (0 disables windowing).
        const windowMs = Number(voiceCfg.transcriptWindowMs);
        this._voiceController?.setWindowMs(
            this._transcriptOnly ? (Number.isFinite(windowMs) ? Math.max(0, windowMs) : null) : null);
        // Whether those windows are decoded as they seal or only when the consumer asks
        // for the recording — the consumer's review policy decides (see the extractor).
        this._voiceController?.setWindowMode(this._transcriptOnly ? (options.windowMode ?? null) : null);
    }

    /** The retained dictation recordings, or null. */
    getSessionAudio(): { blobs: Blob[]; truncated: boolean } | null {
        return this._voiceController?.getSessionAudio() ?? null;
    }

    /**
     * Register the single consumer that receives each archive window's audio as it
     * seals (before the decode frees it). `null` unregisters.
     *
     * One tap, not a subscriber list: these are the raw bytes of clinical
     * dictation, so who holds them is a decision that should be visible in one
     * place rather than accumulated by whoever called `addHandler`.
     */
    setDictationAudioTap(tap: ((window: { index: number; blob: Blob; fromSegment: number; toSegment: number; final: boolean }) => void) | null): void {
        this._dictationAudioTap = typeof tap === "function" ? tap : null;
    }

    /**
     * Extra vocabulary for the transcription bias prompt, on top of the built-in
     * glossary. Rebuilt into the prompt at the next capture (it is resolved lazily per
     * session), so a consumer can keep this in step with what it has learned.
     */
    setVoicePromptTerms(terms: string[]): void {
        this._voicePromptTerms = Array.isArray(terms)
            ? terms.map((t) => String(t || '').trim()).filter(Boolean)
            : [];
    }

    /** Cut `s` to at most `cap` characters on a word boundary — half a word biases toward nonsense. */
    private static _cutAtWord(s: string, cap: number): string {
        if (s.length <= cap) return s;
        const cut = s.slice(0, cap);
        const space = cut.lastIndexOf(' ');
        return (space > cap / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '').trim();
    }

    /** Background-transcribed dictation windows so far, in seal order. */
    getSessionWindows(): Array<{ index: number; text: string; fromSegment: number; toSegment: number; final: boolean }> {
        return this._voiceController?.getSessionWindows() ?? [];
    }

    /**
     * Wait until the session's recorded audio exists and has been decoded. Anything that
     * inspects the session recording must await this first — see
     * `ChatVoiceController.whenSessionAudioSettled`.
     */
    async whenSessionAudioSettled(opts: { signal?: AbortSignal } = {}): Promise<void> {
        await this._voiceController?.whenSessionAudioSettled(opts);
    }

    /** Archive windows that exist, split by decoded / still decoding / lost. */
    sessionWindowCounts(): { total: number; pending: number; retryable: number; failed: number } {
        return this._voiceController?.sessionWindowCounts() ?? {total: 0, pending: 0, retryable: 0, failed: 0};
    }

    /** True when the archive hit its cap, so any transcript from it is incomplete. */
    isSessionAudioTruncated(): boolean {
        return this._voiceController?.isSessionAudioTruncated() ?? false;
    }

    /** Drop the retained dictation recordings. */
    clearSessionAudio(): void {
        this._voiceController?.clearSessionAudio();
    }

    /**
     * Re-transcribe the whole recorded dictation session in one pass. Returns null
     * when nothing was recorded; rejects if the configured transcription driver
     * fails (it deliberately does NOT degrade to the in-browser fallback model).
     */
    async transcribeSessionAudio(opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string | null> {
        if (!this._voiceController) return null;
        return this._voiceController.transcribeSessionAudio(opts);
    }

    /**
     * Append `text` to the transcript as a user message without running an
     * assistant turn — the display-only counterpart of `sendText`. The message is
     * rendered immediately, added to `_messages` (so `getTranscript` sees it) and
     * persisted via the standalone appendMessages RPC. Emits `utterance-appended`
     * instead of the `turn-*` pair.
     */
    async appendTranscriptMessage(
        text: string,
        options: { source?: ChatTurnSource } = {}
    ): Promise<{ sessionId: string | null; message: ChatMessage }> {
        const source = options.source || "api";
        text = String(text || "").trim();
        if (!text) throw new Error("appendTranscriptMessage: empty text");
        if (this._isRunning) {
            const err: any = new Error("appendTranscriptMessage: a turn is already running");
            err.code = "turn-already-running";
            throw err;
        }
        if (!this._isReady() || !this.chatService || !this._providerId) {
            const err: any = new Error("appendTranscriptMessage: panel not ready");
            err.code = "not-ready";
            throw err;
        }

        // A verbatim repeat of the message just appended is transcription echo, not
        // speech. Reported rather than dropped in silence — a suppression the caller
        // cannot see is indistinguishable from speech that was never heard.
        //
        // Two calibrations, from opposite failures in one recorded round:
        //
        //   A very short repeat is NOT suppressed. "I'm" and "I'm not the" came back
        //   again and again because the recognizer had locked onto its own bias, and
        //   hiding some of them here made the lock look like ordinary sparse dictation
        //   instead of the fault it was. The recognizer owns that problem now (see
        //   speech-to-text `repetitionLock.ts`); what reaches this point should be seen.
        //
        //   A long repeat IS suppressed past the window. A whole closing paragraph was
        //   re-dictated more than 15 s after the first time and duplicated itself in the
        //   record, because the window is calibrated for echo latency, not for how long
        //   a sentence takes to say. Length is the discriminator: nobody re-utters
        //   forty words verbatim by accident.
        const last = this._lastAppend;
        const wordCount = text ? text.split(/\s+/).length : 0;
        const window = wordCount >= LONG_UTTERANCE_WORDS ? LONG_DUPLICATE_UTTERANCE_MS : DUPLICATE_UTTERANCE_MS;
        const fresh = last && (Date.now() - last.at) < window ? last : null;
        if (fresh && fresh.text === text && wordCount >= MIN_DUPLICATE_WORDS) {
            this._emit("utterance-rejected", {
                sessionId: fresh.sessionId, text, source, reason: "duplicate",
                sinceMs: Date.now() - fresh.at,
            });
            return { sessionId: fresh.sessionId, message: fresh.message };
        }

        // The whole-utterance repeat above is only one shape this arrives in. Two more,
        // both observed in a recorded dictation, survive it: the recognizer merging a
        // repeated sentence into ONE segment, and its sliding window re-emitting speech
        // it already transcribed as the head of the next segment. Neither is a repeat of
        // the previous *message*, so neither is visible to an equality test.
        const trimmedText = this._stripTranscriptionRepeats(text, fresh?.text || "");
        if (trimmedText !== text) {
            this._emit("utterance-trimmed", {
                sessionId: fresh?.sessionId ?? null, source, text: trimmedText, original: text,
                removed: text.length - trimmedText.length,
            });
            // Nothing but already-transcribed speech: same outcome as the exact repeat
            // above. Without a previous message to point at there is nothing to return,
            // so it degrades to the empty-text error the caller already handles.
            if (!trimmedText) {
                this._emit("utterance-rejected", {
                    sessionId: fresh?.sessionId ?? null, text, source, reason: "repeat-only",
                });
                if (fresh) return { sessionId: fresh.sessionId, message: fresh.message };
                throw new Error("appendTranscriptMessage: empty text");
            }
            text = trimmedText;
        }

        // Same session-hydration hold as sendText: the message must join the
        // hydrated session, not race it.
        if (this._sessionsReady) {
            await this._withBusy("sessions", 'loadingSessions', () => this._sessionsReady);
        }

        await this._ensureActiveSession({ preserveMessages: true, showChatView: false });
        const sessionId = this.chatService.getActiveSessionId();

        const userMsg: ChatMessage = {
            // Stamped here (not left to sendMessage) because this message never
            // rides a turn delta; the store dedups by id.
            id: `msg_${(globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2))}`,
            role: "user",
            content: text,
            parts: [{ type: "text", text }],
            createdAt: new Date(),
            // "Summaries only": persist + extract the echo, but don't render it.
            ...(this._hideTranscriptEcho ? { metadata: { hiddenFromChatUi: true } } : {}),
        } as ChatMessage;

        this.addMessage(userMsg);
        // Set before the persist await: the message is already in `_messages`, so an
        // echo arriving while the round-trip is in flight must be suppressed too.
        this._lastAppend = { text, at: Date.now(), sessionId, message: userMsg };
        // Track until the server confirms the persist, so a concurrent session
        // hydration cannot wipe the bubble (see _loadSession).
        this._unpersistedAppends.push({ sessionId, message: userMsg });
        if (this._unpersistedAppends.length > 50) this._unpersistedAppends.shift();

        if (sessionId) {
            try {
                await this.chatService.appendMessages(sessionId, [userMsg]);
                this._unpersistedAppends = this._unpersistedAppends.filter((e) => e.message.id !== userMsg.id);
            } catch (err) {
                // Keep the local message: the transcript and extraction still see
                // it, and the id-stamped copy converges into the store with the
                // next real turn's delta (syncedCount was not advanced).
                console.warn("[ChatPanel] transcript utterance not persisted:", err);
                this._setStatus(_t('utteranceNotSaved'));
                this._emit("utterance-appended", { sessionId, text, source, message: userMsg, persisted: false });
                return { sessionId, message: userMsg };
            }
        }

        this._setStatus(_t('utteranceNoted'));
        this._emit("utterance-appended", { sessionId, text, source, message: userMsg, persisted: !!sessionId });
        return { sessionId, message: userMsg };
    }

    /**
     * Remove speech the recognizer transcribed twice.
     *
     * Two shapes, both taken from a recorded dictation session:
     *
     * 1. **Inside one utterance.** A sentence dictated twice in a row was merged into a
     *    single segment: `"Focal peribronchiolar metaplasia … is present. Focal
     *    peribronchiolar metaplasia … is present."` An equality test against the previous
     *    message cannot see this, because it is one message.
     * 2. **Across the seam.** The sliding re-transcription window re-emits speech it has
     *    already delivered as the head of the next segment, so one sentence reaches the
     *    transcript three or four times from two or three utterances.
     *
     * Deliberately conservative: only an EXACT adjacent sentence repeat is collapsed, and
     * an overlap with the previous utterance is trimmed only when it is at least
     * `MIN_OVERLAP_WORDS` long. A pathologist saying "No granulomas." twice in a row keeps
     * both, and every trim is reported as `utterance-trimmed` — this is the one change in
     * this area that alters the text the model reads, so it must not do so silently.
     */
    private _stripTranscriptionRepeats(text: string, previousText: string): string {
        const MIN_OVERLAP_WORDS = 6;
        const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

        // (1) Adjacent identical sentences within this utterance.
        const sentences = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
        const kept: string[] = [];
        for (const sentence of sentences) {
            const prev = kept.length ? kept[kept.length - 1] : "";
            if (prev && key(prev) && key(prev) === key(sentence)) continue;
            kept.push(sentence);
        }
        let out = kept.join("").trim();

        if (previousText) {
            const prevWords = key(previousText).split(" ").filter(Boolean);

            // (2a) A head that repeats the TAIL of the previous utterance. Longest match
            // first, so the whole re-emitted run goes rather than only its last sentence.
            const outSentences = out.match(/[^.!?]+[.!?]*\s*/g) || [];
            for (let take = outSentences.length; take >= 1; take--) {
                const head = outSentences.slice(0, take).join("");
                const headWords = key(head).split(" ").filter(Boolean);
                if (headWords.length < MIN_OVERLAP_WORDS) break;
                const prevTail = prevWords.slice(-headWords.length).join(" ");
                if (prevTail && prevTail === headWords.join(" ")) {
                    out = out.slice(head.length).trim();
                    break;
                }
            }

            // (2b) The previous utterance repeated WHOLE, anywhere in this one. The window
            // can re-emit more than one earlier segment, in which case the run does not sit
            // at the head and (2a) cannot reach it. Contiguous and exact, so removing it
            // cannot cut a sentence in half.
            if (prevWords.length >= MIN_OVERLAP_WORDS) {
                const sentences2 = out.match(/[^.!?]+[.!?]*\s*/g) || [];
                const prevKey = prevWords.join(" ");
                for (let start = 0; start < sentences2.length; start++) {
                    for (let end = sentences2.length; end > start; end--) {
                        const run = sentences2.slice(start, end).join("");
                        if (key(run) !== prevKey) continue;
                        out = (sentences2.slice(0, start).join("") + sentences2.slice(end).join("")).trim();
                        start = sentences2.length;
                        break;
                    }
                }
            }
        }
        return out.replace(/\s+/g, " ").trim();
    }

    /**
     * Show (or update in place) a UI-only assistant bubble — a host-authored
     * "response" that never came from a model turn. Dictation/reporting flows
     * use it to reflect extraction feedback in the conversation, so the chat
     * does not look one-sided while transcript-only mode suppresses real turns.
     *
     * Deliberately NOT persisted (same class as the `_pushErrorBubble` error
     * bubbles): it never reaches the session store, so real turns cannot feed
     * it back to a model, and a reload simply drops it. It IS visible in
     * `_messages`/`getTranscript`, tagged `metadata.internalSource:
     * "assistant-note"` so transcript consumers can (and the report extractor
     * does) filter it out. Emits no `utterance-appended` — that event drives
     * extraction scheduling and this message is extraction OUTPUT.
     *
     * @param text markdown allowed (assistant bubbles render markdown+sanitize)
     * @param options.noteId upsert key: a later call with the same id replaces
     *   the earlier bubble instead of stacking a new one
     * @returns true when the bubble was shown/updated
     */
    upsertAssistantNote(text: string, options: { noteId?: string; metadata?: Record<string, unknown> } = {}): boolean {
        text = String(text || "").trim();
        if (!text) return false;
        const noteId = options.noteId || "assistant-note";
        const message: ChatMessage = {
            id: `note_${(globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2))}`,
            role: "assistant",
            content: text,
            parts: [{ type: "text", text }],
            metadata: { ...(options.metadata || {}), internalSource: "assistant-note", noteId },
            createdAt: new Date(),
        } as ChatMessage;

        const at = this._messages.findIndex((m: any) =>
            m?.metadata?.internalSource === "assistant-note" && m?.metadata?.noteId === noteId);
        if (at >= 0) {
            // The list caches nodes by object identity — replace the object and
            // re-render; in-place mutation would not repaint (see ChatMessageList).
            this._messages[at] = message;
            this._messageList?.setMessages(this._messages);
        } else {
            this._messages.push(message);
            this._messageList?.addMessage(message);
        }
        return true;
    }

    /**
     * Text the voice controller would otherwise silently discard (a shutdown
     * path with a non-empty pending queue). Best-effort append to the
     * transcript; when that is not possible, surface it as `flush`
     * voice-segments so an observing extractor still captures it. Never throws.
     *
     * The salvage is emitted PER PIECE and as `accepted: true`, because that is
     * what it is: speech the gate already accepted and already reported once,
     * which merely failed to reach the transcript. Emitting the join as rejected
     * speech put it in an un-deduplicated buffer under a different label, so the
     * trailing utterance showed up twice in the report transcript.
     */
    _handleLostVoiceText(text: string, pieces?: string[]): void {
        const t = String(text || "").trim();
        if (!t) return;
        const parts = (pieces && pieces.length) ? pieces : [t];
        const emitFlush = () => {
            for (const part of parts) {
                try { this._emit("voice-segment", { text: part, index: -1, accepted: true, mode: "flush" }); }
                catch (_e) { /* observers are best-effort */ }
            }
        };
        try {
            if (!this._isRunning && this._isReady()) {
                // Emit-only-on-failure: a successful append puts the text in the
                // transcript, so a flush event too would double-count it.
                void this.appendTranscriptMessage(t, { source: "voice" }).catch(emitFlush);
            } else {
                emitFlush();
            }
        } catch (_e) {
            emitFlush();
        }
    }

    /**
     * Speech the user explicitly retracted (the trash on a held draft). The
     * opposite of `_handleLostVoiceText`: it must NOT reach the transcript —
     * appending it there is exactly the bug where discarding a mis-heard sentence
     * posted it as a message.
     *
     * Each piece was already reported as an accepted `continuous` segment while it
     * was being captured, so an observer (e.g. a report extractor) has it
     * banked. Re-report it PER PIECE with the original text and
     * `mode: "discarded"`, which is the only signal that lets that observer match
     * and remove what it banked. `accepted: false` keeps the invariant that a
     * segment reported as accepted is one that became — or still can become — a
     * message. Never throws.
     */
    _handleDiscardedVoiceText(text: string, pieces?: string[]): void {
        const t = String(text || "").trim();
        if (!t) return;
        const parts = (pieces && pieces.length) ? pieces : [t];
        for (const part of parts) {
            const value = String(part || "").trim();
            if (!value) continue;
            try { this._emit("voice-segment", { text: value, index: -1, accepted: false, mode: "discarded" }); }
            catch (_e) { /* observers are best-effort */ }
        }
    }

    /**
     * Voice-submit handler while transcript-only mode is on: flush the composer
     * into the transcript, no assistant turn. Never throws — a throw from
     * `submit()` makes the voice controller stop the mic, which is wrong for a
     * transient persist hiccup.
     */
    async _handleTranscriptSubmit(): Promise<void> {
        const text = this._inputEl?.value.trim();
        if (!text) return;
        if (this._inputEl) this._inputEl.value = "";
        try {
            await this.appendTranscriptMessage(text, { source: "voice" });
        } catch (err) {
            // Salvage the words into the composer so they are not silently lost.
            console.warn("[ChatPanel] transcript-only submit failed:", err);
            this._insertIntoInput(text);
            this._setStatus(_t('utteranceReturnedToInput'));
        }
    }

    async _handleSend(event?: Event): Promise<void> {
        event?.preventDefault?.();

        if (this._isRunning) {
            this._handleStop(event);
            return;
        }

        // A direct Send while dictating stops the mic and flushes the transcript
        // into the input so it goes out in this same action. Only on a real user
        // gesture (event present) — the programmatic auto-mode submit must not
        // tear down its own capture loop.
        if (event) {
            await this._voiceController?.finishAndFlush();
        }

        if (!this._isReady() || !this._inputEl || !this.chatService || !this._providerId) {
            this._updateInputState();
            return;
        }

        const text = this._inputEl.value.trim();
        if (!text) return;
        this._inputEl.value = "";

        await this.sendText(text, {
            source: event ? "user" : "voice",
            restoreInputOnHold: true,
        });
    }

    /**
     * Run one full turn for `text` — the panel's turn entry point, independent of the DOM input.
     *
     * `_handleSend` is the UI wrapper (read the textarea, clear it, call this); external drivers
     * reach the same engine through `ChatModule.appendUserUtterance`. Routing programmatic turns
     * here rather than around the panel is deliberate: there is exactly one turn loop to maintain,
     * and the panel keeps rendering bubbles, progress and streaming preview for API-driven turns,
     * so an open chat tab reflects external activity live.
     *
     * Raises `turn-start` once the user message is on the transcript and `turn-complete` on every
     * terminal path — including the ones that unwind by throwing, which `_runAssistantLoop`'s own
     * `finish()` never sees.
     */
    async sendText(
        text: string,
        options: { source?: ChatTurnSource; signal?: AbortSignal; restoreInputOnHold?: boolean } = {}
    ): Promise<ChatTurnOutcome> {
        const { source = "api", restoreInputOnHold = false } = options;

        if (this._isRunning) {
            return { kind: "error", reason: "turn-already-running", rendered: false };
        }
        if (!this._isReady() || !this.chatService || !this._providerId) {
            this._updateInputState();
            return { kind: "error", reason: "not-ready", rendered: false };
        }

        text = String(text || "").trim();
        if (!text) return { kind: "error", reason: "empty-text", rendered: false };

        // Sessions may still be loading (the auto-load waits for the scripting baseline). Hold the
        // send until they land, so the message joins the hydrated session instead of forcing a new
        // one — and so the late hydration cannot wipe it. Typing stays enabled throughout, hence
        // the input is cleared by the caller rather than after the wait.
        if (this._sessionsReady) {
            await this._withBusy("sessions", 'loadingSessions', () => this._sessionsReady);
            if (!this._isReady() || this._isRunning) {
                if (restoreInputOnHold && this._inputEl && !this._inputEl.value) this._inputEl.value = text;
                this._updateInputState();
                return { kind: "error", reason: "not-ready-after-session-load", rendered: false };
            }
        }

        const userMsg: ChatMessage = {
            role: "user",
            content: text,
            parts: [{ type: "text", text }],
            createdAt: new Date(),
        };

        const turnBusy = this._busy.begin("turn", 'waitingForAssistant');
        this._stopRequested = false;
        this._turnAbortController = new AbortController();

        // An external driver may hand in its own signal; mirror it onto the turn controller so
        // the existing stop path (and only it) remains responsible for tearing the turn down.
        let unlinkSignal: (() => void) | null = null;
        if (options.signal) {
            const externalSignal = options.signal;
            const onExternalAbort = () => this._handleStop();
            if (externalSignal.aborted) onExternalAbort();
            else {
                externalSignal.addEventListener("abort", onExternalAbort, { once: true });
                unlinkSignal = () => externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }

        // The user may have panned/zoomed/switched viewers since the last turn —
        // start the turn from a fresh viewer-context snapshot (it is then memoized
        // across this turn's model steps until a script mutates state).
        (this.chat as any)?.invalidateLiveViewerContext?.();

        this.addMessage(userMsg); // show immediately

        this._updateInputState({ keepStatus: true });
        this._updateSessionPickerState();
        this._setStatus(_t('sendingRequest'));

        // The first send waits for the scripting baseline (plugin namespaces registering, up to
        // 20s) *inside* the model call. Name that wait for what it is instead of "thinking".
        if (this.chat?.isScriptBaselineSettled?.() === false) {
            this._setStatus(_t('preparingWorkspace'));
            this._messageList?.showProgress(_t('preparingWorkspace'));
        }

        this._emit("turn-start", {
            sessionId: this.chatService.getActiveSessionId(),
            userText: text,
            source,
        });

        let outcome: ChatTurnOutcome = { kind: "error", reason: "unknown", rendered: false };
        let turnError: unknown = undefined;

        try {
            await this._ensureActiveSession({ preserveMessages: true });
            // Open a fresh per-message token bucket. Deliberately AFTER the session is
            // ensured rather than beside the `turn-start` emit above: on the first message
            // of a chat there is no session id yet at that point, and the whole message's
            // usage would land outside any group.
            this.chatService.beginUsageGroup(this.chatService.getActiveSessionId());
            outcome = await this._runAssistantLoop(this.MAX_SCRIPT_STEPS, this._turnAbortController.signal);

            // A turn that ends with an empty transcript and no explanation is never
            // correct. A stop is the one benign case — the user knows why it ended.
            if (!outcome.rendered && outcome.kind !== "stopped") {
                console.error("[ChatPanel] turn produced no visible message", outcome);
                this._pushErrorBubble(_t('turnEndedWithoutAnswer', { reason: outcome.reason }));
            }

            if (outcome.kind === "stopped") {
                this._setStatus(_t('stopped'));
            } else if (!this._stopRequested) {
                await this._syncSessionListForCurrentProvider();
                this._sessionPicker?.setActiveSession(this.chatService.getActiveSessionId());
                this._setStatus(_t('ready'));
            } else {
                this._setStatus(_t('stopped'));
            }
        } catch (err) {
            const detail = this._toErrorText(err, _t('assistantCouldNotComplete'));
            turnError = err;

            // Our own stop is authoritative and must be checked by signal, not by error
            // shape: _handleStop aborts with a plain string reason, so the rejection that
            // unwinds the loop carries no AbortError name to recognize.
            if (this._stopRequested) {
                outcome = { kind: "stopped", reason: "stopped-by-user", rendered: false };
                this._setStatus(_t('stopped'));
            } else if (this.chatService?.isAbortError?.(err)) {
                const timedOut = /timeout|timed out|deadline/i.test(detail);
                this._pushErrorBubble(
                    timedOut
                        ? _t('requestTimedOut')
                        : _t('requestInterrupted'),
                    err
                );
                outcome = { kind: "error", reason: timedOut ? "timeout" : "interrupted", rendered: true };
                this._setStatus(_t('turnFailed'));
            } else if (this.chatService?._isBodyTooLargeError?.(err)) {
                // Distinct from a generic failure: nothing was sent, the offending
                // messages were dropped from the outgoing queue, and the next turn
                // will work — none of which "couldn't complete" conveys.
                console.error("Chat turn rejected as too large:", err);
                this._pushErrorBubble(_t('turnPayloadTooLarge'), err);
                outcome = { kind: "error", reason: "payload-too-large", rendered: true };
                this._setStatus(_t('turnFailed'));
            } else {
                console.error("Chat loop failed:", err);
                this._pushErrorBubble(_t('assistantCouldNotComplete'), err);
                outcome = { kind: "error", reason: "turn-threw", rendered: true };
                this._setStatus(_t('turnFailed'));
            }
        } finally {
            this._stopRequested = false;
            this._clearStopEscalation();
            // Ends the "turn" entry, i.e. flips _isRunning back — the status the branches above
            // just wrote survives it (see the _statusDirty rule in _renderBusy).
            this._busy.end(turnBusy);
            this._turnAbortController = null;
            unlinkSignal?.();
            this.chatService?.cancelActiveTurn?.();
            this._messageList?.removeProgress();
            this._updateInputState({ keepStatus: true });
            this._updateSessionPickerState();

            // The turn funnel. `_runAssistantLoop`'s finish() only covers the loop's own
            // returns — a throw from _ensureActiveSession or the transport bypasses it
            // entirely, so the event has to be raised here to cover every terminal path.
            this._emit("turn-complete", {
                sessionId: this.chatService?.getActiveSessionId?.() ?? null,
                userText: text,
                source,
                outcome,
                messages: this._messages.slice(),
                ...(turnError !== undefined ? { error: turnError } : {}),
            });
        }

        return outcome;
    }

    _handleStop(event?: Event): void {
        event?.preventDefault?.();
        if (!this._isRunning || this._stopRequested) return;

        this._stopRequested = true;
        this._setStatus(_t('stopping'));
        this._messageList?.updateProgress(_t('stopping'));
        this._turnAbortController?.abort("Stopped by user.");
        this.chatService?.cancelActiveTurn?.("Stopped by user.");
        // A stop only lands when the in-flight step's promise settles, which an unresponsive
        // upstream can delay for a while. Say that instead of sitting on "Stopping…" forever.
        this._clearStopEscalation();
        this._stopEscalationHandle = setTimeout(() => {
            this._stopEscalationHandle = null;
            if (!this._stopRequested) return;
            this._messageList?.updateProgress(_t('stoppingTakingLonger'));
            this._setStatus(_t('stoppingTakingLonger'));
        }, STOP_ESCALATION_MS);
        this._updateInputState({ keepStatus: true });
    }

    _clearStopEscalation(): void {
        if (!this._stopEscalationHandle) return;
        clearTimeout(this._stopEscalationHandle);
        this._stopEscalationHandle = null;
    }

    _shouldStopAssistantLoop(): boolean {
        return !!this._stopRequested || !!this._turnAbortController?.signal?.aborted;
    }

    /**
     * Run the turn to a terminal state and SAY WHICH ONE.
     *
     * Every exit reports an outcome, and `rendered` records whether the user actually
     * got something in the transcript. A turn that ends with `rendered: false` and no
     * stop behind it is a bug: the model was billed, the server logged a reply, and the
     * user saw an empty panel with no error. `_handleSubmit` surfaces that rather than
     * letting it pass as success.
     */
    async _runAssistantLoop(maxSteps: number, signal?: AbortSignal): Promise<AssistantTurnOutcome> {
        const chatModule = this.chat;
        let rendered = false;
        const finish = (kind: AssistantTurnOutcome["kind"], reason: string): AssistantTurnOutcome => {
            console.debug(`[ChatPanel] turn ended: ${kind} (${reason}), rendered=${rendered}`);
            return { kind, reason, rendered };
        };
        let allowedSteps = Math.max(1, Number(maxSteps || this.MAX_SCRIPT_STEPS || 12));
        let extensionsUsed = 0;
        let consecutiveSuccessfulScriptSteps = 0;
        let consecutiveFailedScriptSteps = 0;
        const maxConsecutiveFailedScriptSteps = 3;
        let consecutiveEmptyReplies = 0;
        const maxConsecutiveEmptyReplies = 3;

        // Idempotent-loop guard: if the assistant emits the same script body and the runtime
        // returns the same observable result twice in a row, there is nothing further the loop
        // can produce. Break with a host-feedback nudge instead of looping indefinitely.
        // Malformed steps do not get their own termination budget — they escalate. Two budgets
        // interact badly on a mixed failure sequence, and the 3-strike counter already bounds it.
        let consecutiveMalformedScriptSteps = 0;

        // Keyed on the SCRIPT alone: a model re-emitting the same code is stalling whether or not
        // the result text happens to differ (ids, timestamps).
        let lastScriptNormalized: string | null = null;
        let identicalScriptRepeats = 0;
        /** Why the loop fell through to the final answer — shapes the directive the model gets. */
        let finalAnswerReason: "step-cap" | "identical-repeat" = "step-cap";

        this._messageList?.showProgress(_t('understandingRequest'));
        this._ensurePathologyProgressBridge();

        try {
            for (let step = 0; step < allowedSteps; step++) {
                if (this._shouldStopAssistantLoop()) return finish("stopped", "stop-before-send");

                this._setStatus(step === 0 ? _t('sending') : _t('thinking'));
                // Only the activity line moves here. The note keeps whatever the assistant last
                // said about what it is doing — that outlives the silent seconds of this call.
                this._messageList?.updateProgress(step === 0 ? _t('understandingRequest') : _t('thinking'));
                this._messageList?.setProgressStep(step + 1);

                this._beginStreamStep();
                let reply: ChatMessage;
                try {
                    reply = await this.chatService.sendMessage(this._providerId!, this._messages.slice(), {
                        signal,
                        scriptTransport: this._consumeScriptTransportOverride(),
                        transportDamage: this._consumeTransportDamage(),
                        onDelta: (accumulated) => this._onStreamDelta(accumulated),
                        onStatus: (state) => this._onStreamStatus(state),
                    });
                } finally {
                    this._endStreamStep();
                }
                if (this._shouldStopAssistantLoop()) {
                    // The reply already exists and was paid for — keep it, and show it if it
                    // is a plain answer. Dropping it here is what made a stopped turn look
                    // like nothing ever happened.
                    this._messages.push(reply);
                    if (!chatModule.extractScriptFromAssistantMessage?.(reply)) {
                        this._messageList?.removeProgress();
                        this._messageList?.addMessage(reply);
                        rendered = true;
                    }
                    return finish("stopped", "stop-after-send");
                }

                if ((reply as any)?.metadata?.historyTruncatedTo != null) {
                    this._setStatus(_t('historyTruncatedHint'));
                }
                this._noteMediaRejected(reply);

                const script = chatModule.extractScriptFromAssistantMessage?.(reply);
                // A reply cut off at the output limit usually ends mid-script, which then
                // matches no fence and would quietly do nothing. Name it instead.
                const outputTruncated = (reply as any)?.metadata?.outputTruncated === true
                    || (!script && chatModule.hasUnterminatedScriptFence?.(reply) === true);
                if (outputTruncated) {
                    this._setStatus(_t('outputTruncatedHint'));
                }
                // An unusable reply sanitised down to nothing is kept out of the history it would
                // otherwise pollute: replaying an empty assistant turn teaches the model nothing
                // and some providers reject empty content outright. The guard below re-prompts
                // with explicit host feedback instead.
                // Text-based, not flag-based: a reply that is blank for ANY reason
                // (sanitised to nothing, or generated empty — a reasoning-only turn,
                // an unreadable tool call) is unusable. Trusting only the server flag
                // let a truly empty generation render as an empty bubble and finish
                // the turn as "answered".
                const unusableReply = (reply as any)?.metadata?.sanitizedToEmpty === true
                    || (reply as any)?.metadata?.emptyReply === true
                    || !String((reply as any)?.content || "").trim();
                if (!unusableReply) this._messages.push(reply);
                if (script && this._displayMode === "all") {
                    // In user-friendly mode this prose goes to the progress bubble instead, so the
                    // transcript keeps only the question and the final answer.
                    const placeholder = this._createAssistantScriptPlaceholder(reply);
                    if (!this._isHiddenInternalMessage(placeholder)) {
                        this._messageList?.addMessage(placeholder);
                    }
                }
                this._messageList?.setProgressNote(this._progressNote(reply));
                this._messageList?.updateProgress(this._progressActivity(script, null, step));

                if (!script) {
                    // The model said something the runtime could not use at all (typically a
                    // native tool-call envelope with no readable payload, sanitised away to
                    // nothing). An empty bubble presented as the final answer is how this
                    // failure used to pass for a completed turn — retry, then fail loudly.
                    if (unusableReply) {
                        consecutiveSuccessfulScriptSteps = 0;
                        consecutiveEmptyReplies += 1;
                        if (consecutiveEmptyReplies >= maxConsecutiveEmptyReplies) {
                            const userText = _t('emptyReplies', { count: maxConsecutiveEmptyReplies });
                            const visibleMessage: ChatMessage = {
                                role: "assistant",
                                content: userText,
                                parts: [{ type: "text", text: userText }],
                                metadata: { uiVariant: "error", reason: "empty-replies" } as any,
                                createdAt: new Date(),
                            };
                            this._messages.push(visibleMessage);
                            this._messageList?.removeProgress();
                            this._messageList?.addMessage(visibleMessage);
                            rendered = true;
                            this._setStatus(_t('stoppedAfterEmptyReplies'));
                            return finish("error", "empty-replies");
                        }

                        this._setStatus(_t('emptyReplyHint'));
                        const nudge =
                            "Your previous reply contained no content this runtime could read. " +
                            "If you need to act, call the run_viewer_script tool with your code (or, if tool-calling is unavailable to you, return exactly one ```xopat-script fenced block). " +
                            "Raw channel tokens pasted as text are discarded — otherwise reply again in plain text.";
                        this._pushInternalMessage({
                            role: "tool",
                            content: nudge,
                            parts: [{ type: "host-feedback", text: nudge }],
                            metadata: {
                                hiddenFromChatUi: true,
                                internalSource: "script-runtime",
                                reason: "empty-reply-guard",
                            } as any,
                            createdAt: new Date(),
                        });
                        continue;
                    }

                    consecutiveEmptyReplies = 0;
                    this._messageList?.removeProgress();
                    this._messageList?.addMessage(reply);
                    rendered = true;
                    return finish("answered", "final-answer");
                }

                consecutiveEmptyReplies = 0;

                this._setStatus(_t('executingScript'));
                this._messageList?.beginProgressStep(this._scriptStepLabel(script));

                let executionMessage: ChatMessage;
                let failedScript = false;
                try {
                    executionMessage = await chatModule.executeAssistantScript(script, { signal });
                    failedScript =
                        (executionMessage.parts || []).some((p: any) => p.type === "script-result" && p.ok === false);

                    if (failedScript) {
                        executionMessage = this._buildScriptFailureFeedback(executionMessage, script, outputTruncated);
                    }
                } catch (err) {
                    failedScript = true;
                    const errorText = err instanceof Error ? err.message : String(err);
                    executionMessage = {
                        role: "tool",
                        content:
                            "Script execution failed.\n" +
                            `Error: ${errorText}\n` +
                            "Please correct the previous response and continue.",
                        parts: [{
                            type: "host-feedback",
                            text: `Script execution failed.\nError: ${errorText}\nPlease correct the previous response and continue.`,
                        }],
                        createdAt: new Date(),
                    };
                }

                this._messageList?.endProgressStep(!failedScript);

                if (this._shouldStopAssistantLoop()) return finish("stopped", "stop-after-script");

                const failureKind = failedScript ? this._scriptFailureKind(executionMessage) : null;

                if (failedScript) {
                    consecutiveSuccessfulScriptSteps = 0;
                    if (failureKind !== "library-noise") {
                        consecutiveFailedScriptSteps += 1;
                    }
                    consecutiveMalformedScriptSteps =
                        failureKind === "malformed-script" ? consecutiveMalformedScriptSteps + 1 : 0;
                } else {
                    consecutiveSuccessfulScriptSteps += 1;
                    consecutiveFailedScriptSteps = 0;
                    consecutiveMalformedScriptSteps = 0;
                }

                this._pushInternalMessage(executionMessage);
                this._messageList?.updateProgress(this._progressActivity(script, executionMessage, step));

                const scriptKey = String(script || '').replace(/\s+/g, ' ').trim();
                if (scriptKey && scriptKey === lastScriptNormalized) {
                    identicalScriptRepeats += 1;
                } else {
                    identicalScriptRepeats = 0;
                    lastScriptNormalized = scriptKey;
                }

                // Escalate the TRANSPORT rather than spending the budget on the same surface.
                // A confirmed corruption escalates on the FIRST occurrence: the bytes provably did
                // not survive the trip, so re-asking the same way reproduces them verbatim (it
                // did, twice, in the report that motivated this). A plain syntax slip keeps the
                // 2-strike threshold — a model typo really can be fixed by retrying.
                // A reply that was CUT OFF produces the same unbalanced census as one that arrived
                // damaged, but the bytes did survive the trip — there were simply fewer of them.
                // Counting it as corruption latches the session onto the fence transport and
                // persists a `transportDamage` phrase blaming a transport that is working fine.
                const corrupted = failedScript && !outputTruncated && this._isTransportCorruption(executionMessage);
                if (corrupted) this._transportCorruptionCount += 1;

                const shouldEscalate = failedScript && !this._forceFenceTransport && !this._transportFenceLatched
                    && (corrupted || consecutiveMalformedScriptSteps >= 2 || identicalScriptRepeats >= 1);

                if (shouldEscalate) {
                    // Second corruption in one conversation is no longer a glitch — latch, and
                    // tell the server so the advice survives a reload as session metadata.
                    const latch = this._transportCorruptionCount >= 2;
                    if (latch) {
                        this._transportFenceLatched = true;
                        this._pendingTransportDamage = this._censusDamageOf(executionMessage) || 'output arrives damaged';
                    } else {
                        this._forceFenceTransport = true;
                    }
                    this._pushInternalMessage(this._makeHiddenInternalMessage(
                        "user",
                        this._buildTransportEscalationDirective(executionMessage, latch),
                        { internalSource: "script-runtime", reason: "transport-escalation" },
                    ));
                    this._setStatus(_t('retryingAfterCorruptedScript'));
                }

                if (identicalScriptRepeats >= 1 && !failedScript) {
                    // The run WORKED and the model is looping on it. That is not an error — it is
                    // a stall, so fall through to the final-answer path (which does one last send)
                    // instead of showing the user a failure for work that succeeded.
                    finalAnswerReason = "identical-repeat";
                    allowedSteps = step + 1;
                }

                if (failedScript && identicalScriptRepeats >= 2) {
                    const userText = _t('scriptRepeatedIdentical');
                    const visibleMessage: ChatMessage = {
                        role: "assistant",
                        content: userText,
                        parts: [{ type: "text", text: userText }],
                        metadata: { uiVariant: "error", reason: "identical-script-repeat" } as any,
                        createdAt: new Date(),
                    };
                    this._messages.push(visibleMessage);
                    this._messageList?.removeProgress();
                    this._messageList?.addMessage(visibleMessage);
                    rendered = true;
                    this._setStatus(_t('stoppedAfterRepeatedScript'));
                    return finish("error", "identical-script-repeat");
                }

                if (failedScript && consecutiveFailedScriptSteps >= maxConsecutiveFailedScriptSteps) {
                    const terminalError = String(executionMessage.content || _t('repeatedScriptFailuresShort'));
                    console.debug("[ChatPanel] repeated-script-failures terminal", terminalError);
                    const corruption = failureKind === "malformed-script"
                        ? this._censusDamageOf(executionMessage)
                        : null;
                    // "Unexpected token ';'" tells the reader nothing they can act on; naming the
                    // damage does — it points at the model connection rather than their request.
                    const userText = corruption
                        ? _t('scriptTransportCorrupted', { detail: corruption })
                        : _t('repeatedScriptFailures', {
                            count: maxConsecutiveFailedScriptSteps,
                            error: this._oneLineErrorSummary(terminalError),
                        });
                    const visibleMessage: ChatMessage = {
                        role: "assistant",
                        content: userText,
                        parts: [{ type: "text", text: userText }],
                        metadata: { uiVariant: "error", reason: "repeated-script-failures" } as any,
                        createdAt: new Date(),
                    };

                    this._messages.push(visibleMessage);
                    this._messageList?.removeProgress();
                    this._messageList?.addMessage(visibleMessage);
                    rendered = true;
                    this._setStatus(corruption
                        ? _t('scriptTransportCorruptedShort')
                        : _t('stoppedAfterFailures'));
                    return finish("error", "repeated-script-failures");
                }

                const isLastAllowedStep = step >= allowedSteps - 1;
                const canExtend = extensionsUsed < this.MAX_SCRIPT_STEP_EXTENSIONS;
                const shouldExtend =
                    isLastAllowedStep &&
                    canExtend &&
                    consecutiveSuccessfulScriptSteps >= this.MIN_SUCCESSFUL_PROGRESS_STEPS_BEFORE_EXTENSION;

                if (shouldExtend) {
                    allowedSteps += this.SCRIPT_STEP_EXTENSION_SIZE;
                    extensionsUsed += 1;
                    this._setStatus(_t('continuingAutomation', { steps: allowedSteps }));
                }
            }

            if (this._shouldStopAssistantLoop()) return finish("stopped", "stop-at-step-cap");

            const capText = this._buildFinalAnswerDirective(finalAnswerReason, allowedSteps);
            const capMessage: ChatMessage = {
                role: "tool",
                content: capText,
                parts: [{ type: "host-feedback", text: capText }],
                createdAt: new Date(),
            };

            this._messages.push(capMessage);
            this._messageList?.updateProgress(_t('preparingFinalAnswer'));

            this._beginStreamStep();
            let finalReply: ChatMessage;
            try {
                finalReply = await this.chatService.sendMessage(this._providerId!, this._messages.slice(), {
                    signal,
                    scriptTransport: this._consumeScriptTransportOverride(),
                    transportDamage: this._consumeTransportDamage(),
                    onDelta: (accumulated) => this._onStreamDelta(accumulated),
                    onStatus: (state) => this._onStreamStatus(state),
                });
            } finally {
                this._endStreamStep();
            }
            this._noteMediaRejected(finalReply);
            if (this._shouldStopAssistantLoop()) {
                // Same bargain as the in-loop stop: the answer exists, so show it.
                this._messages.push(finalReply);
                if (!chatModule.extractScriptFromAssistantMessage?.(finalReply)) {
                    this._messageList?.removeProgress();
                    this._messageList?.addMessage(finalReply);
                    rendered = true;
                }
                return finish("stopped", "stop-after-final-send");
            }

            if (chatModule.extractScriptFromAssistantMessage?.(finalReply)) {
                const stepLimitText = _t('stepLimitNoFinalAnswer');
                const visibleMessage: ChatMessage = {
                    role: "assistant",
                    content: stepLimitText,
                    parts: [{
                        type: "text",
                        text: stepLimitText,
                    }],
                    metadata: { uiVariant: "error", reason: "script-step-limit-without-final-answer" } as any,
                    createdAt: new Date(),
                };

                this._messages.push(visibleMessage);
                this._messageList?.removeProgress();
                this._messageList?.addMessage(visibleMessage);
                rendered = true;
                this._setStatus(_t('noFinalAnswer'));
                return finish("error", "script-step-limit-without-final-answer");
            }

            this._messages.push(finalReply);
            this._messageList?.removeProgress();
            this._messageList?.addMessage(finalReply);
            rendered = true;
            return finish("answered", "final-answer-after-step-cap");
        } finally {
            this._messageList?.removeProgress();
        }
    }

    _toErrorText(error: unknown, fallback: string): string {
        if (error instanceof Error && error.message) return error.message;
        if (typeof error === "string" && error.trim()) return error;
        return fallback;
    }

    _pushErrorBubble(summary: string, error?: unknown): void {
        const detail = this._toErrorText(error, summary);
        const message: ChatMessage = {
            role: "assistant",
            content: `${summary}\n\n${detail}`,
            parts: [{
                type: "text",
                text: `${summary}\n\n${detail}`,
            }],
            metadata: { uiVariant: "error" },
            createdAt: new Date(),
        };
        this._messages.push(message);
        this._messageList?.addMessage(message);
    }

    /**
     * The assistant's own words for what it is about to do, cut down to a hint-sized snippet:
     * the first sentences of the reply prose (the script and any reasoning removed), with viewer
     * handles resolved back to their real labels.
     */
    /** Reset per-step streaming state; deltas may start arriving right after. */
    _beginStreamStep(): void {
        this._streamStepActive = true;
        this._streamPreviewBuffer = "";
        this._fenceExitTriggered = false;
    }

    /** Close the step: the finalized reply (or error) replaces the transient preview. */
    _endStreamStep(): void {
        this._streamStepActive = false;
        this._streamPreviewBuffer = "";
        this._messageList?.endStreamingPreview();
    }

    /**
     * Streamed-delta observer. Trailing-edge coalescer (~200ms, mirroring the
     * workspace-change coalescer in chat.ts): per tick it (1) cuts the stream
     * the moment a COMPLETE ```xopat-script fence is buffered — the loop was
     * going to execute the script and re-prompt anyway, so trailing prose is
     * paid-for-and-discarded tokens — and (2) renders the preview: raw text in
     * dev ('all') mode, script/reasoning-stripped prose otherwise.
     */
    _onStreamDelta(accumulated: string): void {
        this._streamPreviewBuffer = accumulated;
        // The service cleared the buffer (server restarted the stream): the fence
        // that may have armed the early exit is gone with it, so re-arm.
        if (!accumulated) this._fenceExitTriggered = false;
        if (this._streamPreviewTickPending) return;
        this._streamPreviewTickPending = true;
        setTimeout(() => {
            this._streamPreviewTickPending = false;
            this._streamPreviewTick();
        }, 200);
    }

    /**
     * Contentless liveness from the server (`'thinking'`): the model is generating
     * reasoning, which carries no text to preview. Without it a reasoning turn shows
     * nothing at all for minutes and reads as a hung panel. Never overwrites a
     * preview that already has words — text beats a generic label.
     */
    _onStreamStatus(state: string): void {
        if (!this._streamStepActive || state !== "thinking") return;
        if (this._streamPreviewBuffer.trim()) return;
        this._messageList?.updateProgress(_t('modelThinking'));
    }

    _streamPreviewTick(): void {
        if (!this._streamStepActive) return; // reply already landed; never resurrect the preview
        const raw = this._streamPreviewBuffer;
        if (!raw) return;

        // Complete script fence → abort the remainder of the generation. Uses the extractor's
        // own reader (shared/script-text.ts): what triggers the exit is exactly what will
        // execute — including the requirement that the body hold together, so a ``` inside a
        // template literal no longer cuts the generation short mid-script. The service
        // synthesizes the partial reply under the deterministic id, so the loop proceeds with
        // zero extra latency.
        if (!this._fenceExitTriggered && hasCompleteScriptFence(raw)) {
            this._fenceExitTriggered = true;
            this.chatService.cancelActiveTurn('fence-complete');
            return;
        }

        const text = this._displayMode === "all" ? raw : this._streamPreviewProse(raw);
        if (!text.trim()) return;
        this._messageList?.updateStreamingPreview(text);
        this._messageList?.updateProgress(_t('streamingAnswer'));
    }

    /** Prose for the user-friendly preview: drop (possibly unterminated) code fences + reasoning, restore friendly names. */
    _streamPreviewProse(raw: string): string {
        // Same tag set the extractor accepts (shared/script-text.ts), so the preview never shows
        // code the runtime is about to take.
        let text = String(raw || "").replace(/```(?:xopat-script|xopat-host-script|javascript|js|typescript|ts)(?![\w-])[\s\S]*?(?:```|$)/gi, "");
        text = this._stripAssistantReasoning(text);
        return String(this.chat?.presentTextForUser?.(text) ?? text).trim();
    }

    _progressProse(reply?: ChatMessage | null): string {
        if (!reply) return "";
        const extracted = this.chat?.extractAssistantTextWithoutScript?.(reply) || "";
        const stripped = this._stripAssistantReasoning(extracted);
        const text = String(this.chat?.presentTextForUser?.(stripped) ?? stripped)
            .replace(/\s+/g, " ")
            .trim();
        if (!text) return "";

        const MAX = 200;
        let snippet = "";
        for (const sentence of text.match(/[^.!?]+[.!?]*/g)?.slice(0, 2) || []) {
            if (snippet && (snippet.length + sentence.length) > MAX) break;
            snippet += sentence;
        }
        snippet = (snippet || text).trim();
        return snippet.length > MAX ? `${snippet.slice(0, MAX).trimEnd()}…` : snippet;
    }

    /**
     * The sticky progress note: the assistant's own words, or "" when it emitted script only.
     * "" leaves the previous note standing — never overwrite the model's words with a generic
     * phrase, those belong to `_progressActivity`.
     */
    _progressNote(reply?: ChatMessage | null): string {
        return this._progressProse(reply);
    }

    _pathologyProgressAttached = false;

    /**
     * Feed the pending-turn activity line from the pathology overview walk, when that
     * module is loaded. The walk's progress dialog is backgroundable — once hidden, this
     * line is the only progress the user sees. Attached lazily at turn start because the
     * module may load after this panel; guarded on _isRunning because updateProgress
     * creates the bubble when missing, so an out-of-turn walk would conjure a phantom
     * pending-turn bubble. Loose coupling: event-only, no import.
     */
    _ensurePathologyProgressBridge(): void {
        if (this._pathologyProgressAttached) return;
        try {
            const pathology = (window as any).singletonModule?.('pathology-foundation');
            if (!pathology?.addHandler) return;
            this._pathologyProgressAttached = true;
            pathology.addHandler('overview-progress', (e: any) => {
                if (!this._isRunning) return;
                this._messageList?.updateProgress(_t('progressPathologyRegion', {
                    // The walk names the region for humans (counted from 1); `index` is its
                    // 0-based rank and only a fallback for an engine that predates the label.
                    label: e?.label || $.t('pathology.regionLabel', { number: (e?.index ?? 0) + 1 }),
                    visited: e?.nodesVisited,
                    max: e?.maxNodes,
                }));
            });
        } catch (_e) { /* pathology-foundation absent — the generic activity phrase stands */ }
    }

    /**
     * The churning activity line: what the host is doing right now, named after the scripting
     * namespace the emitted script calls (the chat is non-streaming, so nothing at all is known
     * until the whole reply lands).
     */
    _progressActivity(script?: string | null, executionMessage?: ChatMessage | null, step: number = 0): string {
        const execText = String(executionMessage?.content || "");
        const failureKind = (executionMessage as any)?.metadata?.scriptFailureKind;

        if (failureKind === "malformed-script") return _t('malformedScriptHint');
        if (failureKind) return _t('retryingAfterError');
        if (/Script execution failed/i.test(execText)) return _t('retryingAfterError');
        if (/hard cap/i.test(execText)) return _t('finishingResponse');

        const namespace = this._scriptNamespace(script);
        if (namespace) {
            const key = PROGRESS_KEY_BY_NAMESPACE[namespace];
            if (key) return _t(key);
            return _t('progressUsingCapability', { title: this.chat.namespaceTitle(namespace) });
        }
        return step === 0 ? _t('understandingRequest') : _t('continuingAnalysis');
    }

    _scriptNamespace(script?: string | null): string | undefined {
        return script ? this.chat?.getScriptNamespaces?.(script)?.[0] : undefined;
    }

    /** Trail label for one executed script — its capability, or a generic step name. */
    _scriptStepLabel(script?: string | null): string {
        const namespace = this._scriptNamespace(script);
        if (!namespace) return _t('progressRunningStep');
        return this.chat?.namespaceTitle?.(namespace) || _t('progressRunningStep');
    }
}
