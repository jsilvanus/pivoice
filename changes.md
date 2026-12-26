# Changes

## 2026-12-26 — Source-rate (48 kHz) Auditor push option (`auditor.pushQuality`)

### What changed
- Added `auditor.pushQuality` (`'16k' | 'source'`, default `'16k'`) in `src/config.js`.
- Added `sampleRate` and `channels` support to `AuditorLiveClient` (`src/auditor-live.js`):
  - Scales byte-to-millisecond cursor math (`bytesPerMs = sampleRate * channels * 2 / 1000`) and max push body size (`1 s` of audio) while keeping `#preroll` at 16 kHz (`32 bytes/ms`).
  - Sends `sample_rate` and `channels` in `POST /v1/live` session metadata and `x-sample-rate` / `x-channels` headers on `POST /v1/live/{id}/audio` when pushing source-rate audio, alongside `x-capture-ms` and `x-sent-ms`.
- Wired `CaptureSupervisor`'s `source` stream (`pipe:3`, stamped by `StreamClock.at(offsetMs)`) to `AuditorLiveClient.pushPcm()` in `src/service.js` when `auditor.pushQuality === 'source'`.
- Added unit tests in `test/auditor-live.test.js` covering 48 kHz mono push headers, overlap trimming, and cursor advancement.

### Motivation
- `StreamClock` capture stamps (`x-capture-ms`) and send timestamps (`x-sent-ms`) travel on `POST /v1/live/{id}/audio` push requests, giving `liturgos-auditor` exact `wall_start`, `wall_end`, and `sent_to_auditor_ms` per utterance.
- Vocal separation models (Demucs / BS-RoFormer) for congregational singing need full-rate (44.1/48 kHz) audio rather than 16 kHz-downsampled speech audio. Pushing the existing `source` stream from `PiVoice` preserves the exact `StreamClock` timeline for both speech and singing on one unified stream, while keeping `ffmpeg`'s anti-aliased 16 kHz `pipe:1` branch intact for local Silero VAD, metering, and `preroll`.
