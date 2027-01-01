/**
 * Unit tests for the action's main functionality, src/main.ts
 *
 * To mock dependencies in ESM, we use __fixtures__ that export mock
 * functions and jest.unstable_mockModule() with dynamic imports.
 */
import { jest } from '@jest/globals'
import * as core from '../__fixtures__/core.js'
import * as tc from '../__fixtures__/tool-cache.js'

// Mocks must be declared before the module being tested is imported.
jest.unstable_mockModule('@actions/core', () => core)
jest.unstable_mockModule('@actions/tool-cache', () => tc)

// The module being tested must be imported dynamically so mocks are applied.
const { run } = await import('../src/main.js')

const SDK_REPOSITORY = 1

let nextArtifactId = 1

function artifact(name: string, branch = 'develop'): Artifact {
  const id = nextArtifactId++
  return {
    id,
    name,
    archive_download_url: `https://example.com/${id}.zip`,
    expired: false,
    workflow_run: {
      repository_id: SDK_REPOSITORY,
      head_repository_id: SDK_REPOSITORY,
      head_branch: branch
    }
  } as Artifact
}

// What the SDK repository holds, newest first like the GitHub API lists it.
let artifacts: Artifact[] = []

// The artifacts endpoint: filters by exact name and returns 30 artifacts per page unless told otherwise.
const fetchMock = jest.fn(async (input: string | URL | Request) => {
  const query = new URL(String(input)).searchParams
  const name = query.get('name')
  const perPage = Number(query.get('per_page') ?? 30)
  const start = (Number(query.get('page') ?? 1) - 1) * perPage
  const matching = artifacts.filter(a => name === null || a.name === name)
  return new Response(
    JSON.stringify({
      total_count: matching.length,
      artifacts: matching.slice(start, start + perPage)
    })
  )
})
globalThis.fetch = fetchMock

function useInputs(platforms: string[], config = 'debug'): void {
  const inputs: Record<string, string> = {
    version: 'nightly',
    config,
    'install-dir': './amplitude_audio'
  }
  core.getInput.mockImplementation(name => inputs[name] ?? '')
  core.getMultilineInput.mockImplementation(name =>
    name === 'platforms' ? platforms : []
  )
}

describe('action', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    artifacts = [
      artifact('debug_sdk_x64-windows'),
      artifact('debug_sdk_arm64-macosx')
    ]

    tc.downloadTool.mockResolvedValue('path/to/sdk.zip')
    tc.extractZip.mockResolvedValue('path/to/sdk')
  })

  it('downloads the nightly artifacts', async () => {
    core.getInput.mockImplementation((name: string): string => {
      switch (name) {
        case 'version':
          return 'nightly'
        case 'config':
          return 'debug'
        case 'install-dir':
          return './amplitude_audio'
        default:
          return ''
      }
    })

    core.getMultilineInput.mockImplementation((name: string): string[] => {
      switch (name) {
        case 'platforms':
          return ['x64-windows', 'arm64-macosx']
        default:
          return []
      }
    })

    await run()

    expect(core.debug).toHaveBeenNthCalledWith(
      1,
      'Retrieving artifacts from GitHub Actions'
    )
    expect(core.setOutput).toHaveBeenLastCalledWith(
      'path',
      expect.stringContaining('sdk')
    )
    expect(core.error).not.toHaveBeenCalled()
  }, 10000)

  it('sets a failed status on unknown platform', async () => {
    core.getInput.mockImplementation((name: string): string => {
      switch (name) {
        case 'version':
          return 'nightly'
        case 'config':
          return 'debug'
        case 'install-dir':
          return './amplitude_audio'
        default:
          return ''
      }
    })

    core.getMultilineInput.mockImplementation((name: string): string[] => {
      switch (name) {
        case 'platforms':
          return ['x86-windows', 'arm64-macosx']
        default:
          return []
      }
    })

    await run()

    expect(core.debug).toHaveBeenNthCalledWith(
      1,
      'Retrieving artifacts from GitHub Actions'
    )
    expect(core.setFailed).toHaveBeenNthCalledWith(
      1,
      'No x86-windows nightly build found'
    )
  })

  it('finds a nightly build behind many newer artifacts', async () => {
    const nightly = artifact('release_sdk_x86_64-linux')
    artifacts = [
      ...Array.from({ length: 40 }, () =>
        artifact('desktop-test-results', 'fix/other')
      ),
      nightly
    ]
    useInputs(['x86_64-linux'], 'release')

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(tc.downloadTool.mock.calls.map(([url]) => url)).toEqual([
      nightly.archive_download_url
    ])
  })

  it('finds a nightly build behind many newer builds of other branches', async () => {
    const nightly = artifact('debug_sdk_x64-windows')
    artifacts = [
      ...Array.from({ length: 120 }, () =>
        artifact('debug_sdk_x64-windows', 'fix/other')
      ),
      nightly,
      artifact('debug_sdk_x64-windows')
    ]
    useInputs(['x64-windows'])

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(tc.downloadTool.mock.calls.map(([url]) => url)).toEqual([
      nightly.archive_download_url
    ])
  })

  it('ignores the develop branch of a fork', async () => {
    const fork = artifact('debug_sdk_x64-windows')
    fork.workflow_run.head_repository_id = SDK_REPOSITORY + 1
    const nightly = artifact('debug_sdk_x64-windows')
    artifacts = [fork, nightly]
    useInputs(['x64-windows'])

    await run()

    expect(tc.downloadTool.mock.calls.map(([url]) => url)).toEqual([
      nightly.archive_download_url
    ])
  })

  it('fails when every build of the platform is expired or from another branch', async () => {
    artifacts = [
      artifact('debug_sdk_x64-windows', 'fix/other'),
      { ...artifact('debug_sdk_x64-windows'), expired: true }
    ]
    useInputs(['x64-windows'])

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'No x64-windows nightly build found'
    )
    expect(tc.downloadTool).not.toHaveBeenCalled()
  })

  it('sets a failed status on unsupported version', async () => {
    core.getInput.mockImplementation((name: string): string => {
      switch (name) {
        case 'version':
          return 'invalid'
        default:
          return ''
      }
    })

    core.getMultilineInput.mockImplementation((name: string): string[] => {
      switch (name) {
        case 'platforms':
          return ['x64-windows']
        default:
          return []
      }
    })

    await run()

    expect(core.setFailed).toHaveBeenNthCalledWith(
      1,
      'Unsupported version: invalid'
    )
  })
})
