# Chat module events

`ChatModule` extends `XOpatModuleSingleton`, which extends `OpenSeadragon.EventSource` — so
events are raised on the module instance and consumed the usual way:

```js
const chat = singletonModule('vercel-ai-chat-sdk');

chat.addHandler('turn-complete', (e) => {
    if (e.outcome.kind !== 'answered') return;
    const reply = e.messages[e.messages.length - 1];
    console.log('assistant said:', reply?.content);
});
```

All events fire for **every** turn regardless of origin — typed in the composer, dictated, or
driven programmatically through the [headless API](README.md#headless-api). The `source` field
distinguishes them.

A throwing handler is caught and logged; it can never break a turn.

---

## `turn-start`

Raised once the user message is on the transcript, before the first model call.

```ts
interface ChatTurnStartPayload {
    sessionId: string | null;
    userText: string;
    source: "user" | "voice" | "api" | string;
}
```

## `turn-complete`

Raised exactly once per started turn, on **every** terminal path — normal answer, user stop,
step-cap exhaustion, transport failure, and session-creation failure.

> Note for maintainers: `_runAssistantLoop`'s internal `finish()` covers only the loop's own
> returns. A throw from `_ensureActiveSession` or the transport unwinds around it, so this
> event is raised from `ChatPanel.sendText`'s `finally` instead. Do not move it into `finish()`.

```ts
interface ChatTurnCompletePayload extends ChatTurnStartPayload {
    outcome: {
        kind: "answered" | "stopped" | "error";
        /** Which exit fired: "final-answer", "stopped-by-user", "timeout", "turn-threw", … */
        reason: string;
        /** Did the user actually get a message out of it? */
        rendered: boolean;
    };
    /** Snapshot of the client transcript at the moment the turn ended. */
    messages: ChatMessage[];
    /** Present only when the turn ended by throwing. */
    error?: unknown;
}
```

## `utterance-appended`

Raised when a user utterance is appended to the transcript **without** running an assistant
turn — i.e. via `appendTranscriptUtterance` or a voice submit while transcript-only mode is on
(`setTranscriptOnlyMode(true)`, used by dictation/reporting flows that own their LLM work).
Real turns never raise it — they raise `turn-start`/`turn-complete`; `messages-changed` fires
for both kinds. Cadence note: transcript-only voice submits per transcribed segment, so during
continuous speech this fires roughly every `voice.transcriptMaxSegmentMs` (default 7 s) plus
transcription latency — not once per silence-delimited turn.

```ts
interface ChatUtteranceAppendedPayload {
    sessionId: string | null;
    text: string;
    source: ChatTurnSource;
    message: ChatMessage;
    /** False when the server-side persist failed and the message is session-local only. */
    persisted: boolean;
}
```

## `messages-changed`

Raised whenever the client transcript moves — including *during* a turn, as script steps and
host feedback land. This is what an observer follows to watch a turn in progress.

```ts
interface ChatMessagesChangedPayload {
    sessionId: string | null;
    messages: ChatMessage[];
    change: "append" | "replace" | "clear";
    /** The appended message; `change === "append"` only. */
    message?: ChatMessage;
}
```

## `session-changed`

```ts
interface ChatSessionChangedPayload {
    sessionId: string | null;
    session: ChatSession | null;
    reason: "created" | "loaded" | "cleared";
}
```

## `busy-changed`

Raised whenever the panel's set of running phases changes — a turn, a session hydration, a model
catalogue fetch, an attachment upload, boot. Every in-panel indicator (the header progress bar,
the status line, the disabled controls) derives from the same registry, so an observer that wants
its own "chat is working" affordance should follow this rather than infer from `turn-start`.

`primary` is the highest-priority running phase, i.e. the one whose text the status line shows.
Both fields are empty/`null` exactly when the panel is idle.

```ts
interface ChatBusyChangedPayload {
    /** Distinct running phases, highest priority first. */
    kinds: ChatBusyKind[];
    primary: ChatBusyKind | null;
}

type ChatBusyKind =
    | "turn" | "session-load" | "session-create" | "login"
    | "attachment" | "models" | "sessions" | "provider" | "boot";
```

## `provider-registration-failed`

Raised when a detached managed provider registration (`registerManagedProvider`) exhausted all
retry attempts. Registration runs in the background — plugins no longer await it in
`pluginReady`, so nothing on the boot path observes the failure; the panel shows a persistent
failure notice with a Retry action (`ChatModule.retryFailedProviderRegistrations()` is the same
entry point, callable headlessly), and this event is the headless observers' counterpart.
Payload: `{ label: string | null, reason: string }` — the human provider name the registering
plugin supplied and a one-line description of the final error.

## `voice-state`

Raised on every voice on/off transition — manual dictation start/stop, hands-free arm/disarm, and
every self-shutoff (inactivity, watchdog, session end, Send-flush) — so an observer can track the
shared capture instead of polling. Payload: `ChatVoiceStatePayload`
(`{ listening, auto, paused }`).

`paused: true` (with `auto: true`, `listening: false`) is the **edit pause**: the user started
typing/moving the caret in the composer, so hands-free released the microphone rather than fight
them for the box — appended speech rewrites the value and drags the caret to the end mid-correction.
Sending (Send / Ctrl+Enter) or emptying the composer resumes capture. Speech that landed during the
pause is parked and queued with the resume, so the pause never costs an utterance. The controller
API is `pauseForEdit()` / `resumeAuto()` (`isPaused` to read it); an external driver that fills the
composer itself should call them around its edits.

## `voice-ui`

Raised when the composer's voice surface changes state — `listening`, `processing`, `held`,
`paused`, `idle` — and, while listening, whenever the speech detector's verdict flips. Payload:
`{ state, speaking }`, where `speaking` is true only for `listening` frames the VAD judged as
voice. Never fires per level tick (the meter repaints ~30×/s; an indicator changes a few times a
sentence), so it is safe to render straight into a "Listening / Speaking" label. `voice-state` is
the on/off transition; this is what the capture hears in between.

## `voice-language`

Raised once per dictation, when the speech-to-text module has pinned the language it is
transcribing in (under `voice.language: "auto"`, after two consecutive segments agreed).
Payload: `{ language }` — a BCP-47 primary subtag (`ja`, `en`, `cs`). A deployment that pins
`voice.language` to a code never raises it. Each `voice-segment`'s `metrics` also carry
`language` (what the recognizer reported for that segment) and `languageHint` (what the request
said; undefined = detected).

## `voice-hold`

Raised when hands-free speech stops being auto-submitted and starts collecting as a draft, and
again when that draft is released. The mic keeps listening while the assistant computes; once it
has been busy longer than `voice.busyHoldMs` (default 4000, `0` disables) the user is waiting
rather than asking, so further speech — plus anything already queued — is appended to the
composer as editable text instead of being concatenated into the next message. It leaves the
hold only on an explicit act: the Send button (or Ctrl/Cmd+Enter), or a whole utterance matching
the spoken confirm phrases (`autoModeConfirmPhrases`; `autoModeDiscardPhrases` drops it instead).
Auto mode keeps running across all of them.

`active: false` covers release, discard and teardown alike. A discard is a retraction: the draft
is stripped from the composer, the words are re-reported as `mode: "discarded"` `voice-segment`s
so an observer can un-bank them, they never reach the transcript, and a microphone paused for
editing is resumed. A teardown (idle-off, watchdog, stop) instead leaves the draft in the
composer untouched and salvages pending speech as `mode: "flush"`.
Never fires in transcript-only mode, which has no assistant turn to wait out.

```ts
interface ChatVoiceHoldPayload {
    active: boolean;
    /** The held text as transcribed, when opening/extending the hold. */
    text: string;
}
```

## `voice-window`

Raised as rolling transcript windows are assembled from transcribed segments: `{ index, text,
fromSegment, toSegment, final }`. `final: false` windows are provisional and may be superseded.

## `voice-partial`

Raised with **provisional** text while the user is still speaking — only when the deployment
enabled the speech-to-text live preview (`modules["speech-to-text"].realtime.enabled`). It is a
display aid: the text comes from a second, streaming recognizer, never reaches the transcript,
is not gated or filtered, and is superseded by the next `voice-segment` (whose text may differ).
Show it; never store it, submit it, or feed it to a model.

```ts
interface ChatVoicePartialPayload {
    /** The utterance in progress, as heard so far. Replaces the previous partial. */
    text: string;
    provisional: true;
    /** True once the live recognizer closed this utterance; the next partial starts a new one. */
    settled: boolean;
    /** Index the next `voice-segment` of this capture will carry. */
    segmentIndex: number;
}
```

## `voice-segment`

Raised for every recognized speech segment, **including ones the noise/language gates
rejected** (`accepted: false`) — those never become chat turns, so this is the only place
they are observable. In continuous mode accepted segments are reported **as they are
transcribed** (mid-monologue, before the turn boundary), so observers see live progress.
`mode: "flush"` marks a segment salvaged from a shutdown path that could not be appended to
the transcript (`accepted: true`, `index: -1`) — accepted speech that never became a chat
message. A flush emits one event **per segment**, repeating texts already reported in
`continuous` mode, so an observer that buffers speech can recognise the repeat rather than
bank the same utterance twice under a second label.

`mode: "discarded"` is the one mode that asks observers to **remove** text (`accepted: false`,
`index: -1`): the user threw away a held draft, so speech already reported as accepted is
retracted. It too emits one event per segment with the original texts, so an exact match
un-banks what a buffer stored. A buffer that ignores the mode will keep the words and — since
`accepted` is `false` — mislabel them as gate-rejected speech.

```ts
interface ChatVoiceSegmentPayload {
    text: string;
    /** Turn index within the current continuous capture; `-1` for one-shot dictation. */
    index: number;
    accepted: boolean;
    mode: "once" | "continuous" | "flush" | "discarded";
    /**
     * `continuous` only: the audio this text came from. Without it a three-word
     * transcript of a ten-second segment and a three-word transcript of a three-word
     * utterance are the same record, so a session trace cannot tell a bad model from
     * bad audio.
     */
    metrics?: {
        index?: number;        // the capture's own segment index
        audioMs?: number;      // wall clock, silence included
        voicedMs?: number;     // detected speech within it
        speechSpanMs?: number; // first to last detected speech — the ratio rule's denominator
        maxPeak?: number;      // loudest sample 0..1; 0 = digital silence (never uploaded)
        silenceMs?: number;    // the trailing-silence window that cuts a segment
        tracked?: boolean;     // false = no Web Audio, the above are absent not zero
        bytes?: number;        // encoded audio sent to the driver
        latencyMs?: number;    // driver round-trip
        reportedDurationMs?: number; // what the backend measured (verbose_json)
        contextChars?: number; // rolling-context characters the decoder was primed with
        driverId?: string;     // the driver that ANSWERED — never the configured one
        model?: string;
        noSpeechProb?: number; avgLogprob?: number; compressionRatio?: number; // Whisper's own verdicts
        filtered?: string[];   // text filters that altered the raw decode
        probe?: boolean; failOpen?: boolean; flush?: boolean;
    };
}
```

`driverId` / `model` are stamped from the result, so a fallback's output is never
filed under the primary recognizer's name (the live path no longer falls back
silently at all — see the speech-to-text README, "Drivers & the fallback chain").
`noSpeechProb` is what the consumer gate trusts first: at ≥ 0.6 the model itself
says it heard silence.

## `voice-gate`

Raised for every recorded segment that did **not** reach the transcript, with why — the
speech-to-text module's `segment-empty` / `segment-gated` / `segment-discarded` /
`segment-filtered` / `segment-trimmed` / `segments-abandoned` events forwarded for the
capture the composer owns. Beside `voice-segment` these make a session dump complete: ten
uploads with no outcome used to be indistinguishable from a quiet room, when in fact the
endpoint had answered 200 with an empty body for two minutes. `abandoned` is the one loss a
consumer judging the live transcript's completeness must hear about: segments captured but
never transcribed because the queue was dropped at stop (`{indices, bytes, audioMs, reason}`).

```ts
interface ChatVoiceGatePayload {
    kind: "empty" | "gated" | "discarded" | "filtered" | "trimmed" | "window-empty" | "abandoned";
    index?: number;
    indices?: number[];      // abandoned: every segment the drop took
    // kind-specific: reason ("no-speech" | "silent" | "session-ended"), filters, emptied,
    // words, dropped, minVoicedMs, probe, overlapMs, rawText …
    // plus the audio facts of the segment: audioMs, voicedMs, speechSpanMs, maxPeak,
    // latencyMs, driverId, model, noSpeechProb, avgLogprob, reportedDurationMs
    [field: string]: unknown;
}
```

## `voice-transcribing`

Raised when transcription of a captured segment begins (`active: true`) and ends
(`active: false`, on success or failure). Reflects **actual in-flight transcription batches**
(the underlying module raises `transcription-started` when its in-flight count leaves 0), not
the capture-session lifetime, and only fires on transitions. Lets an observer show a
"transcribing…" indicator away from the composer (the report-assist panel uses it for its
busy spinner).

```ts
interface ChatVoiceTranscribingPayload {
    active: boolean;
}
```

## `voice-error`

Raised when transcription fails outright — all drivers exhausted, or a permanent
driver-configuration error. In hands-free mode the segment otherwise just resolves empty and
the session continues, so this is the only signal an observer gets that the audio was lost.

Also raised with `code: "stale-session"` when the capture stops producing heartbeats. That
one comes twice over: first with `recoverable: true` while the microphone is being re-opened
in place (nothing is lost, the dictation continues), and only then — if the restarts are
exhausted — without it, as the terminal failure. **An observer must branch on `recoverable`**:
treating the recovery notice as a failure turns a hiccup into a dead-looking report.

```ts
interface ChatVoiceErrorPayload {
    message: string;
    /** True for a driver-configuration error that will keep failing until fixed. */
    permanent: boolean;
    code?: string;
    /** The voice layer is already recovering; show a transient notice, not an error. */
    recoverable?: boolean;
}
```

---

## Payload types

All payload interfaces are declared globally in [`types/shared.d.ts`](types/shared.d.ts) —
no import needed in module/plugin TypeScript.
