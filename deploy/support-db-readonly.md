# 문의하기 봇 읽기 전용 DB 계정 만들기

문의하기 봇이 선수·계정·솔랭 알림 기록을 조회하려면 운영 DB(MySQL)에 **읽기 전용 계정**이 필요하다. 이 문서는 DB 담당자가 따라 하는 절차다. 비밀번호·DB 주소 같은 값은 이 문서에 적지 않고, 채팅·티켓·커밋에도 남기지 않는다.

## 1. 왜 이 방식인가

- 봇은 질문마다 **정해진 SELECT 4종**만 실행한다(`src/support/db.ts`). LLM 이 SQL 을 쓰지 않는다.
- 회원·기기·토큰 테이블은 읽지 않는다. 선수와 선수 계정 단위 정보만 본다.
- 계정을 봇 전용으로 따로 두면 문제가 생겼을 때 이 계정만 끊으면 되고, 권한이 SELECT 뿐이라 DB 를 바꿀 수 없다.
- 서버(EC2)의 공인 IP 한 곳에서만 접속하도록 묶는다.

## 2. 필요한 권한 범위

| 테이블 | 용도 |
|---|---|
| `players` | 선수 이름 검색 |
| `player_riot_account` | 선수의 등록 계정, 계정 중복 확인, 마지막 조회 시각 |
| `player_solo_rank_game` | 최근 솔랭 감지·종료·종료 알림 기록 (스트리머 모드 추정) |
| `player_solo_rank_push_delivery` | 솔랭 알림 발송 결과 |

SELECT 만 준다. INSERT·UPDATE·DELETE·DDL 은 주지 않는다.

## 3. 시작 전 확인 (담당자)

- 오늘 경기 일정 시간대를 피한다. 계정 추가는 서비스에 영향이 없지만, 방화벽 변경과 재접속이 겹치지 않게 한다.
- DB 버전과 TLS 지원 여부를 확인한다.

```sql
SELECT VERSION();
SHOW VARIABLES LIKE 'have_ssl';
SHOW VARIABLES LIKE 'require_secure_transport';
SHOW VARIABLES LIKE 'time_zone';
SELECT user, host FROM mysql.user WHERE user LIKE 'support%';
```

- `support_ro` 가 이미 있으면 새로 만들지 말고 기존 권한을 `SHOW GRANTS` 로 먼저 본다.

## 4. 계정 만들기

`<서버 공인 IP>` 는 웹·AI 서버(EC2)가 밖으로 나가는 주소다. 서버에서 `curl ifconfig.me` 로 확인한다(2026-12-28 확인 값은 담당자에게 따로 전달). **탄력적 IP(Elastic IP)가 아니면 서버를 정지·시작할 때 주소가 바뀌어 접속이 끊긴다.** AWS 콘솔의 EC2 > 탄력적 IP 에서 이 주소가 연결돼 있는지 먼저 확인한다.

`<DB_NAME>` 은 서비스 DB 이름, `<강한 비밀번호>` 는 담당자가 직접 만든 무작위 20자 이상이다(채팅으로 주고받지 않는다).

```sql
CREATE USER 'support_ro'@'<서버 공인 IP>'
  IDENTIFIED BY '<강한 비밀번호>'
  REQUIRE SSL
  WITH MAX_USER_CONNECTIONS 5;

GRANT SELECT ON `<DB_NAME>`.`players` TO 'support_ro'@'<서버 공인 IP>';
GRANT SELECT ON `<DB_NAME>`.`player_riot_account` TO 'support_ro'@'<서버 공인 IP>';
GRANT SELECT ON `<DB_NAME>`.`player_solo_rank_game` TO 'support_ro'@'<서버 공인 IP>';
GRANT SELECT ON `<DB_NAME>`.`player_solo_rank_push_delivery` TO 'support_ro'@'<서버 공인 IP>';

SHOW GRANTS FOR 'support_ro'@'<서버 공인 IP>';
```

- `REQUIRE SSL`: 공인 IP 로 접속하므로 통신을 암호화한다. DB 가 TLS 를 지원하지 않으면(3번의 `have_ssl` 이 `DISABLED`) 이 줄을 빼지 말고 먼저 TLS 를 켠다. TLS 없이 공인망으로 비밀번호를 보내지 않는다.
- `MAX_USER_CONNECTIONS 5`: 봇의 연결 풀이 최대 3개라 여유 2개를 둔다. 봇에 문제가 생겨도 DB 연결을 다 잡아먹지 못한다.
- 열 단위로 더 좁히고 싶으면 `GRANT SELECT (열1, 열2) ON ...` 도 되지만, 열 이름이 코드와 어긋나면 봇이 오류가 난다. 4개 테이블 전체 SELECT 를 권한 기본값으로 둔다.

## 5. 네트워크 열기

DB 가 공인 IP 라면 보안 그룹(또는 방화벽)에서 **3306 인바운드를 `<서버 공인 IP>/32` 한 곳만** 허용한다. 0.0.0.0/0 은 허용하지 않는다. 기존에 같은 서버의 다른 규칙이 있으면 그 규칙을 바꾸지 말고 추가만 한다.

DB 가 같은 VPC 안(RDS 등)이면 공인 IP 가 아니라 사설 주소로 연결하고, 계정의 허용 호스트도 서버의 사설 IP(또는 서브넷)로 바꾼다. 어느 쪽인지는 담당자가 확인해 알려 준다.

## 6. 연결 확인 (서버에서)

AWS 콘솔 > EC2 > 해당 인스턴스 > 연결 > 세션 관리자로 접속해 확인한다. 비밀번호는 프롬프트에 직접 입력한다(명령어 인자나 SSM 명령에 쓰지 않는다. 기록이 남는다).

```
mysql -h <DB 주소> -u support_ro -p --ssl-mode=REQUIRED <DB_NAME>
```

접속한 뒤 다음을 확인한다.

```sql
SELECT 1;
SELECT player_id, player_name FROM players LIMIT 3;
SELECT COUNT(*) FROM player_riot_account;
SELECT COUNT(*) FROM player_solo_rank_game;
SELECT COUNT(*) FROM player_solo_rank_push_delivery;

INSERT INTO players (player_name) VALUES ('x');
SELECT * FROM <4개 외의 아무 테이블> LIMIT 1;

SELECT NOW(), @@session.time_zone, @@global.time_zone;
```

- 앞의 SELECT 들은 성공해야 한다.
- `INSERT` 와 4개 외 테이블 조회는 **권한 오류로 실패해야 한다.** 성공하면 즉시 `DROP USER` 한다.
- 마지막 줄의 시각은 백엔드 서버(JVM)의 시간대와 같은 기준이어야 한다. 봇이 "마지막 솔랭 시각까지 몇 분"을 DB 의 `NOW()` 와 저장된 시각의 차이로 계산하므로, 시간대가 다르면 진단이 틀어진다(예: 9시간 차이). 다르면 알려 달라.

## 7. 서버 환경변수

AI 서버는 EC2 의 `/etc/warding/ai.env` 를 읽는다. 세션 관리자에서 직접 편집한다(`sudo vi /etc/warding/ai.env`).

| 이름 | 값 |
|---|---|
| `SUPPORT_DB_HOST` | DB 주소 |
| `SUPPORT_DB_PORT` | 3306 (기본값이면 생략) |
| `SUPPORT_DB_USER` | `support_ro` |
| `SUPPORT_DB_PASSWORD` | 담당자가 만든 비밀번호 |
| `SUPPORT_DB_NAME` | `<DB_NAME>` |
| `SUPPORT_DB_SSL` | `true` (서버 인증서를 검증한다). 자체 서명 인증서라 검증에 실패하면 `insecure`(암호화만 하고 검증은 하지 않음)를 임시로 쓰고, CA 를 맞춘 뒤 `true` 로 올린다 |

저장한 뒤 컨테이너를 다시 만들어야 새 값이 적용된다(`docker restart` 로는 env 파일이 다시 읽히지 않는다). AI 레포의 `deploy` 워크플로우를 수동 실행하거나, 서버의 배포 스크립트를 다시 돌린다.

적용 후 컨테이너 시작 로그의 `문의 봇 db=true` 가 찍히는지 확인한다(`docker logs warding-ai`).

## 8. 봇에서 확인

앱의 마이페이지 > 고객센터/문의 > "솔랭 알림이 안와요" 에서 실제 선수 이름으로 검색해 본다. 선수가 나오고 진단 결과 문구가 나오면 연결된 것이다.

## 9. 회수·교체

- 비밀번호 교체: `ALTER USER 'support_ro'@'<서버 공인 IP>' IDENTIFIED BY '<새 비밀번호>';` 후 서버 env 를 바꾸고 컨테이너를 다시 만든다.
- 즉시 차단: `DROP USER 'support_ro'@'<서버 공인 IP>';` 봇은 DB 연결을 잃고 해당 기능만 "자동 안내를 사용할 수 없어요"와 문의 양식 안내로 내려간다. 다른 기능은 영향이 없다.
- 서버 IP 가 바뀌면 계정의 허용 호스트와 방화벽 규칙을 새 IP 로 바꾼다.

## 10. 담당자 요청 체크리스트

- [ ] 서버 공인 IP 가 탄력적 IP 인지 확인
- [ ] `have_ssl` 확인(필요하면 TLS 활성화)
- [ ] 4절 SQL 실행 (비밀번호는 담당자가 생성)
- [ ] 5절 인바운드 규칙 추가
- [ ] 6절 검증(쓰기 실패 확인, 시간대 확인)
- [ ] 7절 서버 env 입력 후 재배포
- [ ] 8절 앱에서 확인
