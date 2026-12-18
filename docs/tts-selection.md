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
| [Artificial Analysis Controlled Voice Arena](https://artificialanalysis.ai/text-to-speech/leaderboard/controlled-voice) and [methodology](https://artificialanalysis.ai/methodology/text-to-speech) | Separate Mandarin human-preference fits with native-language raters, standardized male/female reference voices and 95% confidence intervals | This controlled-voice test uses cloning, not a comparison of every stock narrator. Select Mandarin and the relevant category; its English board and US-English pronunciation benchmark are not Mandarin evidence. API price/latency does not establish FAS local-runtime performance. |
| [TTS Arena ranking rules](https://docs.ttsarena.org/ranking) | Blind human preferences, confidence intervals and language-specific evidence | The main board uses English. A separate language board opens after 1,000 counted votes; verify that a Chinese board has sufficient data. Models need 100 votes to appear and remain preliminary below 300. Ranking uses the confidence interval's lower bound. Short-prompt preference need not predict a complete audiobook. |
| [CN-NewsTTS Bench](https://github.com/Jayden-X-L/cn-news-tts-bench/blob/main/README.en.md) | Accuracy on risky raw Chinese news targets such as dates, numbers, symbols and mixed-script identifiers | It compares fixed product/API/voice configurations from June 2026. Strict accuracy includes unresolved targets in its denominator. News-target accuracy is not naturalness, general provider quality or a current ranking of every model version. |

### Public Mandarin snapshot checked on 18 December 2026

The [Open TTS Chinese view, results v1.10.0 (17 December)](https://huggingface.co/spaces/hf-audio/open_tts_leaderboard?languages=zh&version=1.10.0) ranks these fixed/default-voice configurations among 20 rows with complete selected-dataset coverage. Chinese character error rates are macro-averaged across Seed-TTS, CV3-Eval, MiniMax and ZTTS2-Mini-clean:

| Configuration | Chinese macro CER, lower is better | Position in this view |
| --- | ---: | ---: |
| `k2-fsa/OmniVoice` | 1.08% | 1 |
| `FunAudioLLM/Fun-CosyVoice3-0.5B-2512 (RL)` | 1.18% | 2 |
| `OpenMOSS-Team/MOSS-TTS` | 1.43% | 3 |
| `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` | 1.46% | 4 |
| `hexgrad/Kokoro-82M` | 2.33% | 14 |

The [retrieval record](assets/tts-scoreboard-2026-12-18.json) retains filters, metric definitions, revision pins, selected results and the public API request. CosyVoice3 RL uses a fixed reference voice per language. This is a dated snapshot of one eligible view, not an exhaustive quality ranking. The Kokoro row uses `zf_xiaobei` and weight revision `f3ff3571791e39611d31c381e3a41a3af07b4987`, as recorded by the [backend voice configuration](https://github.com/huggingface/open-tts-leaderboard/blob/main/kokoro/submit_jobs.sh) and [revision pins](https://github.com/huggingface/open-tts-leaderboard/blob/main/model_revisions.json). It is not the historical Yunxi/Misaki experiment. Its Chinese CER ranges from 0.31% on MiniMax to 6.70% on ZTTS2-Mini-clean; dataset choice changes the conclusion. Do not compare its 2.33% with the old Whisper-based 4.0% as if they used the same data, recognizer and normalization. No MeloTTS or Yunxi-specific row in this view validates their relative ordering.

The table retains an explicitly labelled **UTMOS (en)** column under the Chinese filter: those values are English naturalness predictions. Throughput is measured on H200; Kokoro's backend processes items serially while other backends may batch. These are not FAS CPU/phone latency measurements. None of the four leading configurations above is enrolled by this documentation change.

The [TTS Arena public models response](https://tts-agi-tts-arena-v2.hf.space/api/models) reported Chinese **155 counted votes**, **1,000 required**, and `ready: false` at this checkpoint. There was no ready Chinese human-preference board **in TTS Arena** to use as a recommendation. This does not apply to the separate Artificial Analysis Mandarin evaluations described above. Live counts will change; check the language-specific state again rather than copying the English rank. Use the scoreboard as a source to shortlist and investigate candidates, not as a replacement for the production evaluation below.

### Mandarin human preferences in Artificial Analysis

The same-day [Artificial Analysis Controlled Voice board](https://artificialanalysis.ai/text-to-speech/leaderboard/controlled-voice), with **Mandarin / 普通话** and category **All**, contained 35 Mandarin rows. The default page displays English; select Mandarin before interpreting its ranks. The retrieved Mandarin data began:

| Configuration | Elo | Reported 95% interval |
| --- | ---: | --- |
| Seed TTS 3.0 | 1322 | 1296–1348 |
| Eleven v4 | 1298 | 1278–1318 |
| Eleven v4 Turbo | 1279 | 1259–1299 |
| LingX-TTS 2.0 | 1266 | 1245–1287 |

The [retrieval record](assets/tts-aa-2026-12-18.json) preserves the language/category and extraction evidence. The leading intervals overlap; the displayed order alone does not establish a decisive preference difference. These four configurations were listed as closed weights. Kokoro, MeloTTS and a Yunxi-specific configuration were absent from the 35 rows, which is not evidence of poor quality.

According to its [methodology](https://artificialanalysis.ai/methodology/text-to-speech), the Mandarin comparison uses a professionally recorded native male and female reference voice and first-language-screened raters, with independent language fits. This gives human preference evidence that the ASR tables lack. It tests standardized voice cloning, however, not the stock voices or local runtime currently used by FAS. Elo is relative to that board; it is not a pronunciation-accuracy percentage, a CPU speed measurement or a guarantee of sustained story fidelity. Its separate pronunciation-robustness benchmark currently uses a pinned US-English voice, so do not label those results Mandarin accuracy.

A model absent from a board is not necessarily worse. Publicly benchmarked models also need a supported FAS runtime and an approved catalogue entry before community generation can use them. A high external score does not enroll a model, settle reuse terms or certify the resulting FAS audio.

## Validate the production configuration before recommending it

This is an evaluation plan, not a claim that FAS has completed a new benchmark:

1. Keep a held-out set of the app's real content: complete narrative paragraphs and dialogue, polyphones, tone-sensitive words, numbers, foreign names and mixed Chinese/English. Include short and long units and their final words. Do not silently rewrite difficult input to improve a score.
2. Pin the model/weight hash, voice, language, pronunciation frontend and lexicon/rules, quantization, speed, runtime version, device and output codec. Retain exact text/audio versions. Test the actual produced AAC and playback path, not only an upstream demo.
3. Keep format, duration, timing and output-integrity checks separate from listening judgments. External ASR research can inform a shortlist, with its recognizer, normalization, failures and denominators recorded, but it does not certify a FAS recording. The platform verifier makes no AI calls and does not compute WER/CER; this guide adds none. People check omissions, insertions, repetitions, incomplete tails and pronunciation in the actual audio. Report uncertainty rather than treating small benchmark differences as decisive.
4. Have competent native/bilingual people listen blind to the same passages. Assess meaning-changing pronunciation, completeness, tones, pacing, dialogue and sustained listening comfort separately. Keep preference separate from accuracy. AI/ASR scores do not mark an artifact Reviewed.
5. Measure cold download/load, warm generation latency, time to first audio, memory and generation time relative to audio duration on representative devices. Assess availability, reuse terms and operating cost separately from speech quality.

Publish a recommendation with its scope: for example, “preferred by these listeners for these Mandarin story passages using this exact runtime,” plus date, sample size, evidence and known failures. Recheck after a model, frontend or runtime change. Until then, use labels such as **available**, **pilot baseline** or **needs listening review**, not **best Mandarin model**.

The existing [human review workflow](community-generation.md#threat-model) remains authoritative: people judge audio quality; scores, queue completion and server acceptance do not replace review of the exact recording version.
