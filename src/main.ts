import cluster from 'node:cluster'
import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { ConfigService } from '@nestjs/config'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { FastifyWsAdapter } from './libs/ws/fastify-ws.adapter.js'
import { AppModule } from './modules/app/index.js'

/** CPU limit visible to this container: cgroup v2 `cpu.max`, forked by WEB_CONCURRENCY. */
function cpuLimit() {
  if (process.env.WEB_CONCURRENCY) return Number(process.env.WEB_CONCURRENCY)
  try {
    const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/)
    if (quota !== 'max') return Math.max(1, Math.ceil(Number(quota) / Number(period)))
  } catch {}
  return availableParallelism()
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, new FastifyAdapter())
  app.useWebSocketAdapter(new FastifyWsAdapter(app))

  const configService = app.get(ConfigService)

  const port = configService.get<number>('PORT') ?? 3000

  await app.listen(port, '0.0.0.0')
}

// ponytail: one worker per CPU limit — cluster's primary shares the listening handle,
// so no reusePort needed on Node. WEB_CONCURRENCY=1 restores single-loop behaviour.
const workers = cpuLimit()
if (process.env.DATABASE_MAX_POOL_SIZE && workers > 1) {
  process.env.DATABASE_MAX_POOL_SIZE = String(
    Math.max(1, Math.ceil(Number(process.env.DATABASE_MAX_POOL_SIZE) / workers)),
  )
}
if (cluster.isPrimary && workers > 1) {
  console.log(`[cluster] forking ${workers} workers (cpu limit ${workers})`)
  for (let i = 0; i < workers; i++) cluster.fork()
} else {
  await bootstrap()
}
