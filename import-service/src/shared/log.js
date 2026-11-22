// Writes one JSON object per line. On Lambda, console.log() puts "date  requestId  INFO" in front
// of every line, which breaks CloudWatch's JSON filters ({ $.event = "login" }). Writing straight to
// stdout keeps each line pure JSON, so the metric filters and alarms can read it.
function write(stream, entry) {
  stream.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
}

const log = {
  info: (entry) => write(process.stdout, { level: 'info', ...entry }),
  warn: (entry) => write(process.stdout, { level: 'warn', ...entry }),
  error: (entry) => write(process.stderr, { level: 'error', ...entry })
};

module.exports = log;
