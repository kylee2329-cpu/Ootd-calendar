# OOTD 누끼 캘린더

매일의 옷차림 사진을 **배경 자동 제거(누끼)** 해서 한 달 달력 포스터로 모아 주는 웹앱입니다.
사진은 서버로 보내지 않고 브라우저 안에서만 처리되고, **IndexedDB**에 저장되어 새로고침·오프라인에서도 그대로 남습니다.
홈 화면에 추가하면 갤럭시·아이폰에서 앱처럼 열립니다(PWA).

![PC 화면](screenshots/02-pc-filled.png)

## 주요 기능

| 기능 | 설명 |
| --- | --- |
| 포스터형 달력 | 큰 월 숫자 + 영문/한글 월 표기, 7열 그리드, 칸을 살짝 넘나드는 전신 누끼 |
| 테마 | 클래식 화이트 · 웜 크림 · 파스텔 (우측 상단 ◐ 버튼으로 즉시 전환) |
| 온디바이스 누끼 | MediaPipe `ImageSegmenter` + **DeepLab v3** 모델(2.8MB)을 앱에 내장. GPU 사용, 실패 시 CPU 자동 전환 |
| 자동 크롭 | 누끼 후 인물 영역만 잘라 칸에 꽉 차게 배치 |
| 미세 조정 | 크기(40~220%) · 좌우 · 상하, `배경 유지(원본)` 토글, `누끼 다시 따기` |
| 한 줄 메모 | 등원룩 · 하원룩 · 나들이 등 태그를 날짜 아래에 표시 |
| 저장 | IndexedDB에 Blob 그대로 저장(월별). localStorage 용량 제한 없음 |
| 고화질 PNG | 2160px 폭(월별 높이 자동, 약 2160×2030~2400)으로 캔버스에서 직접 렌더 후 다운로드 |
| 백업 | 설정 → 파일로 내보내기/불러오기(JSON, 사진 포함) |
| 가족 실시간 공유 | 헤더 `🔗 가족 공유` — 👀 부모님 보기 전용 링크 · ✏️ 함께 올리기 링크. 링크 열쇠(`#k=`) 기반 **AES-256-GCM 종단간 암호화** · 10초 폴링 (Firebase RTDB) |
| PWA | manifest + 서비스워커(앱 셸 캐시 · 누끼 엔진/모델 캐시), 홈 화면 추가 안내 |

## 가족 실시간 공유

상단 **🔗 가족 공유** → `가족과 실시간 공유`를 켜면 링크 두 개가 만들어집니다.

| 링크 | 형태 | 보이는 것 |
| --- | --- | --- |
| 👀 부모님 보기 전용 (추천) | `?album=<albumId>&mode=view#k=<열쇠>` | 달력 보기, 월 이동 `‹ ›`, `PNG 저장`, `홈 화면에 추가` 만 |
| ✏️ 함께 올리기 | `?album=<albumId>#k=<열쇠>` | 배우자 등이 같은 공유방에 사진을 올리고 편집 |

- `albumId` 는 `fam_` + 20자 난수(약 100비트)이고, 열쇠는 256비트 난수(43자 base64url)입니다.
- **암호화**: `#k=` 뒤의 열쇠로만 열리는 AES-256-GCM. 사진 Data URL·메모·제목·설정 전체를 쓰기마다 새 12바이트 IV로 암호화해 `{ v: 2, iv, ct }` 로만 저장합니다. `#` 프래그먼트는 서버로 전송되지 않으므로 열쇠는 GitHub·Firebase 어디에도 남지 않습니다.
- **열쇠가 없거나 틀리면** 복호화하지 않고 "비밀 열쇠가 포함된 전체 공유 링크로 열어주세요" 안내만 표시합니다.
- 클라우드에는 **최대 높이 720px 투명 WebP** 사본만 올라갑니다(하루 24~40KB). 이 폰의 원본은 IndexedDB에 그대로 남습니다.
- 보기 화면은 이 기기 저장소(IndexedDB)를 쓰지 않고, 10초마다 · 탭으로 돌아올 때 그 달 데이터만 다시 받아 복호화합니다(서비스워커는 `*.firebaseio.com` 을 캐시하지 않음).
- 삭제는 암호화된 `{deleted:true}` tombstone 으로 남겨 다른 기기에도 전파됩니다.
- `기존 사진 공유방에 올리기` 로 이 폰에 이미 넣어 둔 사진을 한 번에 올릴 수 있습니다.

**보안 주의**: 서버에는 암호문만 남지만, 저장소 규칙이 `".read": true` 이면 누구나 `days/<날짜>` 키 목록(어느 날 사진이 있는지)은 볼 수 있습니다.
아래 규칙처럼 `/ootd` 목록 조회를 막는 것을 권장합니다.

```json
{ "rules": { "ootd": { ".read": false, ".write": false,
  "$album": { ".read": true, ".write": true } } } }
```

## 실행

정적 파일만으로 동작합니다. 아래처럼 로컬 서버를 띄워 접속하세요.
(서비스워커는 `https` 또는 `localhost`에서만 등록됩니다.)

```bash
cd work/ootd-calendar
python3 -m http.server 8811
# 브라우저에서 http://localhost:8811 접속
```

## 사용법

1. 달력에서 **날짜 칸을 누르면** 편집 시트가 열립니다.
2. **사진 추가** → 사진을 고르면 자동으로 누끼가 따집니다(첫 1회는 모델 준비로 3~6초).
3. 크기/위치를 맞추고 메모를 넣은 뒤 **저장**.
4. 상단 **미리보기**로 버튼 없는 포스터를 확인하고, **PNG 저장**으로 이미지를 내려받습니다.

- 다른 달로 이동: `‹` `›` (월 표기를 누르면 이번 달로)
- 테마: 오른쪽 위 ◐ (또는 설정)
- 제목·월 표기(영문/한글)·공휴일 표시: 오른쪽 위 ⚙ 설정

## 홈 화면에 추가 (PWA)

- **갤럭시 · 안드로이드(Chrome)**: `⋮` → **홈 화면에 추가** → **설치**
- **아이폰(Safari)**: 공유 버튼 → **홈 화면에 추가** → **추가**

앱 안의 `홈 화면에 추가` 버튼을 누르면 기기에 맞는 안내가 열립니다.

## 배포 (GitHub Pages)

```bash
# 1) GitHub에서 ootd-calendar 빈 저장소를 만든 뒤
cd work/ootd-calendar
git init -b main
git add .
git commit -m "OOTD 누끼 캘린더 v1.0"
git remote add origin https://github.com/<사용자>/ootd-calendar.git
git push -u origin main
# 2) 저장소 Settings → Pages → Source: Deploy from a branch → main / (root) 저장
#    → https://<사용자>.github.io/ootd-calendar/ 로 접속
```

모든 경로가 상대 경로(`./`)라 하위 경로 배포에서도 그대로 동작합니다.

## 구조

```
index.html              화면 뼈대(헤더·포스터·툴바·편집/설정 시트)
css/styles.css          디자인(테마, 모바일 390px 대응)
js/app.js               상태·이벤트·편집 시트·저장/내보내기 · 가족 공유 UI
js/share.js             가족 공유(Firebase RTDB REST) · 720px 압축 · 암호문 저장 · 링크
js/crypto.js            링크 열쇠 · AES-256-GCM 암호화/복호화 (Web Crypto)
js/poster.js            포스터 렌더러(화면 표시와 PNG 내보내기 공용)
js/cutout.js            온디바이스 누끼(MediaPipe) + 마스크 정리/자동 크롭
js/db.js                IndexedDB 저장소 · 백업
js/holidays.js          양력 공휴일
sw.js                   서비스워커(앱 셸 캐시, 엔진/모델 캐시)
manifest.webmanifest    PWA 매니페스트
assets/lib/             @mediapipe/tasks-vision (자체 호스팅, wasm 포함)
assets/models/          deeplab_v3.tflite (인물 분할 모델)
assets/icon-*.png       앱 아이콘(192/512/maskable)
screenshots/            검증 스크린샷 · e2e-report.json
```

## 구현 메모

- **누끼 방식**: `@imgly/background-removal`(ONNX, 모델 80MB+) 대신 MediaPipe Tasks Vision을 선택.
  헤드리스 Chromium에서 GPU delegate로 **사진 1장 2.5~3초**(첫 모델 로드 포함 5초 내외), 모델 2.8MB로 가볍고
  오프라인 캐시가 쉬움. `selfie_segmenter`(0.25MB)보다 `deeplab_v3`의 인물 경계(머리카락·어두운 배경)가 깔끔해 채택.
- 누끼 후 알파 마스크에서 **가장 큰 연결 요소만 남기고 2px 팽창** → 주변 잔여물 제거, 이후 알파 경계를 부드럽게.
- 화면과 PNG는 **같은 `drawPoster()`** 로 그려 WYSIWYG. 달마다 주 수(5·6주)에 맞춰 포스터 높이가 달라짐.
- 용량이 부담되면 `assets/lib/wasm/vision_wasm_nosimd_internal.*`(9.3MB)를 지워도 됩니다(SIMD 미지원 구형 브라우저만 영향).

## 검증 결과

Playwright + 실제 Chromium(헤드리스)으로 사진 업로드부터 내보내기까지 자동 검증했습니다. 상세 수치는 `screenshots/e2e-report.json`.

- 사진 업로드 → 자동 누끼(투명 영역 생성) → 날짜 배치 → 저장: 6일치 성공
- 새로고침 후 IndexedDB 복원(`after_reload_has_photos: true`)
- 원본(배경 유지) 모드 저장 / 삭제 동작
- PNG 내보내기(PC 2160×2047 · 모바일 동일 규격)
- 6주짜리 달(2026-08) 레이아웃
- 서비스워커 등록·활성, **오프라인 재접속에서도 포스터 표시**
- 모바일 390×844에서 가로 스크롤 없음, 콘솔 오류 없음

## 알려진 제한

- 공휴일은 **양력 고정 공휴일**만 표시합니다(설·추석 등 음력 명절은 해마다 달라 제외).
- 아이폰 Safari는 PNG가 **파일 앱 > 다운로드**로 저장됩니다(사진 앱에 바로 들어가지 않음).
- 사진은 기기 브라우저(IndexedDB)에만 저장되므로, 기기를 바꾸기 전에 설정 → **파일로 내보내기**로 백업하세요.
