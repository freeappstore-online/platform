# Browser voice models for VibeCode

Assessment for [#994](https://github.com/freeappstore-online/platform/issues/994),
2026-12-12. This is research; it enables no model download or third voice mode.

Good browser-local TTS exists. Kokoro is the established candidate; the newer
tiny-voca family deserves a small device trial because its download is much
smaller. Neither gives a universal low-latency guarantee across phones and
browsers. Deliver the requested browser-voice/API choice first.

## Three different paths

- **Browser speech synthesis:** the browser/OS supplies the voices, avoiding an
  application-managed neural model download. Quality and availability depend on
  the device. A voice may use a remote service: `localService` distinguishes this,
  so this mode must not promise that every voice works offline.
  [MDN](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService)
- **Local neural TTS:** application code downloads a model, phonemizer and runtime,
  then synthesizes on the device. Download, initialization, memory, power and
  browser compatibility are part of the experience.
- **Voice API:** a remote provider synthesizes submitted text with the user's
  configured access. Network and provider latency replace local model startup.
  These are all text-to-speech options, not full speech recognition or a
  real-time speech-to-speech conversation model.

## Practical shortlist

| Candidate | Evidence | Implication for VibeCode |
| --- | --- | --- |
| Kokoro-82M / kokoro-js | Established local browser library, WebAssembly/WebGPU support and sentence-streaming interface. Upstream recommends fp32 on WebGPU. Apache-2.0 weights/code. | The most familiar integration, but a substantial first download. Use its samples to choose a voice; do not assume every quantization/device gives equal quality. [Library](https://github.com/hexgrad/kokoro/tree/main/kokoro.js), [ONNX model](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) |
| Original tiny-voca | 4.5M parameters, two American-English voices, ONNX Runtime Web demo and sentence-at-a-time playback. Code/weights Apache-2.0; dataset CC BY 4.0. An experimental plain-JS path packages model plus phonemizer into about 8 MB. | A promising small browser option. English only; rare names and unusual spellings need listening tests. Sentence playback is not continuous waveform streaming. [Project](https://github.com/n4ze3m/tiny-voca), [JS experiment](https://github.com/n4ze3m/tiny-voca/blob/main/js/README.md) |
| tiny-voca-english | 4.54M parameters, eight English voices/styles, 21.4 MB ONNX model, Apache-2.0. Includes pronunciation fixes and published audio samples. | Worth testing for assistant replies. Its Python-oriented model card is not proof that these particular weights/phonemizer work unchanged in an existing browser wrapper. [Model card](https://huggingface.co/oddadmix/tiny-voca-english) |

The tiny-voca-english author's reported roughly 322-times-real-time result uses
four-thread native ONNX execution. Its leaderboard comparison is explicitly a
local evaluation, not an official leaderboard entry. The original project's
plain-JS timings are Node/Bun on an Apple M5. None establishes phone-browser
first-audio latency. Download size also excludes runtime/frontend assets unless
the source explicitly packages them together.

## What this repository already establishes

The existing [browser worker](../../packages/sdk/src/generation-kokoro/worker.ts)
uses Kokoro fp32 on WebGPU, falling back to q8 WebAssembly; its
[download constants](../../packages/sdk/src/generation-kokoro/index.ts) are about
326 MB and 92 MB respectively. This runner currently accepts English voices.
Its AAC/WebCodecs requirements serve submitted narration files; direct reply
playback need not inherit that encoding requirement.

The [recorded background-generation checks](../community-generation.md#running-in-the-background)
include a 12-sentence WASM job taking 326 seconds visible and 336 seconds hidden,
and a roughly two-minute first download. Those older long-job observations are
not a current interactive-reply benchmark, nor evidence that every Kokoro device
is slow. They do rule out describing our present path as uniformly instant.

## Suggested next decision

Keep native browser synthesis as the lightweight default and make the paid API
explicit. Before adding an opt-in local-neural choice, try tiny-voca and Kokoro on
one representative desktop and an actual phone. Compare one short reply and one
paragraph containing names, numbers and coding terms. Record cold download/load,
warm time to first audible sentence, generation time versus audio duration, and
memory; listen for correctness as well as naturalness. No such new measurement
was performed for this assessment.

Pin model/runtime/phonemizer revisions and notices, run synthesis in a cancellable
worker, cache only after an explicit download choice, and keep an honest fallback
when GPU/CPU performance is unsuitable. ONNX Web needs the matching model, WASM
and worker assets under the application's CSP; a model file alone is not the
whole integration. [Deployment requirements](https://onnxruntime.ai/docs/tutorials/web/deploy.html)
