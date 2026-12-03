import { it } from 'vitest'

// Not a *.test.ts file: memoryGuardSampler.test.ts runs it in a child vitest under a small budget.
// One test that grows rss past the budget and then keeps running 20 s: the sampler must stop it long before.
const held: Buffer[] = []

it('balloons mid-test and keeps running', async () => {
  held.push(Buffer.alloc(400 * 1024 * 1024, 1))
  await new Promise((resolve) => setTimeout(resolve, 20_000))
  console.log('FIXTURE-' + 'FINISHED')
})
