// PM2 settings for the live server. One copy only: the timed jobs and the per-address limits live in it.
module.exports = {
  apps: [{
    name: 'ride-with-the-warriors-server',
    script: 'dist/index.js',
    instances: 1,
    exec_mode: 'fork',
    // Longer than the 10 seconds the server takes to finish open requests (src/index.ts).
    kill_timeout: 15000,
  }],
};
