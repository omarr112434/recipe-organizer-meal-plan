// Sends emails through AWS SES (on Floci locally: emails are captured, see /_aws/ses).
const { SESv2Client, SendEmailCommand, CreateEmailIdentityCommand } = require('@aws-sdk/client-sesv2');
const config = require('../../../src/shared/config');
const { AppError } = require('../errors');
const log = require('../../../src/shared/log');

// No keys in code: locally the AWS SDK reads AWS_ACCESS_KEY_ID from .env (Floci dummy "test"),
// on AWS it uses the IAM role of the copy (task role) or of the Lambda.
const ses = new SESv2Client({ region: config.aws.region, endpoint: config.aws.endpoint });

// SES only sends from a verified sender. The deploy script registers it once. Only when running
// on your PC (npm run dev) the app registers it itself (SES_AUTO_CREATE_SENDER=true), so the
// Lambda never needs the extra "create identity" permission (least privilege).
let senderReady = false;
async function ensureSender() {
  if (senderReady || !config.sesAutoCreateSender) return;
  try {
    await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: config.sesFrom }));
  } catch (error) {
    if (error.name !== 'AlreadyExistsException') throw error;
  }
  senderReady = true;
}

// Plain text only (no HTML), so nothing a user typed can be turned into a link or script.
// If SES is down we answer 503 "try again" instead of a confusing 500. The real reason
// is logged for us (error name only, never the email content or the code).
async function send(to, subject, text) {
  try {
    await ensureSender();
    await ses.send(new SendEmailCommand({
      FromEmailAddress: config.sesFrom,
      Destination: { ToAddresses: [to] },
      Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } }
    }));
  } catch (error) {
    log.error({ msg: 'email not sent', name: error.name });
    throw new AppError(503, 'EMAIL_UNAVAILABLE', 'We could not send the email right now. Please try "Send a new code" in a minute.', 60);
  }
}

function sendVerificationCode(to, code, minutes) {
  return send(
    to,
    'Your Recipe Organizer verification code',
    `Your verification code is ${code}\n\nIt works for ${minutes} minutes.\n` +
    'If you did not create an account, ignore this email.'
  );
}

// Sent when someone tries to register with an email that already has an account.
// The person on the website sees the same message as a new sign-up (no hint),
// and only the real owner of the inbox learns about it.
function sendAlreadyRegistered(to) {
  return send(
    to,
    'Someone tried to sign up with your email',
    'Someone tried to create a Recipe Organizer account with this email, but you already have one.\n\n' +
    'If it was you, just log in. If not, you can ignore this email: your account is safe.'
  );
}

function sendLoginCode(to, code, minutes) {
  return send(
    to,
    'Your Recipe Organizer login code',
    `Your login code is ${code}\n\nIt works for ${minutes} minutes.\n` +
    'If you did not try to log in, change your password: someone knows it.'
  );
}

module.exports = { sendVerificationCode, sendAlreadyRegistered, sendLoginCode };
