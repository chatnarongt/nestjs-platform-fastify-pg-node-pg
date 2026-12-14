import { Logger } from '@nestjs/common'
import type { INestApplicationContext, WebSocketAdapter, WsMessageHandler } from '@nestjs/common'
import { AbstractWsAdapter } from '@nestjs/websockets'
import { CLOSE_EVENT } from '@nestjs/websockets/internal'
import { mergeMapBounded } from '@nestjs/websockets/utils/merge-map-bounded.util.js'
import { EMPTY, fromEvent, type Observable, firstValueFrom, Subject } from 'rxjs'
import { catchError, filter, finalize, first, mergeMap, share, takeUntil } from 'rxjs/operators'
import { WebSocketServer } from 'ws'

const OPEN_STATE = 1
const UNDERLYING_HTTP_SERVER_PORT = 0

/**
 * ws adapter attached to Fastify's underlying HTTP server (port 0 path).
 * Trimmed variant of @nestjs/platform-ws: no pause/backpressure registry —
 * benchmark keeps default ws flow-control behaviour.
 */
export class FastifyWsAdapter extends AbstractWsAdapter implements WebSocketAdapter {
  private readonly logger = new Logger(FastifyWsAdapter.name)

  constructor(appOrHttpServer?: INestApplicationContext | object) {
    super(appOrHttpServer)
  }

  public create(port: number, options?: Record<string, unknown>) {
    const { path, ...wsOptions } = options ?? {}
    if (port === UNDERLYING_HTTP_SERVER_PORT && this.httpServer) {
      const httpServer = this.httpServer as import('node:http').Server
      const wsServer = new WebSocketServer({ noServer: true, ...wsOptions })
      httpServer.on('upgrade', (req, socket, head) => {
        const { pathname } = new URL(req.url ?? '/', 'http://localhost')
        if (!path || pathname === path) {
          wsServer.handleUpgrade(req, socket, head, (ws) => {
            wsServer.emit('connection', ws, req)
          })
        } else {
          socket.destroy()
        }
      })
      return wsServer
    }
    throw new Error('FastifyWsAdapter requires the underlying HTTP server (default port 0)')
  }

  public async close(server: { close?: (cb?: () => void) => void }) {
    if (server && typeof server.close === 'function')
      await new Promise<void>((resolve) => {
        server.close!(resolve)
      })
  }

  public async dispose() {}

  public bindMessageHandlers(
    client: import('ws').WebSocket,
    handlers: WsMessageHandler[],
    transform: (data: unknown) => Observable<unknown>,
  ) {
    const handlersMap = new Map(handlers.map((h) => [h.message, h]))
    const replies$ = new Subject<unknown>()
    const close$ = fromEvent(client, CLOSE_EVENT).pipe(share(), first())

    replies$.subscribe({
      next: (response) => {
        if (client.readyState === OPEN_STATE) client.send(JSON.stringify(response))
      },
    })

    const messages$ = fromEvent<{ data: Buffer | ArrayBuffer | Buffer[] }>(client, 'message')
    messages$
      .pipe(
        takeUntil(close$),
        mergeMapBounded(async (data) => {
          let message: { event: string; data: unknown } | undefined
          try {
            message = JSON.parse(String(Buffer.isBuffer(data.data) ? data.data : Buffer.from(data.data as ArrayBuffer)))
          } catch {
            return EMPTY
          }
          const handler = message ? handlersMap.get(message.event) : undefined
          if (!handler || !message) return EMPTY
          try {
            // Stock contract: transform wraps the invocation result with
            // pickResult().fromPromise(...).mergeAll(). rxjs-under-Bun does not
            // flatten Observables returned from async mergeMap projections, so
            // unwrap to the concrete reply value here instead.
            const inner = transform(await handler.callback(message.data, message.event))
            return await firstValueFrom(inner)
          } catch (err) {
            this.logger.error(err)
            return EMPTY
          }
        }, 1000),
        finalize(() => undefined),
      )
      .subscribe((response: unknown) => replies$.next(response))
  }
}
