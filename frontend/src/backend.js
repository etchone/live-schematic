'use strict';

// Request layer: every backend call of the extension goes through createClient,
// which runs in the extension host. The preview page has no network access; it
// only exchanges messages with the host. The client is plain Node with an
// injected fetch, so the tests drive it without a socket.
//
// One request is one call with an AbortSignal: a superseded load aborts its
// pending reads so a slow answer never lands beside a newer one. The extension
// host is also the only caller of POST /api/reload: the page's Refresh button
// and the Refresh command ask it to rescan the project before reading a graph.

const SEGMENT = /^[^/?#\s]+$/;

class BackendError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'BackendError';
    this.status = options.status ?? 0;
    this.url = options.url ?? null;
  }
}

function normalizeBaseUrl(text) {
  let url;
  try {
    url = new URL(String(text ?? '').trim());
  } catch {
    throw new BackendError(`The Live Schematic backend URL is not a URL: ${JSON.stringify(text)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BackendError(`The Live Schematic backend URL must be http or https, got ${url.protocol}`);
  }
  return url.href.replace(/\/+$/, '');
}

// One path segment. Hierarchical instance names such as `g[0].u` must be
// encoded here: a decoded slash would change the route.
const segment = (value) => encodeURIComponent(String(value));

function modulePath(module) {
  if (typeof module !== 'string' || !SEGMENT.test(module)) throw new BackendError(`not a module name: ${JSON.stringify(module)}`);
  return `/api/modules/${segment(module)}`;
}

// Parameter overrides select one published variant: `?W=4`. Values are the
// backend's own text, compared exactly, so they are sent as given.
function variantQuery(parameters) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(parameters ?? {})) {
    if (typeof value === 'string') search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function describe(status, body, request) {
  const diagnostic = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : '';
  if (status === 0) return request.reason;
  switch (status) {
    case 404:
      if (request.reload) return `The backend answered HTTP 404${diagnostic ? `: ${diagnostic}` : '.'}`;
      return diagnostic.startsWith('module variant not found')
        ? `${request.module} has no published ${request.variant} variant in this backend.`
        : `Module ${JSON.stringify(request.module)} was not found in this backend.`;
    case 400:
      return `The backend rejected the request: ${diagnostic || 'invalid request'}`;
    case 422:
      if (request.reload) return `The backend could not reload the project${diagnostic ? `: ${diagnostic}` : '.'}`;
      return `The backend could not analyse ${JSON.stringify(request.module)}${diagnostic ? `: ${diagnostic}` : '.'}`;
    case 500:
    case 502:
    case 503:
    case 504:
      return `The backend failed (HTTP ${status})${diagnostic ? `: ${diagnostic}` : '.'}`;
    default:
      return `The backend answered HTTP ${status}${diagnostic ? `: ${diagnostic}` : '.'}`;
  }
}

function timeoutSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function createClient(options = {}) {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const baseUrl = normalizeBaseUrl(options.baseUrl);

  // One HTTP exchange on a path under the backend root. A request body is
  // optional; without one no content-type is sent, so POST /api/reload is a
  // bare request as the backend expects.
  async function send(path, extra = {}) {
    const url = `${baseUrl}${path}${variantQuery(extra.parameters)}`;
    const payload = extra.body === undefined ? undefined : JSON.stringify(extra.body);
    let response;
    let text;
    try {
      response = await fetchFn(url, {
        method: extra.method ?? 'GET',
        headers: payload === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
        body: payload,
        signal: timeoutSignal(extra.signal, timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      if (extra.signal?.aborted) throw new BackendError('Request superseded.', { url });
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new BackendError(`No answer from the backend within ${timeoutMs} ms (${url}).`, { url });
      }
      const code = error?.cause?.code ?? error?.code ?? error?.message ?? String(error);
      throw new BackendError(`Cannot reach the Live Schematic backend at ${baseUrl} (${code}).`, { url });
    }
    let body = null;
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        throw new BackendError(`The backend answered ${url} with data that is not JSON.`, { status: response.status, url });
      }
    }
    if (!response.ok) throw new BackendError(describe(response.status, body, extra.context ?? {}), { status: response.status, url });
    return body;
  }

  async function request(module, suffix, extra = {}) {
    const variant = Object.keys(extra.parameters ?? {}).length
      ? `(${Object.entries(extra.parameters).map(([key, value]) => `${key}=${value}`).join(', ')})`
      : 'default';
    return send(`${modulePath(module)}${suffix}`, { ...extra, context: { module, variant } });
  }

  return {
    // The module graph of one variant. Its top-level `layout` field is that
    // variant's layout document (null when none was ever stored).
    getGraph: (module, parameters = {}, signal) => request(module, '', { parameters, signal }),
    // The stored layout document alone, for a save that must start from the
    // latest committed document rather than a stale copy.
    getLayout: (module, parameters = {}, signal) => request(module, '/layout', { parameters, signal }),
    // The document is opaque: it is sent and stored verbatim.
    putLayout: (module, parameters, document, signal) => request(module, '/layout', { parameters, method: 'PUT', body: document, signal }),
    getLogicBlocks: (module, parameters = {}, signal) => request(module, '/logic-blocks', { parameters, signal }),
    createLogicBlock: (module, parameters, block, signal) => request(module, '/logic-blocks', { parameters, method: 'POST', body: block, signal }),
    updateLogicBlock: (module, block, parameters, changes, signal) => request(module, `/logic-blocks/${segment(block)}`, { parameters, method: 'PATCH', body: changes, signal }),
    deleteLogicBlock: (module, block, parameters = {}, signal) => request(module, `/logic-blocks/${segment(block)}`, { parameters, method: 'DELETE', signal }),
    putLogicBlockMembers: (module, block, parameters, body, signal) => request(module, `/logic-blocks/${segment(block)}/members`, { parameters, method: 'PUT', body, signal }),
    getSource: (module, parameters = {}, signal) => request(module, '/source', { parameters, signal }),
    getInstanceSource: (module, instance, parameters = {}, signal) => request(module, `/instances/${segment(instance)}/source`, { parameters, signal }),
    getPortSource: (module, port, parameters = {}, signal) => request(module, `/ports/${segment(port)}/source`, { parameters, signal }),
    getNetSource: (module, net, parameters = {}, signal) => request(module, `/nets/${segment(net)}/source`, { parameters, signal }),
    getBlockSource: (module, block, parameters = {}, signal) => request(module, `/blocks/${segment(block)}/source`, { parameters, signal }),
    // Rescans the project files (the v list and its sources) and answers
    // `{ changed }`; a successful answer is the permission to read graphs
    // again. Only a user's explicit refresh asks for this.
    async reloadProject(signal) {
      const path = '/api/reload';
      const body = await send(path, { method: 'POST', signal, context: { reload: true } });
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.changed !== 'boolean') {
        throw new BackendError(`The backend answered ${baseUrl}${path} without a boolean changed field.`, { status: 200, url: `${baseUrl}${path}` });
      }
      return { changed: body.changed };
    },
  };
}

module.exports = { BackendError, createClient, modulePath, normalizeBaseUrl, segment, variantQuery };
