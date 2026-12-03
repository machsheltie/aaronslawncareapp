import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// alc-s8n: @types/node used to be visible to all of src, so 'process' or 'Buffer' type-checked in browser code.
// Now tsconfig.json (app src, no test files) sees no Node globals; tsconfig.test.json (test files) does.
const root = path.resolve('.')
const scratchParent = path.join(root, '.tmp')
mkdirSync(scratchParent, { recursive: true })
const scratch = mkdtempSync(path.join(scratchParent, 'nodetypes-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const tsc = path.join(root, 'node_modules/typescript/lib/tsc.js')
const run = (project: string) =>
  spawnSync(process.execPath, [tsc, '--noEmit', '-p', project], { cwd: root, encoding: 'utf8', timeout: 120_000 })

function plant(name: string, source: string): string {
  writeFileSync(path.join(scratch, name), source)
  const project = path.join(scratch, `tsconfig.${name}.json`)
  writeFileSync(
    project,
    JSON.stringify({ extends: path.join(root, 'tsconfig.json'), include: [path.join(scratch, name), path.join(root, 'src/vite-env.d.ts')], exclude: [] }),
  )
  return project
}

describe('Node types are scoped to test files', () => {
  it('"process" in app src fails tsc', () => {
    const r = run(plant('usesProcess.ts', 'export const home = process.env.HOME\n'))
    expect(r.status, r.stdout).not.toBe(0)
    expect(r.stdout).toMatch(/Cannot find name 'process'/)
  }, 150_000)

  it('"Buffer" in app src fails tsc', () => {
    const r = run(plant('usesBuffer.ts', 'export const b = Buffer.from("x")\n'))
    expect(r.status, r.stdout).not.toBe(0)
    expect(r.stdout).toMatch(/Cannot find name 'Buffer'/)
  }, 150_000)

  it('test files, which use Node, still type-check under tsconfig.test.json', () => {
    const r = run('tsconfig.test.json')
    expect(r.status, r.stdout).toBe(0)
  }, 150_000)

  it('the app project type-checks clean', () => {
    const r = run('tsconfig.json')
    expect(r.status, r.stdout).toBe(0)
  }, 150_000)
})
