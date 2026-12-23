// @effect-diagnostics nodeBuiltinImport:off - a separate loopback HTTP origin, never mounted on the app router.
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import { HtmlArtifactError } from "@t3tools/contracts";

const HOST = "127.0.0.1";
const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

type Page = { readonly title: string; readonly html: string };

function document({ title, html }: Page) {
  // Declare the inherited resource policy up front as well, so speculative HTML loading sees it.
  const content = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">${html}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0}iframe{display:block;width:100%;height:100dvh;border:0}</style></head><body><iframe title="${escapeHtml(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeHtml(content)}"></iframe></body></html>`;
}

export const listen = (read: (token: string) => Effect.Effect<Page | undefined>) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<{ readonly server: NodeHttp.Server; readonly origin: string }>(
          (resolve, reject) => {
            let authority = "";
            const server = NodeHttp.createServer(
              { requestTimeout: 10_000, headersTimeout: 5_000, keepAliveTimeout: 1_000 },
              (request, response) => {
                response.setHeader("Cache-Control", "no-store");
                response.setHeader("Referrer-Policy", "no-referrer");
                response.setHeader("X-Content-Type-Options", "nosniff");
                response.setHeader("X-Frame-Options", "DENY");
                response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
                response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
                response.setHeader("X-DNS-Prefetch-Control", "off");
                response.setHeader("Content-Security-Policy", `${CSP}; frame-ancestors 'none'`);

                if (
                  !authority ||
                  request.headersDistinct.host?.length !== 1 ||
                  request.headers.host !== authority
                ) {
                  response.writeHead(421).end();
                  return;
                }
                if (request.method !== "GET" && request.method !== "HEAD") {
                  response.writeHead(405, { Allow: "GET, HEAD" }).end();
                  return;
                }
                const token = /^\/artifact\/([a-f0-9]{64})$/u.exec(request.url ?? "")?.[1];
                if (!token) {
                  response.writeHead(404).end();
                  return;
                }
                void Effect.runPromise(read(token))
                  .then((page) => {
                    if (!page) {
                      response.writeHead(404).end();
                      return;
                    }
                    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                    response.end(request.method === "HEAD" ? undefined : document(page));
                  })
                  .catch(() => {
                    if (!response.headersSent) response.writeHead(500);
                    response.end();
                  });
              },
            );
            server.on("error", reject);
            server.listen(0, HOST, () => {
              const address = server.address();
              if (!address || typeof address === "string") {
                server.close();
                reject(new Error("No preview port assigned"));
                return;
              }
              authority = `${HOST}:${address.port}`;
              resolve({ server, origin: `http://${authority}` });
            });
          },
        ),
      catch: () =>
        new HtmlArtifactError({
          code: "unavailable",
          message: "Could not start the local HTML preview.",
        }),
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
  ).pipe(Effect.map(({ origin }) => origin));
