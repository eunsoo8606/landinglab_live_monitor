module.exports = {
  apps: [
    {
      name: 'live-check-agent',
      script: './app.js',
      
      // 싱글 인스턴스로 구동합니다.
      // node-cron 스케줄러가 여러 인스턴스에서 돌면 점검이 중복 실행되어 
      // 디스코드에 알림이 중복 전송될 우려가 있기 때문입니다.
      instances: 1,
      exec_mode: 'fork',
      
      // 애플리케이션이 비정상적으로 종료되었을 때 자동으로 재구동합니다.
      autorestart: true,
      
      // 코드 수정 시 자동으로 실시간 재시작되는 watch 모드는 운영 안정성을 위해 비활성화합니다.
      watch: false,
      
      // 혹시 모를 메모리 누수(Memory Leak)에 대처하기 위해 메모리가 150MB를 초과하면
      // 자동으로 프로세스를 재부팅하도록 제한을 구성했습니다.
      max_memory_restart: '150M',
      
      env: {
        NODE_ENV: 'development'
      },
      env_production: {
        NODE_ENV: 'production'
      }
    }
  ]
};
