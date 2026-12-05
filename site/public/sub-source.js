// Who wrote a subtitle file: shared by watch.js (labels) and the unit tests (src/ai/agent.test.mjs).
// subs/<id>/<lang>.json from YouTube: {is_auto, lines} (is_auto true = YouTube's automatic captions).
// subs/<id>/<lang>.json from pipeline/transcribe.py (speech recognition by a model): {source: "ai", is_auto: true, kind: "ai", …}.
// tr/<id>/<lang>.json: always a model's translation (TrDoc, source "ai"), except local sample data (source "fixture").

/** The transcript itself was written by a model, so the original row gets the "AI transcript" tag. YouTube's own
 *  automatic captions are is_auto without a source and stay as they are. */
export const isAiTranscript = (doc) => !!doc && doc.source === 'ai' && doc.is_auto === true

/** Sources of a second row that are not AI: the talk's own language, a subtitle track of the viewer's language, local
 *  sample data, and "track" (watch.js reading such a track itself). Anything else, unknown values included, gets the
 *  "AI translation" tag: an unlabelled AI line is the mistake we cannot make. */
export const NOT_AI = ['original', 'subtitles', 'fixture', 'track']
export const isAiTranslation = (source) => !NOT_AI.includes(source)

/** The second row's source when watch.js reads a track of the viewer's language from subs/ (not tr/): a human or
 *  official track is "track"; YouTube's automatic captions or a model's transcript are labelled as AI. */
export const trackSource = (doc) => (doc && !doc.is_auto && doc.source !== 'ai' ? 'track' : 'ai')
