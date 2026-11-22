// Starts the API on your PC (npm run dev). Lambda uses src/app.js directly.
const config = require('./shared/config');
const { createApp } = require('./app');

const problems = config.check();
if (problems.length > 0) {
  problems.forEach((problem) => console.error(JSON.stringify({ level: 'error', msg: 'config problem', problem })));
  process.exit(1);
}

createApp().listen(config.port, () => {
  console.log(JSON.stringify({ level: 'info', msg: `import-service listening on http://localhost:${config.port}` }));
});
