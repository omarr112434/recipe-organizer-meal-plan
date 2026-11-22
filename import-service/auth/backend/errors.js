// 1b: AppError class: safe HTTP errors with a status and a code


class AppError extends Error {
  constructor(status, Code, message, retryAfterSeconds) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = Code;
    this.retryAfter = retryAfterSeconds; // optional: sent to the browser as the Retry-After header
  }
}


function fromDbError(error) {
    switch (error.code) {
        case '23505':
            return new AppError(409, 'CONFLICT', 'This already exists');
        case '23514':
        case '23502':
        case '22001':
        case '22P02':
            return new AppError(400, 'VALIDATION_ERROR', 'Some of the data is invalid');
        case '23503':
            return new AppError(404, 'NOT_FOUND', 'Some of the data is not found');
        case '57014':
            return new AppError(503, 'BUSY', 'The server is busy. Please try again.', 5);
        default:
            return null;
    }
}

module.exports = { AppError, fromDbError };