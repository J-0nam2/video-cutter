# 사용한 외부 소프트웨어

이 앱은 영상 처리를 위해 아래 소프트웨어를 그대로 포함해 배포합니다.

| 파일 | 소프트웨어 | 라이선스 | 소스 |
|---|---|---|---|
| `vendor/ffmpeg/` | @ffmpeg/ffmpeg 0.12.15 | MIT | https://github.com/ffmpegwasm/ffmpeg.wasm |
| `vendor/util/` | @ffmpeg/util 0.12.2 | MIT | https://github.com/ffmpegwasm/ffmpeg.wasm |
| `vendor/core/` | @ffmpeg/core 0.12.10 (FFmpeg, x264 등 포함) | GPL-2.0-or-later | https://github.com/ffmpegwasm/ffmpeg.wasm (빌드 스크립트), https://ffmpeg.org |

`vendor/core/` 는 GPL-2.0-or-later 입니다. 이 파일들의 소스 코드와 빌드 방법은 위 저장소에서 받을 수 있습니다.
이 앱 자체의 코드(`index.html`, `app.js`, `sw.js`)도 GPL-2.0-or-later 로 배포합니다.
