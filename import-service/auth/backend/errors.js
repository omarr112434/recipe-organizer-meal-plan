// Safe errors. An AppError carries the HTTP status, a short code and a message that is fine to
// show the user. The error handler in src/app.js sends ONLY these; any other error becomes a plain
// 500 "Something went wrong", so stack traces, SQL and table names never leak (information disclosure).
class AppError extends Error {
  constructor(status, code, message, retryAfterSeconds) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfterSeconds; // optional: sent to the browser as the Retry-After header
  }
}

// Database rule broken -> a safe AppError (the database is the last line of defence: its CHECK,
// UNIQUE and foreign-key rules refuse bad data even if the code above it had a bug).
function fromDbError(error) {
  switch (error.code) {
    case '23505': // unique value already used
      return new AppError(409, 'CONFLICT', 'This already exists');
    case '23514': // CHECK rule broken
    case '23502': // required value missing
    case '22001': // text too long
    case '22P02': // wrong type, e.g. not a valid id
      return new AppError(400, 'VALIDATION_ERROR', 'Some of the data is invalid');
    case '23503': // points to a row that does not exist
      return new AppError(404, 'NOT_FOUND', 'Some of the data is not found');
    case '57014': // query stopped by the statement timeout (DoS guard)
      return new AppError(503, 'BUSY', 'The server is busy. Please try again.', 5);
    default:
      return null;
  }
}

module.exports = { AppError, fromDbError };
