// Worker entry for `resplit-fx-publish` (wrangler.fx-publish.jsonc).
// Separate from the public `resplit-fx` read Worker so R2 write permission
// stays isolated from public read traffic and crons never run the read canary.
import * as Sentry from '@sentry/cloudflare'
import { getSentryWorkerOptions } from '../monitoring.mjs'
import { createHandler } from './handler.mjs'

export default Sentry.withSentry(getSentryWorkerOptions, createHandler())
