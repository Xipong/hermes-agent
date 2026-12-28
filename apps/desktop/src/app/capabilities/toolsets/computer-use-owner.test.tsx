import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import type * as HermesApi from '@/hermes'
import type { ComputerUseStatus, ToolsetInfo } from '@/types/hermes'

import { ToolsetDetail } from './toolset-detail'

const getComputerUseStatus = vi.hoisted(() => vi.fn())
const grantComputerUsePermissions = vi.hoisted(() => vi.fn())
const notify = vi.hoisted(() => vi.fn())
const notifyError = vi.hoisted(() => vi.fn())
const saveHermesConfigRecord = vi.hoisted(() => vi.fn())

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<typeof HermesApi>()),
  grantComputerUsePermissions,
  getComputerUseStatus,
  saveHermesConfigRecord
}))
vi.mock('@/store/notifications', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  notifyError,
  notify
}))
vi.mock('../../settings/toolset-config-panel', () => ({ ToolsetConfigPanel: () => null }))
vi.mock('../../settings/browser-real-profile-panel', () => ({ BrowserRealProfilePanel: () => null }))
vi.mock('../../settings/terminal-backend-panel', () => ({ TerminalBackendPanel: () => null }))

const ownerA = { connectionId: 'owner-a', profile: 'operator' }
const ownerB = { connectionId: 'owner-b', profile: 'operator' }
const toolset: ToolsetInfo = {
  configured: true,
  description: '',
  enabled: true,
  label: 'Computer use',
  name: 'computer_use',
  tools: []
}
const status = (version: string): ComputerUseStatus => ({
  platform: 'linux',
  platform_supported: true,
  installed: true,
  version,
  ready: true,
  can_grant: false,
  checks: [],
  accessibility: null,
  screen_recording: null,
  screen_recording_capturable: null,
  source: null,
  error: null
})
const view = (profile: typeof ownerA) => (
  <MemoryRouter>
    <ToolsetDetail embedded profile={profile} toolCalls={{}} toolset={toolset} />
  </MemoryRouter>
)

afterEach(() => {
  cleanup()
  getComputerUseStatus.mockReset()
  notifyError.mockReset()
  notify.mockReset()
  grantComputerUsePermissions.mockReset()
  saveHermesConfigRecord.mockReset()
})

it('does not paint the late status of a retired capability owner on the replacement', async () => {
  const prior = Promise.withResolvers<ComputerUseStatus>()
  getComputerUseStatus.mockImplementation(owner =>
    owner.connectionId === ownerA.connectionId ? prior.promise : Promise.resolve(status('Owner B driver'))
  )
  const panel = render(view(ownerA))
  await waitFor(() => expect(getComputerUseStatus).toHaveBeenCalledWith(ownerA))
  panel.rerender(view(ownerB))
  await screen.findByText('Owner B driver')
  await act(async () => prior.resolve(status('Owner A driver')))
  expect(screen.getByText('Owner B driver')).toBeTruthy()
  expect(screen.queryByText('Owner A driver')).toBeNull()
})

it('does not notify a late status error from a retired capability owner', async () => {
  const prior = Promise.withResolvers<ComputerUseStatus>()
  getComputerUseStatus.mockImplementation(owner =>
    owner.connectionId === ownerA.connectionId ? prior.promise : Promise.resolve(status('Owner B driver'))
  )
  const panel = render(view(ownerA))
  await waitFor(() => expect(getComputerUseStatus).toHaveBeenCalledWith(ownerA))
  panel.rerender(view(ownerB))
  await screen.findByText('Owner B driver')
  await act(async () => prior.reject(new Error('old owner offline')))
  expect(notifyError).not.toHaveBeenCalled()
  expect(screen.getByText('Owner B driver')).toBeTruthy()
})

it('writes only the selected existing native target on the exact owner and re-reads status', async () => {
  getComputerUseStatus
    .mockResolvedValueOnce({ ...status('Owner B driver'), target: 'auto', target_choices: ['auto', 'linux'] })
    .mockResolvedValueOnce({ ...status('Owner B driver'), target: 'linux', target_choices: ['auto', 'linux'] })
  saveHermesConfigRecord.mockResolvedValue({ ok: true })

  render(view(ownerB))
  fireEvent.click(await screen.findByRole('button', { name: 'Linux' }))
  await waitFor(() => expect(saveHermesConfigRecord).toHaveBeenCalledWith({ computer_use: { target: 'linux' } }, ownerB))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Linux' }).getAttribute('aria-pressed')).toBe('true'))
  expect(getComputerUseStatus).toHaveBeenLastCalledWith(ownerB)
})

it('shows unsupported target instead of advertising a Windows host or a grant action', async () => {
  getComputerUseStatus.mockResolvedValue({
    ...status('Owner B driver'),
    target: 'windows',
    target_choices: ['auto'],
    target_error: 'Windows-host selection from WSL is not supported',
    ready: false
  })
  render(view(ownerB))
  expect((await screen.findByRole('alert')).textContent).toContain('not supported')
  expect(screen.queryByRole('button', { name: 'Windows' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Grant permissions' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Automatic' })).toBeTruthy()
})

it.each([true, false])('does not present a retired owner grant response (ok=%s)', async ok => {
  const pending = Promise.withResolvers<{ok: boolean; name: string}>()
  grantComputerUsePermissions.mockReturnValue(pending.promise)
  getComputerUseStatus.mockImplementation(owner => Promise.resolve(
    owner.connectionId === ownerA.connectionId
      ? { ...status('Owner A driver'), platform: 'darwin', can_grant: true, ready: false }
      : status('Owner B driver')
  ))
  const panel = render(view(ownerA))
  fireEvent.click(await screen.findByRole('button', { name: 'Grant permissions' }))
  await waitFor(() => expect(grantComputerUsePermissions).toHaveBeenCalledWith(ownerA))
  panel.rerender(view(ownerB))
  await screen.findByText('Owner B driver')
  await act(async () => pending.resolve({ok, name: 'old-grant'}))
  expect(notify).not.toHaveBeenCalled()
  expect(notifyError).not.toHaveBeenCalled()
  expect(screen.getByText('Owner B driver')).toBeTruthy()
})
