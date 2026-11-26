// Scenarios for `orca plugin check` and `orca plugin shot --scenario`. The worker runs too, so
// each points the gh setting at a fake in fixtures/.

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineCheck } from 'orca/testing'

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const using = (name: string) => ({ settings: { command: join(FIXTURES, name) } })

export default defineCheck({
  busy: using('gh-busy.mjs'),
  filtered: {
    ...using('gh-busy.mjs'),
    persisted: { plugin: { hideDrafts: true, hideOlderThan: '30' } },
  },
  empty: using('gh-empty.mjs'),
  signedOut: using('gh-signed-out.mjs'),
  missing: using('no-such-gh'),
  // The README and catalog screenshots: activity in the last two hours shows as New
  showcase: {
    ...using('gh-showcase.mjs'),
    persisted: {
      plugin: { collapsedRepos: ['acme/design-system'], since: Date.now() - 2 * 60 * 60 * 1000 },
    },
  },
})
