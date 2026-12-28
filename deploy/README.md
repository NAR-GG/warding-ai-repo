# AI 서버 배포 (기존 웹 EC2 에 컨테이너 추가)

`main` 머지 → `deploy.yml` → 타입체크·테스트 → ECR 푸시 → SSM 으로 EC2 에서 `deploy-ai.sh` 실행.
웹(`warding-mobile-repo`)의 배포 방식과 같은 경로이고, 같은 EC2(`warding-web`)에 컨테이너를 하나 더 올린다.

## 구조와 선정 근거

```
브라우저 → https://warding.kr/ad-ai/... → 호스트 nginx → 127.0.0.1:4000 (warding-ai 컨테이너)
```

- **같은 EC2 의 컨테이너 하나.** 사용량이 작다(MAU 약 9,000 중 광고를 신청하려는 일부, 포스터 하나에 호출 최대 4번, 서버 한도는 하루 100건·동시 3건).
  새 인스턴스는 고정비와 관리 대상만 늘어 과하다고 판단했다.
- **메모리 상한 512MB(`--memory`, swap 없음).** 이미지를 메모리에 올리는 서버라, 문제가 생기면 이 컨테이너만 죽고 운영 웹은 영향을 받지 않게 한다.
- **`127.0.0.1` 에만 연다.** 인터넷에 공개되지 않고 같은 서버의 nginx 만 닿는다. 이 서버는 인증이 없고 호출이 곧 Gemini 비용이라 공개 주소를 만들지 않았다.
  브라우저는 `warding.kr` 만 부르므로 도메인·인증서·CORS 설정이 새로 필요 없다.
- **작업 상태는 메모리(Map).** 30분 보관, 이미지 최대 20장. 컨테이너를 다시 띄우면 진행 중인 작업과 수정 횟수가 사라진다. S3 는 재시작 유지·신청서 연결이 필요해질 때 붙인다.
- **한계:** 서버가 한 대라 인스턴스 장애에는 무방비다. 이 기능이 멈춰도 운영 웹은 영향을 받지 않는다.

## 처음 한 번 할 일 (사람이 한다)

**확인(배포 전)** — EC2 에서 사용 가능 메모리가 약 700MB 이상 남는지 본다. 부족하면 새 인스턴스로 옮긴다(컨테이너 설정은 같다).
```
free -m
docker stats --no-stream
```

**AWS**
1. ECR 리포지토리를 만든다(예: `warding-ai`).
2. 이 레포(`NAR-GG/warding-ai-repo`)의 `main` 브랜치만 신뢰하는 배포용 IAM 역할을 만든다. 권한은 해당 ECR 푸시,
   `ssm:SendCommand`(해당 인스턴스·`AWS-RunShellScript`), `ssm:GetCommandInvocation` 만 준다. 기존 웹 배포 역할을 재사용하지 않는다.
3. EC2 인스턴스 프로파일은 이미 ECR 읽기 권한이 있으므로 그대로 쓴다. 보안그룹 변경은 없다(80·443 만 연 상태 유지, 4000 은 열지 않는다).

**EC2**
1. 환경변수 파일 `/etc/warding/ai.env` 를 만든다(권한 600). **`GEMINI_API_KEY` 값은 서버에서 직접 입력한다. 이 레포·채팅·로그에 적지 않는다.**
   ```
   PORT=4000
   ALLOWED_ORIGIN=https://warding.kr
   TRUST_PROXY=1
   HOURLY_LIMIT_PER_IP=5
   DAILY_LIMIT=100
   DAILY_GENERATIONS_PER_IP=1
   MAX_CONCURRENT=3
   GEMINI_API_KEY=<서버에서 입력>
   QDRANT_URL=http://warding-qdrant:6333
   GEMINI_TEXT_MODEL=<서버에서 확인한 텍스트 모델 이름>
   GEMINI_EMBEDDING_MODEL=<서버에서 확인한 임베딩 모델 이름>
   SUPPORT_MIN_SCORE=0.5
   SUPPORT_DB_HOST=<읽기 전용 DB 호스트>
   SUPPORT_DB_PORT=3306
   SUPPORT_DB_USER=support_ro
   SUPPORT_DB_PASSWORD=<서버에서 입력>
   SUPPORT_DB_NAME=<DB 이름>
   ```
   `NODE_ENV=production` 이므로 `GEMINI_API_KEY` 가 비어 있으면 컨테이너가 시작하지 않는다(가짜 이미지로 조용히 동작하지 않게 하려는 장치).
2. 웹 nginx 설정(`/etc/nginx/conf.d/warding-web.conf`)의 `server` 블록 안에 `deploy/nginx-ai-location.conf` 내용을 넣고
   `sudo nginx -t && sudo nginx -s reload`. `X-Forwarded-For` 를 `$remote_addr` 로 덮어써서 사용자가 위조한 값을 받지 않는다(서버는 마지막 값만 쓴다).
3. 프리뷰(`preview.warding.kr`)에서도 쓰려면 프리뷰 nginx 에 같은 블록을 넣는다.

**GitHub (이 레포 Settings → Secrets and variables → Actions)**

| 종류 | 이름 | 값 |
|---|---|---|
| Secret | `AWS_DEPLOY_ROLE_ARN` | 위 2번의 역할 ARN |
| Variable | `AWS_REGION` | 리전 |
| Variable | `ECR_REPOSITORY` | ECR 리포지토리 이름 |
| Variable | `EC2_INSTANCE_ID` | 웹 EC2 의 `i-` 인스턴스 ID |

## 배포·롤백

- 배포: `src/**`·`package.json`·`Dockerfile`·`deploy/**` 를 바꾼 PR 이 `main` 에 머지되면 자동이다. 수동 실행은 Actions 탭의 `deploy` → `Run workflow`.
- 롤백: 같은 워크플로우를 `image_tag` 에 **이전 커밋 SHA** 로 실행한다. ECR 에 남아 있는 태그만 된다.
- 헬스체크 실패 시 이전 이미지를 같은 설정으로 다시 띄우고 배포를 실패 처리한다. 배포·재시작 중에는 진행 중인 작업이 사라진다.

## 문의 봇 (RAG + 읽기 전용 DB 조회)

- **답변(RAG):** 서버가 시작할 때와 30분마다 `NAR-GG/warding-mobile-repo` `main` 의 `wiki/features`·`overview.md` 를 GitHub 에서 직접 읽는다(공개 저장소라 토큰이 필요 없다). 파일 목록의 sha 가 지난번과 같으면 아무것도 하지 않고, 바뀌었으면 제목 단위로 쪼개 Gemini 임베딩으로 새 Qdrant 컬렉션에 넣은 뒤 별칭(`support_docs`)을 한 번에 바꾸고 옛 컬렉션을 지운다. 그래서 위키를 `main` 에 머지하면 30분 안에 배포 없이 봇에 반영되고, 교체 중에도 검색이 끊기지 않는다. 갱신이 실패하면 지난 색인을 그대로 쓴다. GitHub 무인증 API 는 시간당 60회라 갱신 한 번에 2회를 쓰는 30분 주기는 안전하다.
  - 로컬에서 쓰는 중인 위키를 시험하려면 `SUPPORT_DOCS_DIR=<wiki 폴더>` 를 준다(GitHub 대신 그 폴더를 읽는다). `pnpm index-docs` 는 같은 갱신을 한 번 즉시 실행한다.
- **디스코드 미러링:** `SUPPORT_DISCORD_WEBHOOK_URL`(**포럼 채널**의 웹훅 주소, 비밀이라 서버 환경변수 파일에만 둔다)이 있으면 사용자가 문의하기 화면에서 나눈 대화가 디스코드 포럼 스레드 하나로 실시간 올라간다. 첫 메시지에서 스레드를 만들고(`thread_name`, 제목은 첫 메시지와 세션 앞 6자), 이후 같은 세션의 메시지는 `thread_id` 로 이어 쓴다. 세션과 스레드의 대응은 서버 메모리에만 있어(6시간 보관, 최대 500세션, 세션당 80메시지) 서버를 재시작하면 새 스레드가 열린다. 멘션은 모두 막고(`allowed_mentions.parse=[]`) 링크 미리보기는 끈다. 스레드 id 는 응답의 `channel_id` 로 읽는데 Discord 문서에 명시돼 있지 않아 **처음 연결할 때 실제 스레드에 이어 쓰이는지 확인한다.** 단방향이라 디스코드에서 단 답은 사용자에게 가지 않는다. 이 경로는 `/api/support/relay` 이고 IP당 시간당 300회(`relayHourlyLimitPerIp`)로 제한한다.
- **진단(DB):** 선수·계정 단위로만 읽는다. 쓰는 테이블은 `players`, `player_riot_account`, `player_solo_rank_game`, `player_solo_rank_push_delivery` 뿐이고 회원·기기 테이블은 읽지 않는다. 읽기 전용 계정에는 이 네 테이블의 `SELECT` 만 준다. 읽기 전용 계정을 만드는 절차는 [support-db-readonly.md](./support-db-readonly.md) 에 있다.
- **Qdrant:** 같은 EC2 의 컨테이너(`warding-qdrant`, 512MB)이고 포트를 호스트에 열지 않는다. 두 컨테이너는 `warding` 네트워크로만 통신한다. `QDRANT_IMAGE` 는 확인한 버전 태그로 고정해 쓴다.
- **스트리머 모드 판정은 추정이다.** 최근 30일 기록의 80% 이상이 "게임이 끝난 뒤에 감지"(`detected_at` 이 `game_ended_at` 보다 60초 이상 앞서지 않음)이면 스트리머 모드로 본다. 실제 스트리머 계정으로 확인한 뒤 기준을 조정한다.
- **시간대:** 진단이 `NOW()` 와 `detected_at` 의 차를 DB 안에서 계산하므로, 백엔드(JVM)와 DB 세션 시간대가 같아야 맞다. 서버에서 한 번 확인한다.

## 웹 연결 (이 PR 범위 밖, AI 서버가 뜬 뒤 별도 PR)

`warding-mobile-repo` 의 `Dockerfile.web`·`deploy-web.yml` 이 `NEXT_PUBLIC_AI_API_URL=/ad-ai` 를 빌드 인자로 넘기게 한다.
이 값이 없으면 `/ads/draft` 는 '준비 중' 안내만 보인다.

## 확인하지 못한 것

- Docker 이미지 빌드(이 PC 에서 Docker 엔진을 켜지 못했다), `deploy-ai.sh` 실제 실행, 워크플로우 실행, nginx 설정 반영은 모두 실서버에서 처음 확인해야 한다.
- Gemini 요금은 Google 요금표로 확인해야 한다.
