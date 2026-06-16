require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cron = require('node-cron');

const app = express();
const PORT = process.env.PORT || 3000;

// 모니터링 대상 사이트 리스트 파싱
// 환경 변수가 비어 있거나 없을 경우의 오작동을 예방하기 위해 방어 코드를 추가했습니다.
const targetsRaw = process.env.MONITOR_TARGETS || '';
const targets = targetsRaw
  .split(',')
  .map(url => url.trim())
  .filter(url => url.length > 0);

// 각 사이트의 이전 상태를 메모리에 기록하기 위한 맵 객체입니다.
// 중복된 장애 알림이 디스코드로 도배되는 현상을 방지하기 위해 이전 상태(status)와 마지막 응답 데이터를 기록합니다.
const sitesState = {};

// 맵 객체 초기값 설정
targets.forEach(url => {
  sitesState[url] = {
    isAlive: true,        // 최초 구동 시점에는 정상 상태라고 가정하고 시작합니다.
    lastChecked: null,    // 마지막 점검 시각
    statusCode: null,     // 마지막 HTTP 응답 상태 코드
    errorMessage: null,   // 에러 발생 시 에러 메시지
    responseTimeMs: 0     // 응답 속도 (ms)
  };
});

// JSON 포맷의 디스코드 알림 메시지 발송 함수
// 에러 발생 시 모니터링 애플리케이션 자체의 장애로 헬스체크가 중단되지 않도록 내부 예외 처리를 구성했습니다.
async function sendDiscordNotification(url, isAlive, detail = '') {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  
  // 웹훅 URL이 설정되지 않았거나 예시 값일 경우 알림을 생략하고 콘솔 로그로 대체합니다.
  if (!webhookUrl || webhookUrl.includes('YOUR_DISCORD_WEBHOOK_URL_HERE')) {
    console.warn(`[Discord Warning] 웹훅 URL이 설정되지 않아 알림이 취소되었습니다. 상태: ${isAlive ? '정상' : '장애'} - 대상: ${url}`);
    return;
  }

  // 디스코드에 더 시각적이고 직관적인 정보를 전달하기 위해 Rich Embed 형식으로 메시지를 구성했습니다.
  const color = isAlive ? 3066993 : 15158332; // 초록색(정상 복구) / 빨간색(장애 발생)
  const statusEmoji = isAlive ? '✅ [복구 완료]' : '🚨 [장애 발생]';
  const timeString = new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });

  const embedMessage = {
    embeds: [
      {
        title: `${statusEmoji} 사이트 상태 변경 감지`,
        color: color,
        fields: [
          { name: '대상 URL', value: url, inline: false },
          { name: '상태', value: isAlive ? '정상 작동 중 (UP)' : '응답 없음/에러 (DOWN)', inline: true },
          { name: '상태 세부정보', value: detail || (isAlive ? '정상 상태로 복구되었습니다.' : '연결 실패'), inline: true },
          { name: '감지 시각', value: timeString, inline: false }
        ],
        footer: {
          text: 'LiveCheck 상태 감지 봇'
        }
      }
    ]
  };

  try {
    await axios.post(webhookUrl, embedMessage);
    console.log(`[Discord Link] 디스코드로 알림이 발송되었습니다. Target: ${url}`);
  } catch (error) {
    // 디스코드 API 장애 등의 영향으로 전체 루프가 중단되지 않도록 에러만 기록합니다.
    console.error(`[Discord Link Error] 디스코드 메시지 전송 실패: ${error.message}`);
  }
}

// 개별 사이트 점검 함수
// 타임아웃 처리를 기본값(10초)으로 지정하여, 무한 대기로 인한 스케줄러 먹통 현상을 예방했습니다.
async function checkSite(url) {
  const startTime = Date.now();
  const previousState = sitesState[url] || { isAlive: true };
  const currentState = {
    isAlive: true,
    lastChecked: new Date().toISOString(),
    statusCode: null,
    errorMessage: null,
    responseTimeMs: 0
  };

  try {
    // 3xx, 4xx, 5xx 등의 코드가 와도 axios가 즉시 throw하지 않고 우리가 직접 판단하기 위해 validateStatus 옵션을 제공합니다.
    const response = await axios.get(url, {
      timeout: 10000, 
      validateStatus: function (status) {
        return true; // 어떠한 HTTP 상태 코드도 에러로 처리하지 않고 그대로 받아옵니다.
      },
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36 LiveCheck/1.0'
      }
    });

    currentState.statusCode = response.status;
    currentState.responseTimeMs = Date.now() - startTime;

    // HTTP 상태 코드가 200번대(정상)인 경우에만 정상 작동 중인 것으로 판단합니다.
    if (response.status >= 200 && response.status < 300) {
      // Vercel 트래픽 초과 차단 페이지 등 HTML 본문에 오류 안내 문구가 삽입되는 케이스를 검사합니다.
      const responseDataString = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      
      if (responseDataString.includes('temporarily paused') || responseDataString.includes('Deployment Paused')) {
        currentState.isAlive = false;
        currentState.errorMessage = 'Vercel Deployment Paused 감지';
      } else {
        currentState.isAlive = true;
      }
    } else {
      currentState.isAlive = false;
      currentState.errorMessage = `HTTP Status: ${response.status}`;
    }
  } catch (error) {
    // 네트워크 단절, DNS 확인 실패, 타임아웃 등의 예외 상황을 감지합니다.
    currentState.isAlive = false;
    currentState.statusCode = null;
    currentState.errorMessage = error.message;
    currentState.responseTimeMs = Date.now() - startTime;
  }

  // 상태가 정상에서 비정상으로, 혹은 비정상에서 정상으로 변할 때만 알림을 보냅니다. (중복 전송 방지)
  if (previousState.isAlive && !currentState.isAlive) {
    // 정상 -> 장애
    console.log(`[Status Changed] ${url} is DOWN. Detail: ${currentState.errorMessage}`);
    await sendDiscordNotification(url, false, currentState.errorMessage);
  } else if (!previousState.isAlive && currentState.isAlive) {
    // 장애 -> 정상 복구
    console.log(`[Status Changed] ${url} is UP. Recovery Time: ${currentState.responseTimeMs}ms`);
    await sendDiscordNotification(url, true, `응답 시간: ${currentState.responseTimeMs}ms (HTTP ${currentState.statusCode})`);
  }

  // 최신 상태를 메모리에 업데이트합니다.
  sitesState[url] = currentState;
}

// 전체 점검 루프 실행기
async function runAllChecks() {
  console.log(`[Health Check] 점검 시작 시간: ${new Date().toLocaleString()}`);
  
  // 병렬 처리를 통해 모든 사이트를 동시에 점검하여 점검 효율을 높였습니다.
  const checkPromises = targets.map(url => checkSite(url));
  await Promise.all(checkPromises);
  
  console.log(`[Health Check] 점검 완료 시간: ${new Date().toLocaleString()}`);
}

// API 라우터 설정 (외부에서 현재 감지 결과를 JSON으로 조회할 수 있는 엔드포인트)
app.get('/status', (req, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    targets_count: targets.length,
    results: sitesState
  });
});

app.get('/', (req, res) => {
  res.send('<h1>LiveCheck Monitoring Agent is running!</h1><p>Check status at <a href="/status">/status</a></p>');
});

// Express 서버 실행
app.listen(PORT, () => {
  console.log(`================================================`);
  console.log(` LiveCheck Agent Server started on port ${PORT}`);
  console.log(` Monitoring Targets: ${targets.join(', ')}`);
  console.log(`================================================`);

  // 서비스 구동 시 최초로 한 번 점검을 실행하여 현재 상태 정보를 확보합니다.
  runAllChecks();

  // 설정된 cron 주기에 맞춰 스케줄링을 활성화합니다.
  const interval = process.env.CHECK_INTERVAL || '*/1 * * * *';
  cron.schedule(interval, () => {
    runAllChecks();
  });
});
