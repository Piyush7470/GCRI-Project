module.exports = {
  apps: [
    {
      name: "gcrai-backend",
      cwd: __dirname,
      script: "dist/index.js",
      interpreter: "node",
      node_args: "--max-old-space-size=512",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "640M",
      restart_delay: 5000,
      kill_timeout: 10000,
      env: {
        NODE_ENV: "production",
        PORT: "5090",
      },
    },
  ],
};
