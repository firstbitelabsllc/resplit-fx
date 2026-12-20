// Cloudflare-only module entrypoint. Keep worker/src/index.mjs importable by the
// repository's Node test suite while exporting Workers runtime primitives here.
export { default } from './index.mjs'
