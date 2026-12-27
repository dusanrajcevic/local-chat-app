function appError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.expose = true;
  if (details && typeof details === 'object') {
    for (const key of ['code', 'action', 'details']) {
      if (details[key] !== undefined) error[key] = details[key];
    }
  }
  return error;
}

function normalizeRequestError(error) {
  if (error?.type === 'entity.parse.failed') return appError(400, 'Request body contains invalid JSON.');
  if (error?.type === 'entity.too.large') return appError(413, 'Request body is too large.');
  if (error?.type === 'charset.unsupported' || error?.type === 'encoding.unsupported') {
    return appError(415, 'Request body encoding is not supported.');
  }
  return error;
}

function errorHandler(err, req, res, _next) {
  const error = normalizeRequestError(err);
  const status = Number(error.status || error.statusCode || 500);
  if (status >= 500) console.error(error);
  const body = {
    error: error.expose ? error.message : 'Something went wrong.'
  };
  if (status < 500 && error.expose) {
    if (error.code) body.code = error.code;
    if (error.action) body.action = error.action;
    if (error.details !== undefined) body.details = error.details;
  }
  res.status(status >= 400 && status < 600 ? status : 500).json(body);
}

module.exports = { appError, normalizeRequestError, errorHandler };
