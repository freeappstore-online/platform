# Choosing a text-to-speech model

Evidence reviewed **18 December 2026**; tracked in [#1074](https://github.com/freeappstore-online/platform/issues/1074).

Choose a model for your language, content and actual generation device. FAS does not certify a universal best voice. Catalogue approval, runtime support, server acceptance and human review are distinct: an approved model can lack a usable runner; an accepted recording can still contain pronunciation errors and remain unreviewed.

## Start with the available generation path

Consult the [live model catalogue](https://api.freeappstore.online/v1/generation/models) and its language, voice and runtime fields before creating a set. These are the current Mandarin packages, not a quality ranking:

| Package | Mandarin voices | Generation path |
| --- | ---: | --- |
| Kokoro `v1.0` | 8: four female, four male | Supported native companion runtimes. Its browser runner currently generates English only. |
| Kokoro `v1.1-zh` | 100 | Supported native companion runtimes; no supported browser generation runner. |
| MeloTTS `zh_en` | One (`melo`), supporting Chinese with embedded English | Supported native companion runtimes; no supported browser generation runner. |

These limits concern **generation**, not playback: a browser can play a published Mandarin recording without running the synthesis model. Creating jobs does not guarantee that a contributor with the required package is available. Check the current catalogue and [generation contract](community-generation.md#model-catalogue), because support can change.

An existing Mandarin app using Kokoro `v1.0` / `zm_yunxi` can keep it as a provisional comparison baseline. The historical evidence below does not justify an automatic model switch or a claim that Yunxi is best for every app. New apps should audition the supported candidates on representative content before choosing a shared narrator. Changing a voice/model creates a different recording configuration; existing recordings do not become that voice's output.

## What the historical Mandarin comparison establishes

The [Sayback study at its recorded revision](https://github.com/freeappstore-online/sayback/blob/c8c52abdfb6ebe9c99753ca50d1fd3b5e70f365d/docs/audio-voices.md) compared 57 short items (pack phrases, supplementary sentences and isolated characters) with automatic speech recognition (ASR). Its primary Whisper `small` character error rates were:

| Tested configuration | Character error rate, lower is better |
| --- | ---: |
| Kokoro `v1.0`, `zm_yunxi`, Misaki pronunciation frontend | 4.0% |
| Kokoro `v1.1-zh`, `zf_001`, tested sherpa-onnx path | 9.1% |
| MeloTTS `zh_en`, tested sherpa-onnx path | 42.2% |

This is evidence about those **configurations on that sample**, not a model-family leaderboard:

- Model, voice and pronunciation frontend varied together. Comparing each model with its appropriate frontend is useful for an end-to-end decision, but does not isolate model architecture. The study found large changes when the same Kokoro voice used a different frontend. Its Misaki result must not be assigned to today's native FAS producer merely because both use Yunxi.
- The sample contains short phrases and isolated characters, not complete story narration. ASR can repair a mispronunciation from context or hallucinate/repeat on short audio. The report records runaway transcripts.
- Only 17 of the 100 Kokoro v1.1-zh Mandarin voices were screened, using a subset of the same material. No independent held-out story set or uncertainty intervals establish how well the ordering generalizes.
- Its larger-ASR table reports Xiaoyi at **5.1%**, versus Yunxi at **5.6%**. The accompanying claim that Yunxi tied for the lowest rate is inconsistent with that table. Different metrics and recognizers did not produce one settled winner.
- Character recognition cannot establish tone sandhi, naturalness, expressive dialogue or a listener's preferred voice. No native-speaker quality certification was performed.

[Voice Compare](https://voice-compare.freeappstore.online/) supplies listening examples and intended-text cues, not a new scored ranking. Its [recorded challenge results](https://github.com/freeappstore-online/voice-compare/issues/2) include omitted content in the tested native path and a MeloTTS Mandarin numbers sample rejected as too short. That warns about an exact path/sample, not every MeloTTS configuration. The [app's provenance notes](https://github.com/freeappstore-online/voice-compare/blob/ea3c409d21e7c253b0f2fc5978e5a546f41168dd/README.md) distinguish official demos, reproduced frontends and published but unreviewed audio.

## How to use public scoreboards

Different scoreboards answer different questions. Record the retrieval date, language, dataset, model revision and metric alongside a result; do not combine their ranks into a single FAS score.

| Source | Useful evidence | Limit for Mandarin story narration |
| --- | --- | --- |
| [Open TTS Leaderboard methodology](https://github.com/huggingface/open-tts-leaderboard/blob/main/README.md) | Language-specific intelligibility (Chinese CER), speaker similarity where applicable, and inference speed | CER is an ASR proxy. UTMOS22 naturalness is reported for English only; it cannot rank Mandarin naturalness. H200 batch throughput or A100/CPU latency does not establish phone performance. Compare the same dataset/configuration. |
| [TTS Arena ranking rules](https://docs.ttsarena.org/ranking) | Blind human preferences, confidence intervals and language-specific evidence | The main board uses English. A separate language board opens after 1,000 counted votes; verify that a Chinese board has sufficient data. Models need 100 votes to appear and remain preliminary below 300. Ranking uses the confidence interval's lower bound. Short-prompt preference need not predict a complete audiobook. |
| [CN-NewsTTS Bench](https://github.com/Jayden-X-L/cn-news-tts-bench/blob/main/README.en.md) | Accuracy on risky raw Chinese news targets such as dates, numbers, symbols and mixed-script identifiers | It compares fixed product/API/voice configurations from June 2026. Strict accuracy includes unresolved targets in its denominator. News-target accuracy is not naturalness, general provider quality or a current ranking of every model version. |

A model absent from a board is not necessarily worse. Publicly benchmarked models also need a supported FAS runtime and an approved catalogue entry before community generation can use them. A high external score does not enroll a model, settle reuse terms or certify the resulting FAS audio.

## Validate the production configuration before recommending it

This is an evaluation plan, not a claim that FAS has completed a new benchmark:

1. Keep a held-out set of the app's real content: complete narrative paragraphs and dialogue, polyphones, tone-sensitive words, numbers, foreign names and mixed Chinese/English. Include short and long units and their final words. Do not silently rewrite difficult input to improve a score.
2. Pin the model/weight hash, voice, language, pronunciation frontend and lexicon/rules, quantization, speed, runtime version, device and output codec. Retain exact text/audio versions. Test the actual produced AAC and playback path, not only an upstream demo.
3. Use ASR and structural checks as diagnostics for omissions, insertions, repetitions, incomplete tails and bursts. Keep failures and denominators visible. Compare like-for-like recognizers and normalization, and report uncertainty rather than treating small score differences as decisive.
4. Have competent native/bilingual people listen blind to the same passages. Assess meaning-changing pronunciation, completeness, tones, pacing, dialogue and sustained listening comfort separately. Keep preference separate from accuracy. AI/ASR scores do not mark an artifact Reviewed.
5. Measure cold download/load, warm generation latency, time to first audio, memory and generation time relative to audio duration on representative devices. Assess availability, reuse terms and operating cost separately from speech quality.

Publish a recommendation with its scope: for example, “preferred by these listeners for these Mandarin story passages using this exact runtime,” plus date, sample size, evidence and known failures. Recheck after a model, frontend or runtime change. Until then, use labels such as **available**, **pilot baseline** or **needs listening review**, not **best Mandarin model**.

The existing [human review workflow](community-generation.md#threat-model) remains authoritative: people judge audio quality; scores, queue completion and server acceptance do not replace review of the exact recording version.
