import https from 'node:https';
import { isIP } from 'node:net';

function parseUrl(input) {
  try {
    return new URL(input);
  } catch {
    throw new Error('Invalid tracker HTTPS URL');
  }
}

export function validateTrackerPrivateRoute(route) {
  if (!route || Object.keys(route).sort().join(',') !== 'ipv4,origin,port')
    throw new Error('Invalid tracker private route');
  const { ipv4, origin, port } = route;
  const url = parseUrl(origin);
  if (
    typeof origin !== 'string' ||
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    isIP(url.hostname) ||
    typeof ipv4 !== 'string' ||
    isIP(ipv4) !== 4 ||
    !ipv4.startsWith('100.') ||
    +ipv4.split('.')[1] < 64 ||
    +ipv4.split('.')[1] > 127 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error('Invalid tracker private route');
  return route;
}

export function trackerTransport(base, route) {
  if (route === undefined) return (target, options) => fetch(target, { ...options, redirect: 'manual' });
  const { ipv4, origin, port } = validateTrackerPrivateRoute(route);
  const parent = parseUrl(base);
  if (
    parent.origin !== origin ||
    parent.username ||
    parent.password ||
    parent.pathname !== '/' ||
    parent.search ||
    parent.hash
  )
    throw new Error('Tracker private route does not match configured HTTPS origin');
  return (target, { method, headers, body, signal }) => {
    const url = parseUrl(target);
    if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith('/dev/'))
      throw new Error('Tracker private route target rejected');
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: ipv4,
          port,
          path: url.pathname + url.search,
          method,
          signal,
          servername: parent.hostname,
          rejectUnauthorized: true,
          agent: false,
          headers: { ...headers, Host: parent.host, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
        },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400) {
            res.destroy();
            reject(Object.assign(new Error('Tracker redirect rejected'), { code: 'TRACKER_REDIRECT' }));
            return;
          }
          resolve({
            status: res.statusCode,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            headers: { get: (name) => res.headers[name.toLowerCase()] },
            body: res,
            async json() {
              const chunks = [];
              let size = 0;
              for await (const chunk of res) {
                size += chunk.length;
                if (size > 8 * 1024 * 1024) throw new Error('Tracker response too large');
                chunks.push(chunk);
              }
              return JSON.parse(Buffer.concat(chunks));
            },
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  };
}
