// Worker on a route in front of GitHub Pages. GitHub keeps hosting the site;
// this adds what static hosting cannot: Link headers, Markdown versions of
// pages for agents (Accept: text/markdown), and a read-only MCP server with
// its discovery documents. Static files from the site pass through unchanged,
// except the API and AI catalogs, which gain an entry for the MCP server.
import { agentRoute, linkHeader, markdown, serverCard, wantsMarkdown, type AgentSite } from './agent-kit';
import { htmlToMarkdown } from './html-to-md';

// Paths answered here. Everything else goes to GitHub Pages.
const DYNAMIC = new Set([
  '/mcp',
  '/health',
  '/auth.md',
  '/.well-known/mcp/server-card.json',
  '/.well-known/mcp.json',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/jwks.json',
]);

const CATALOG_HEADERS = { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' };

async function withMcpEntry(site: AgentSite, res: Response, path: string): Promise<Response> {
  const doc = (await res.json()) as Record<string, any>;
  const card = `${site.origin}/.well-known/mcp/server-card.json`;
  if (path === '/.well-known/api-catalog') {
    doc.linkset = [
      ...(doc.linkset ?? []),
      {
        anchor: `${site.origin}/mcp`,
        'service-desc': [{ href: card, type: 'application/json' }],
        'service-doc': [{ href: `${site.origin}/auth.md`, type: 'text/markdown' }, { href: `${site.origin}/llms.txt`, type: 'text/plain' }],
        status: [{ href: `${site.origin}/health`, type: 'application/json' }],
      },
    ];
    return new Response(JSON.stringify(doc, null, 2), { headers: { 'Content-Type': 'application/linkset+json; charset=utf-8', ...CATALOG_HEADERS } });
  }
  doc.entries = [
    ...(doc.entries ?? []),
    {
      identifier: `urn:air:${site.domain}:server:${site.slug}`,
      displayName: `${site.name} (MCP)`,
      type: 'application/mcp-server-card+json',
      url: card,
      representativeQueries: site.queries,
    },
  ];
  return new Response(JSON.stringify(doc, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8', ...CATALOG_HEADERS } });
}

// Non-HTML machine/discovery files that search engines should fetch but not index as web pages.
const NOINDEX_PATHS = new Set(['/app.json', '/sitemap.xml', '/openapi.json', '/llms.txt', '/auth.md']);

async function weakSha256Etag(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `W/"${hex.slice(0, 24)}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  const raw = (ifNoneMatch || '').trim();
  if (!raw || !etag) return false;
  if (raw === '*') return true;
  const target = etag.replace(/^W\//, '');
  return raw.split(',').some((p) => p.trim().replace(/^W\//, '') === target);
}

function appendVary(headers: Headers, tokens: string[]): void {
  const existing = (headers.get('Vary') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const lower = new Set(existing.map((s) => s.toLowerCase()));
  for (const t of tokens) {
    if (!lower.has(t.toLowerCase())) {
      existing.push(t);
      lower.add(t.toLowerCase());
    }
  }
  if (existing.length) headers.set('Vary', existing.join(', '));
}

export async function serveEdge(site: AgentSite, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' || url.hostname !== 'timerfantasy.com') {
    return new Response(null, {
      status: 301,
      headers: { Location: `https://timerfantasy.com${url.pathname}${url.search}`, 'Cache-Control': 'public, max-age=86400' },
    });
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (DYNAMIC.has(path) || path.startsWith('/oauth/')) {
    const hit = await agentRoute(site, request);
    if (hit) {
      const out = new Response(hit.body, hit);
      if (hit.status < 400) out.headers.set('X-Robots-Tag', 'noindex');
      return out;
    }
  }
  const isHead = request.method === 'HEAD';
  const read = request.method === 'GET' || isHead;
  if (read && (path === '/.well-known/api-catalog' || path === '/.well-known/ai-catalog.json')) {
    const res = await fetch(new Request(url.toString(), { headers: { Accept: 'application/json' } }));
    if (res.ok) {
      const out = await withMcpEntry(site, res, path);
      out.headers.set('X-Robots-Tag', 'noindex');
      return out;
    }
    return res;
  }
  if (read && wantsMarkdown(request.headers.get('accept'))) {
    const res = await fetch(new Request(url.toString(), { headers: { Accept: 'text/html' } }));
    if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
      return markdown(htmlToMarkdown(await res.text(), url.toString()), request.method);
    }
  }
  const upstreamReq = isHead && !NOINDEX_PATHS.has(path) && !path.startsWith('/.well-known/')
    ? new Request(url.toString(), { method: 'GET', headers: request.headers })
    : request;
  const res = await fetch(upstreamReq);
  if (NOINDEX_PATHS.has(path) || path.startsWith('/.well-known/')) {
    const out = new Response(res.body, res);
    out.headers.set('X-Robots-Tag', 'noindex');
    return out;
  }
  if (!read || res.status !== 200 || !(res.headers.get('content-type') || '').includes('text/html')) return res;
  const buf = await res.arrayBuffer();
  const etag = await weakSha256Etag(buf);
  const headers = new Headers(res.headers);
  headers.set('ETag', etag);
  headers.append('Link', linkHeader());
  appendVary(headers, ['Accept', 'Accept-Encoding']);
  // no-transform keeps Cloudflare from injecting scripts (Bot Fight Mode,
  // Web Analytics auto_install, Rocket Loader, email obfuscation).
  const cc = headers.get('Cache-Control');
  if (!cc?.includes('no-transform')) headers.set('Cache-Control', cc ? `${cc}, no-transform` : 'public, max-age=300, no-transform');
  if (etagMatches(request.headers.get('if-none-match'), etag)) {
    headers.delete('Content-Length');
    return new Response(null, { status: 304, headers });
  }
  if (!headers.has('Content-Encoding')) {
    const cf = (request as { cf?: { clientAcceptEncoding?: string } }).cf;
    const accept = cf?.clientAcceptEncoding ?? request.headers.get('accept-encoding') ?? '';
    const encoding = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : '';
    if (encoding) headers.set('Content-Encoding', encoding);
  }
  return new Response(isHead ? null : buf, { status: 200, headers });
}

export { serverCard };
