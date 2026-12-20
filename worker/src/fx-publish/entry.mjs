// Worker entry for `resplit-fx-publish` (wrangler.fx-publish.jsonc). A
// separate script from the public `resplit-fx` Worker: it holds the only
// Pages-write credential and its crons never run the FX canary.
import * as Sentry from '@sentry/cloudflare'
// Raw text via the wrangler `Text` module rule: currscript.js copies this file
// verbatim (CRLF line endings), so it must not be re-serialized.
import countryJsonText from '../../../country.json'
import skeletonPackage from '../../../skeleton-package.json'
// The shared options send Sentry only allowlisted request headers, so
// the POST /run bearer and cookies never leave this Worker.
import { getSentryWorkerOptions } from '../monitoring.mjs'
import { createHandler } from './handler.mjs'

export default Sentry.withSentry(getSentryWorkerOptions, createHandler({ countryJsonText, skeletonPackage }))
