module.exports = {
  apps: [
    {
      name: 'me.json Server',
      script: './index.js',
      env_production: {
        NODE_ENV: 'production',
        watch: false,
      },
    },
  ],
};
