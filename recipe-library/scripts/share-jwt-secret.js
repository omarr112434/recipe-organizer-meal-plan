// Makes the login tokens of Ahmed Bassem's auth service work with this API on your PC:
// copies JWT_SECRET from backend/.env into import-service/.env (both git-ignored).
//   cd backend && npm run jwt:share
//
// With START.bat (docker compose) this already happens by itself: the auth service gets
// import-service/.env AND backend/.env, and backend/.env wins. This script is for running the
// auth service directly (npm run dev in import-service). The secret is never printed.
const fs = require('node:fs');
const path = require('node:path');

const backendEnv = path.resolve(__dirname, '../../backend/.env');
const authEnv = path.resolve(__dirname, '../../import-service/.env');

function readKey(text, key) {
  const line = text.split(/\r?\n/).find((row) => row.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim() : '';
}

if (!fs.existsSync(backendEnv)) {
  console.error('backend/.env is missing. Run START.bat once (or copy backend/.env.example).');
  process.exit(1);
}
const secret = readKey(fs.readFileSync(backendEnv, 'utf8'), 'JWT_SECRET');
if (secret.length < 32 || /change-me/i.test(secret)) {
  console.error('JWT_SECRET in backend/.env is missing, too short or still the example value.');
  process.exit(1);
}
if (!fs.existsSync(authEnv)) {
  console.error('import-service/.env is missing: get it privately from Ahmed Bassem first (never through Git).');
  process.exit(1);
}

let text = fs.readFileSync(authEnv, 'utf8');
const before = readKey(text, 'JWT_SECRET');
if (before === secret) {
  console.log('Already the same JWT_SECRET in backend/.env and import-service/.env.');
  process.exit(0);
}
if (readKey(text, 'OTP_SECRET') === secret) {
  console.error('OTP_SECRET in import-service/.env equals this JWT_SECRET; they must differ. Change OTP_SECRET first.');
  process.exit(1);
}
text = /^JWT_SECRET=.*$/m.test(text)
  ? text.replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`)
  : `${text.trimEnd()}\nJWT_SECRET=${secret}\n`;
fs.writeFileSync(authEnv, text);
console.log('Done: import-service/.env now has the same JWT_SECRET as backend/.env (not shown).');
