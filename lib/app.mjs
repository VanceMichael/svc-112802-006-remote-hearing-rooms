import { createServer } from 'node:http';
import { DomainError, createState } from './domain.mjs';
import * as service from './service.mjs';

/**
 * 只使用 Node.js 标准库的 JSON HTTP 接口。请求体以 action 命名业务动作；
 * 当事方/联络点身份来自请求体或 X-Party / X-Link 头，服务层仍会再检查，
 * 不依赖传输层做授权。
 */
export function createApp({ initialState, nowAt = null } = {}) {
  const state = initialState ?? createState();
  if (nowAt !== null) state.nowAt = nowAt;

  return async function handle(request, response) {
    let payload = null;
    let status = 200;
    try {
      const request_ = await readJson(request);
      const party = headerValue(request, 'x-party');
      const link = headerValue(request, 'x-link');
      const role = headerValue(request, 'x-role');
      payload = await service.dispatch(state, request_, { party, link, role });
    } catch (error) {
      payload = errorPayload(error);
      status = error instanceof DomainError ? error.status : 500;
    }
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(payload));
  };
}

export function startServer({ port = 0, initialState, nowAt = null } = {}) {
  const server = createServer(createApp({ initialState, nowAt }));
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function headerValue(request, name) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value ?? null;
}

function readJson(request) {
  if (request.method === 'GET') {
    const url = new URL(request.url, 'http://localhost');
    return Promise.resolve(Object.fromEntries(url.searchParams));
  }
  return new Promise((resolve, reject) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      text += chunk;
      if (text.length > 1_000_000) {
        reject(new DomainError('请求体过大', 'BODY_TOO_LARGE', 413));
        request.destroy();
      }
    });
    request.on('end', () => {
      if (text.trim() === '') return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new DomainError('请求体不是有效 JSON', 'BODY_INVALID_JSON', 400));
      }
    });
    request.on('error', reject);
  });
}

function errorPayload(error) {
  if (error instanceof DomainError) {
    return { error: { code: error.code, message: error.message, details: error.details } };
  }
  return { error: { code: 'INTERNAL', message: error.message } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8080);
  const { port: boundPort } = await startServer({ port });
  console.log('remote-hearing-rooms listening on http://127.0.0.1:' + boundPort);
}
