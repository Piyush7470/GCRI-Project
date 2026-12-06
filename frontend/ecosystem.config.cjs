module.exports = {
  apps: [
    {
      name: "gcrai-frontend",
      cwd: __dirname,
      script: "./node_modules/next/dist/bin/next",
      args: "start -p 3000",
      interpreter: "node",
      node_args: "--max-old-space-size=384",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "480M",
      restart_delay: 5000,
      kill_timeout: 10000,
      env: {
        NODE_ENV: "production",
        PORT: "3000",
      },
    },
  ],
};
